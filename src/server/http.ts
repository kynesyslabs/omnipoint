import type { Config } from "../types.js";
import type { EndpointStore } from "../store/endpointStore.js";
import type { ProbeScheduler } from "../probe/scheduler.js";
import type { Scorer } from "../store/scorer.js";
import { formatMetrics, type ForwardMetrics } from "./metrics.js";
import { OPENAPI_SPEC, getDocsHtml } from "./openapi.js";
import { getStrategy } from "../forward/strategies.js";
import { forwardRequest, stripRpcPrefix } from "../forward/proxy.js";
import { fetchSource } from "../source/fetcher.js";

let requestSeq = 0;
function nextReqId(): string {
  return `req-${++requestSeq}`;
}

export function createServer(
  config: Config,
  store: EndpointStore,
  scheduler: ProbeScheduler,
  scorer: Scorer,
  logger: { info: (msg: string) => void; error: (msg: string) => void; warn: (msg: string) => void; debug: (msg: string) => void }
) {
  let inFlight = 0;
  let shuttingDown = false;
  const forwardMetrics: ForwardMetrics = { total: new Map(), latency: new Map(), errors: new Map() };

  const strategy = getStrategy(config.forward.strategy);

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
        const endpoints = store.getAll();
        const healthy = endpoints.filter((e) => e.healthy).length;
        return new Response(
          JSON.stringify({
            status: "ok",
            version: "1.0.0",
            uptime: Math.floor(process.uptime()),
            endpoints: {
              total: endpoints.length,
              healthy,
              stale: endpoints.filter((e) => e.stale).length,
            },
            source: {
              url: config.source.url,
              lastFetch: store.getFetchedAt(),
              error: store.getSourceError(),
            },
          }, null, 2),
          { headers: { "Content-Type": "application/json" } }
        );
      }

      // Status
      if (method === "GET" && url.pathname === "/status") {
        const all = store.getAll();
        const summary = {
          total: all.length,
          healthy: all.filter((e) => e.healthy).length,
          stale: all.filter((e) => e.stale).length,
          unhealthy: all.filter((e) => !e.healthy).length,
          sourceError: store.getSourceError(),
          fetchedAt: store.getFetchedAt(),
        };
        const rpcs = all.map((s) => ({
          name: s.endpoint.name,
          url: s.endpoint.url,
          weight: s.endpoint.weight,
          tags: s.endpoint.tags,
          healthy: s.healthy,
          stale: s.stale,
          score: Number(s.score.toFixed(3)),
          lastPing: s.lastPing
            ? {
                reachable: s.lastPing.reachable,
                latencyMs: s.lastPing.latencyMs,
                blockNumber: s.lastPing.blockNumber,
                timestamp: s.lastPing.timestamp,
              }
            : null,
          lastHandshake: s.lastHandshake
            ? {
                success: s.lastHandshake.success,
                latencyMs: s.lastHandshake.latencyMs,
                blockNumber: s.lastHandshake.blockNumber,
                peerIdentity: s.lastHandshake.peerIdentity,
                timestamp: s.lastHandshake.timestamp,
              }
            : null,
        }));
        return new Response(
          JSON.stringify({ summary, rpcs, endpoints: all }, null, 2),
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
        return new Response(formatMetrics(store, forwardMetrics), {
          headers: { "Content-Type": "text/plain; version=0.0.4" },
        });
      }

      // OpenAPI spec
      if (method === "GET" && url.pathname === "/openapi.json") {
        return new Response(JSON.stringify(OPENAPI_SPEC, null, 2), {
          headers: { "Content-Type": "application/json" },
        });
      }

      // API docs UI (Scalar)
      if (method === "GET" && url.pathname === "/docs") {
        return new Response(getDocsHtml(), {
          headers: { "Content-Type": "text/html" },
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
          logger.info(`Manual refresh: loaded ${endpoints.length} endpoints`);
          return new Response(JSON.stringify({ ok: true, count: endpoints.length }), {
            headers: { "Content-Type": "application/json" },
          });
        } catch (err: any) {
          logger.error(`Manual refresh failed: ${err.message}`);
          return new Response(JSON.stringify({ error: err.message }), { status: 502 });
        }
      }

      // Forwarder: anything not matching a reserved API path goes upstream
      const isReserved =
        url.pathname === "/health" ||
        url.pathname === "/status" ||
        url.pathname.startsWith("/status/") ||
        url.pathname === "/metrics" ||
        url.pathname === "/refresh" ||
        url.pathname === "/openapi.json" ||
        url.pathname === "/docs";

      if (!isReserved) {
        inFlight++;
        const reqId = nextReqId();
        try {
          const path = stripRpcPrefix(url.pathname) + url.search;
          const endpoints = store.getAll();
          const body = req.body ? await req.arrayBuffer() : undefined;
          let lastFailure: Response | null = null;
          let attempt = 0;
          const maxRetries = config.forward.maxRetries;

          logger.debug(`[${reqId}] forward ${method} ${path} strategy=${config.forward.strategy}`);

          while (true) {
            const ep = strategy(endpoints, config.forward.allowStale, attempt);
            if (!ep) {
              // Failover ran out of nodes: report the last real failure, not "no healthy upstream".
              if (lastFailure) return lastFailure;
              logger.warn(`[${reqId}] no healthy upstream available`);
              return new Response(
                JSON.stringify({ error: "No healthy upstream endpoints available", reqId }),
                { status: 503 }
              );
            }

            const start = Date.now();
            try {
              const upstream = await forwardRequest(req, ep, path, body);
              const latency = Date.now() - start;
              forwardMetrics.total.set(ep.name, (forwardMetrics.total.get(ep.name) ?? 0) + 1);
              const latArr = forwardMetrics.latency.get(ep.name) ?? [];
              latArr.push(latency);
              if (latArr.length > 100) latArr.shift();
              forwardMetrics.latency.set(ep.name, latArr);

              if (upstream.status >= 500 && config.forward.strategy === "failover" && attempt < maxRetries) {
                attempt++;
                logger.info(`[${reqId}] upstream ${ep.name} returned ${upstream.status}, failover attempt ${attempt}`);
                lastFailure?.body?.cancel().catch(() => {});
                lastFailure = upstream;
                continue;
              }

              logger.info(`[${reqId}] forwarded to ${ep.name} latency=${latency}ms status=${upstream.status}`);
              return upstream;
            } catch (err: any) {
              forwardMetrics.errors.set(ep.name, (forwardMetrics.errors.get(ep.name) ?? 0) + 1);
              const badGateway = new Response(
                JSON.stringify({
                  error: "Bad Gateway",
                  upstream: ep.url,
                  detail: err.message ?? String(err),
                  reqId,
                }),
                { status: 502 }
              );
              if (config.forward.strategy === "failover" && attempt < maxRetries) {
                attempt++;
                logger.info(`[${reqId}] upstream ${ep.name} failed (${err.message}), failover attempt ${attempt}`);
                lastFailure?.body?.cancel().catch(() => {});
                lastFailure = badGateway;
                continue;
              }
              logger.error(`[${reqId}] upstream ${ep.name} failed after ${attempt} retries: ${err.message}`);
              return badGateway;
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
