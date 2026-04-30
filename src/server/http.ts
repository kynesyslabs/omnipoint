import type { Config } from "../types.js";
import type { EndpointStore } from "../store/endpointStore.js";
import type { ProbeScheduler } from "../probe/scheduler.js";
import type { Scorer } from "../store/scorer.js";
import { formatMetrics } from "./metrics.js";
import { getStrategy } from "../forward/strategies.js";
import { forwardRequest, stripRpcPrefix } from "../forward/proxy.js";
import { fetchSource } from "../source/fetcher.js";

interface ForwardMetrics {
  total: Map<string, number>;
  latency: Map<string, number[]>;
}

export function createServer(
  config: Config,
  store: EndpointStore,
  scheduler: ProbeScheduler,
  scorer: Scorer,
  logger: { info: (msg: string) => void; error: (msg: string) => void }
) {
  let inFlight = 0;
  let shuttingDown = false;
  const forwardMetrics: ForwardMetrics = { total: new Map(), latency: new Map() };

  const strategy = getStrategy(config.forward.strategy);

  async function handleRefresh(): Promise<Response> {
    if (!config.auth.refreshToken) {
      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    }
    // In a real server we'd parse headers from the request object; this is handled in the route handler
    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  }

  const server = Bun.serve({
    port: config.server.port,
    hostname: config.server.host,
    fetch: async (req) => {
      if (shuttingDown) {
        return new Response(JSON.stringify({ error: "Shutting down" }), { status: 503 });
      }

      const url = new URL(req.url);
      const method = req.method;

      // Health
      if (method === "GET" && url.pathname === "/health") {
        return new Response(JSON.stringify({ status: "ok" }), {
          headers: { "Content-Type": "application/json" },
        });
      }

      // Status
      if (method === "GET" && url.pathname === "/status") {
        return new Response(
          JSON.stringify({
            endpoints: store.getAll(),
            sourceError: store.getSourceError(),
            fetchedAt: store.getFetchedAt(),
          }, null, 2),
          { headers: { "Content-Type": "application/json" } }
        );
      }

      // Single endpoint status
      if (method === "GET" && url.pathname.startsWith("/status/")) {
        const name = url.pathname.slice("/status/".length);
        const state = store.getByName(name);
        if (!state) {
          return new Response(JSON.stringify({ error: "Endpoint not found" }), { status: 404 });
        }
        return new Response(JSON.stringify(state, null, 2), {
          headers: { "Content-Type": "application/json" },
        });
      }

      // Metrics
      if (method === "GET" && url.pathname === "/metrics") {
        return new Response(formatMetrics(store), {
          headers: { "Content-Type": "text/plain; version=0.0.4" },
        });
      }

      // Refresh
      if (method === "POST" && url.pathname === "/refresh") {
        if (!config.auth.refreshToken) {
          return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
        }
        const auth = req.headers.get("authorization") ?? "";
        const token = auth.replace(/^Bearer\s+/i, "");
        if (token !== config.auth.refreshToken) {
          return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 });
        }
        try {
          const endpoints = await fetchSource(config.source.url);
          store.updateEndpoints(endpoints);
          await scheduler.runNow();
          return new Response(JSON.stringify({ ok: true, count: endpoints.length }), {
            headers: { "Content-Type": "application/json" },
          });
        } catch (err: any) {
          return new Response(JSON.stringify({ error: err.message }), { status: 502 });
        }
      }

      // Forwarder
      if (url.pathname.startsWith("/rpc")) {
        inFlight++;
        try {
          const path = stripRpcPrefix(url.pathname) + url.search;
          const endpoints = store.getAll();
          let attempt = 0;
          const maxRetries = config.forward.maxRetries;

          while (true) {
            const ep = strategy(endpoints, config.forward.allowStale);
            if (!ep) {
              return new Response(
                JSON.stringify({ error: "No healthy upstream endpoints available" }),
                { status: 503 }
              );
            }

            const start = Date.now();
            try {
              const upstream = await forwardRequest(req, ep, path);
              const latency = Date.now() - start;
              forwardMetrics.total.set(ep.name, (forwardMetrics.total.get(ep.name) ?? 0) + 1);
              const latArr = forwardMetrics.latency.get(ep.name) ?? [];
              latArr.push(latency);
              forwardMetrics.latency.set(ep.name, latArr);

              if (upstream.status >= 500 && config.forward.strategy === "failover" && attempt < maxRetries) {
                attempt++;
                logger.info(`Upstream ${ep.name} returned ${upstream.status}, failover attempt ${attempt}`);
                continue;
              }
              return upstream;
            } catch (err: any) {
              if (config.forward.strategy === "failover" && attempt < maxRetries) {
                attempt++;
                logger.info(`Upstream ${ep.name} failed (${err.message}), failover attempt ${attempt}`);
                continue;
              }
              return new Response(
                JSON.stringify({
                  error: "Bad Gateway",
                  upstream: ep.url,
                  detail: err.message ?? String(err),
                }),
                { status: 502 }
              );
            }
          }
        } finally {
          inFlight--;
        }
      }

      return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
    },
  });

  function gracefulShutdown() {
    logger.info("Shutting down gracefully...");
    shuttingDown = true;
    scheduler.stop();

    const waitMax = 10000;
    const start = Date.now();
    const interval = setInterval(() => {
      if (inFlight === 0 || Date.now() - start > waitMax) {
        clearInterval(interval);
        server.stop();
        process.exit(0);
      }
    }, 100);
  }

  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);

  return { server, forwardMetrics };
}
