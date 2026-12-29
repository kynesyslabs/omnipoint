import { agreedNetworkInfo, verifiedSigner } from "../forward/validator.js";
import { timingSafeEqual, createHash } from "node:crypto";
import type { Config, EndpointState } from "../types.js";
import type { EndpointStore } from "../store/endpointStore.js";
import type { ProbeScheduler } from "../probe/scheduler.js";
import type { Scorer } from "../store/scorer.js";
import { formatMetrics, type ForwardMetrics } from "./metrics.js";
import { OPENAPI_SPEC, getDocsHtml } from "./openapi.js";
import { getStrategy, preferredPool } from "../forward/strategies.js";
import { Dispatch, MAX_BUFFERED } from "../forward/scheduler.js";
import { Limiter, clientAddress, clientNetwork, clientKey } from "../forward/client.js";
import { MethodPrefix, classify, confirmedKey } from "../forward/rpc.js";
import { RefusalDrains, forwardRequest, stripRpcPrefix, readBody, TooLarge, OverBudget, UploadTimeout, supportedEncoding } from "../forward/proxy.js";
import { Web2Guard, MAX_WEB2_HOSTS, type Lookup, type GuardOptions } from "../forward/web2.js";
import { nodeGetRoute } from "../forward/routes.js";
import { boundAudience } from "../forward/bound.js";

class IdentityConflict extends Error {}

function rpcError(status: number, message: string, code = -32000, request?: Request, retryAfter?: number) {
  // Demos.call discards the response body on non-2xx transport errors.
  // Only local refusals can carry this result. Never suggest a sent
  // transaction is safe to repeat.
  const sdk = request?.method === "POST" && request.headers.has("identity") && request.headers.has("signature");
  return Response.json({
    jsonrpc: "2.0", id: null, error: { code, message },
    ...(sdk && { result: status, response: { data: { valid: false, message } }, require_reply: false, extra: null }),
  }, {
    status: sdk ? 200 : status,
    headers: retryAfter ? { "Retry-After": String(retryAfter) } : {},
  });
}

let requestSeq = 0;
function nextReqId(): string {
  return `req-${++requestSeq}`;
}

export function createServer(
  config: Config,
  store: EndpointStore,
  scheduler: ProbeScheduler,
  scorer: Scorer,
  logger: { info: (msg: string) => void; error: (msg: string) => void; warn: (msg: string) => void; debug: (msg: string) => void },
  options: { lookup?: Lookup; interfaces?: GuardOptions["interfaces"] } = {},
) {
  // Every validator URL the store knows, including those outside the pools.
  const web2 = new Web2Guard(() => store.getAll().map(e => e.endpoint.url), config.server.host, options.lookup,
    { own: config.ownAddresses, retirementSec: config.limits.affinityTtlSec,
      interfaces: options.interfaces, warn: message => logger.warn(message) });
  const digest = (token: string) => createHash("sha256").update(token).digest();
  const secret = config.auth.refreshToken && digest(config.auth.refreshToken);
  const limits = config.limits;
  const drains = new RefusalDrains();
  const dispatch = new Dispatch();
  const limiter = new Limiter(limits);
  const managementLimits = new Limiter({
    ...limits, clientConcurrency: 4, globalConcurrency: 16,
    clientReadRps: 10, globalReadRps: 50, clientReadBps: 65536, globalReadBps: 262144,
    clientExecuteRps: 1, globalExecuteRps: 1, clientExecuteBps: 1, globalExecuteBps: 1,
  }, true);
  const healthLimits = new Limiter({ ...limits, clientReadRps: 10, globalReadRps: 200 });
  let healthCache: { until: number; body: string } | undefined;
  const affinity = store.affinity;
  const pinned = Object.keys(config.expectedNodeKeys).length > 0;
  const trusted = new Set(config.trustForwardedFor);
  let shuttingDown = false;
  const forwardMetrics: ForwardMetrics = {
    total: new Map(), latency: new Map(), errors: new Map(),
    rate_limited: 0, request_too_large: 0, reply_too_large: 0, affinity_misses: 0,
  };

  store.onRetire = url => web2.retire(url);
  store.onRoster = () => web2.refreshRoster();
  web2.refreshRoster();
  store.onRemove = ({ name }) => {
    forwardMetrics.total.delete(name);
    forwardMetrics.latency.delete(name);
    forwardMetrics.errors.delete(name);
  };

  function limited(req: Request, seconds = 1, execute = false) {
    forwardMetrics.rate_limited++;
    const message = `RPC rate limit reached. Retry after ${seconds}s.`;
    return rpcError(429, message, -32005, execute ? req : undefined, seconds);
  }

  const strategy = getStrategy(config.forward.strategy, 2 * limits.maxClients);
  const targetValidators = config.source.targetValidators ?? 20;
  const candidates = (all: EndpointState[], execute: boolean) => {
    const names = execute ? config.executePool : config.readPool;
    return all.filter(e => (!names.length || names.includes(e.endpoint.name)) &&
      (!execute || (!affinity.disputedUrl(e.endpoint.url) &&
        (!pinned || Object.hasOwn(config.expectedNodeKeys, e.endpoint.url)))));
  };
  const preferred = (all: EndpointState[]) => preferredPool(all, config.forward.allowStale,
    config.probe.maxLatencyMs ?? 500, targetValidators);
  // Nodes able to serve a call that not every node can.
  const capable = (all: EndpointState[], subnet?: string, tlsn?: boolean) => all.filter(e =>
    (!subnet || !config.l2psSubnets.includes(subnet) || e.lastHandshake?.subnets?.[subnet] === true) &&
    (!tlsn || !config.tlsnPool.length || config.tlsnPool.includes(e.endpoint.name)));
  const unserved = (all: EndpointState[]) =>
    config.l2psSubnets.some(subnet => !preferred(capable(candidates(all, true), subnet)).length) ||
    (config.tlsnPool.length > 0 && !preferred(capable(candidates(all, false), undefined, true)).length);
  const degraded = (all: EndpointState[]) => store.bootstrapFallback || unserved(all) ||
    preferred(candidates(all, true)).length < targetValidators ||
    preferred(candidates(all, false)).length < targetValidators;

  async function management(req: Request, url: URL, method: string) {
    // Health
    if (method === "GET" && url.pathname === "/health") {
      const now = performance.now();
      if (!healthCache || healthCache.until <= now) {
        const endpoints = store.getAll();
        const healthy = endpoints.filter((e) => e.healthy).length;
        const disputed = endpoints.filter(e => affinity.disputedUrl(e.endpoint.url)).length;
        healthCache = { until: now + 250, body: JSON.stringify({
          degraded: degraded(endpoints),
          status: disputed || !healthy ? "degraded" : "ok",
          version: "1.0.0",
          uptime: Math.floor(process.uptime()),
          endpoints: {
            total: endpoints.length,
            healthy,
            disputed,
            stale: endpoints.filter((e) => e.stale).length,
          },
        }) };
      }
      return new Response(healthCache.body, { headers: { "Content-Type": "application/json" } });
    }

    // Status
    if (!secret) return rpcError(403, "Management access disabled");
    const token = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token || !timingSafeEqual(digest(token), secret)) {
      return rpcError(401, "Management bearer token required");
    }

    if (method === "GET" && url.pathname === "/status") {
      const all = store.getAll();
      const summary = {
        degraded: degraded(all),
        total: all.length,
        disputed: all.filter(e => affinity.disputedUrl(e.endpoint.url)).length,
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
        proxyBlocked: !!s.proxyBlocked,
        disputed: affinity.disputedUrl(s.endpoint.url),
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
        JSON.stringify({ summary, rpcs }, null, 2),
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
      try {
        await scheduler.refresh(true);
        if (store.getSourceError()) throw new Error(store.getSourceError()!);
        const endpoints = store.getAll();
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

    return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
  }

  const server = Bun.serve({
    development: false,
    error: () => rpcError(500, "Internal server error"),
    port: config.server.port,
    hostname: config.server.host,
    // Bun bounds incomplete headers before fetch runs, including keep-alive requests.
    idleTimeout: 5,
    maxRequestBodySize: Math.max(128 * 1024 * 1024, limits.maxBodyBytes),
    fetch: async (req, server) => {
      if (shuttingDown) {
        return rpcError(503, "Shutting down");
      }

      let url: URL;
      try { url = new URL(req.url); }
      catch { return rpcError(400, "Invalid request URL", -32600); }
      const rawPath = req.url.slice(req.url.indexOf("/", req.url.indexOf("://") + 3));
      const canonical = rawPath === url.pathname;
      const method = req.method;

      // Forwarder: anything not matching a reserved API path goes upstream
      const isReserved = canonical && (
        url.pathname === "/health" ||
        url.pathname === "/status" ||
        url.pathname.startsWith("/status/") ||
        url.pathname === "/metrics" ||
        url.pathname === "/refresh" ||
        url.pathname === "/openapi.json" ||
        url.pathname === "/docs");

      const refuse = (status: number, message: string, code?: number) =>
        rpcError(status, message, code, isReserved ? undefined : req);
      const peer = server.requestIP(req)?.address ?? "unknown";
      const ip = clientAddress(peer, req.headers.get("x-forwarded-for"), trusted);
      const declared = Number(req.headers.get("content-length"));
      const hasBody = declared > 0 || req.headers.has("transfer-encoding") || !!req.body;
      // A refused small declared body is read (at most 16 KiB, 1 s) so the
      // connection stays reusable. Closing it instead makes a refused flood
      // reconnect for every request, and Bun's accept loop then starves every
      // timer (measured: a 12 s stall for 2,048 looping connections). Large,
      // unknown-length or slow bodies are never read: cancel and close.
      const address = clientKey(ip);
      const network = clientNetwork(address);
      const rejectUpload = async (response: Response, drained = false) => {
        if (!hasBody || drained) return response;
        if (!req.bodyUsed && await drains.discard(req, address)) return response;
        req.body?.cancel().catch(() => {});
        response.headers.set("Connection", "close");
        return response;
      };
      if (!isReserved && (method === "HEAD" ||
          (declared > 0 && declared <= MAX_BUFFERED))) {
        const turn = dispatch.enter(network, address);
        if (!turn) {
          return rejectUpload(limited(req, 1, method === "POST"));
        }
        if (turn !== true) await turn;
      }
      const health = isReserved && method === "GET" && url.pathname === "/health" && !hasBody;
      const slot = (health ? healthLimits : isReserved ? managementLimits : limiter).acquire(ip, !isReserved);
      if (!slot) {
        return rejectUpload(limited(req, 1, !isReserved && method === "POST"));
      }
      const reqId = nextReqId();
      try {
        // GET "/" answers SDK connect locally; listed node GET routes go upstream.
        const route = !isReserved && method === "GET" && stripRpcPrefix(rawPath) === undefined
          ? nodeGetRoute(rawPath) : undefined;
        const pathname = isReserved ? url.pathname : stripRpcPrefix(rawPath) ?? route?.path;
        const verbOK = isReserved ? method === (pathname === "/refresh" ? "POST" : "GET")
          : method === "POST" || method === "GET";
        const encodingOK = supportedEncoding(req.headers);
        const invalidGet = method === "GET" && hasBody;
        if (invalidGet || !pathname || !verbOK || !encodingOK || declared > limits.maxBodyBytes) {
          // Bun can hide a body stream. Charge framing before cancelling,
          // including on local routes, and never reuse an unread connection.
          if (hasBody) slot.rejectBody(declared || limits.maxBodyBytes);
          if (invalidGet) return rejectUpload(declared > limits.maxBodyBytes
            ? rpcError(413, "Request too large", -32600)
            : rpcError(400, "GET requests cannot carry a body", -32600));
          const wait = slot.reject();
          if (wait) return rejectUpload(limited(req, wait, !isReserved));
          if (!pathname) return rejectUpload(rpcError(403, "Unsupported RPC path", -32600));
          if (!verbOK) return rejectUpload(rpcError(405, "Unsupported HTTP method", -32600));
          if (!encodingOK) return rejectUpload(refuse(415, "Unsupported encoding", -32600));
          forwardMetrics.request_too_large++;
          return rejectUpload(refuse(413, "Request too large", -32600));
        }
        // SDK connect needs no upload permit, read turn or upstream quota.
        if (health || (!isReserved && method === "GET" && !route)) {
          const denied = slot.connect();
          return denied ? limited(req, denied) : health ? management(req, url, method) : Response.json({ ok: true });
        }
        const wait = slot.start(declared, isReserved ? "read" : undefined);
        if (wait) {
          return rejectUpload(limited(req, wait, !isReserved && method === "POST"));
        }
        const path = pathname;
        let body;
        let hint: "read" | "execute" | undefined = isReserved ? "read" : undefined;
        try {
          const prefix = new MethodPrefix();
          let received = 0;
          const checkReadSize = () => {
            if (hint === "read" && Math.max(received, declared || 0) > limits.maxReadBodyBytes) throw new TooLarge();
          };
          body = await readBody(req, limits.maxBodyBytes, chunk => {
            if (!chunk.byteLength) return 0;
            received += chunk.byteLength;
            hint ??= prefix.push(chunk);
            if (!hint) return slot.provisional(chunk.byteLength);
            const denied = slot.receive(chunk.byteLength, hint);
            checkReadSize();
            return denied;
          }, 1000, slot.uploadWait, { drains, client: address });
          if (!hint) {
            hint = prefix.finish();
            checkReadSize();
            const denied = slot.receive(0, hint);
            if (denied) return limited(req, denied, true);
          }
        } catch (error) {
          const denied = slot.reject();
          if (error instanceof OverBudget) return rejectUpload(limited(req, error.wait, hint === "execute"), error.drained);
          if (denied) return rejectUpload(limited(req, denied));
          if (error instanceof UploadTimeout) return rejectUpload(refuse(408, "Upload timeout", -32600));
          if (!(error instanceof TooLarge)) return rejectUpload(refuse(400, "Invalid body", -32600));
          forwardMetrics.request_too_large++;
          return rejectUpload(refuse(413, "Request too large", -32600));
        }
        const parseWait = slot.parseDelay();
        if (parseWait) return limited(req, parseWait, hint === "execute");
        if (isReserved) {
          const denied = await slot.admit("read", body?.byteLength ?? 0, req.signal);
          if (denied) return limited(req, denied);
          return await management(req, url, method);
        }
        const rpc = classify(body, hint, route);
        if (rpc.forbidden || rpc.invalid || /[,\s]/.test(req.headers.get("identity") ?? "")) {
          const denied = slot.refuseEnvelope();
          if (denied) return limited(req, denied, hint === "execute");
          return rpc.forbidden ? rpcError(403, "Unsupported wallet method or operation", -32601) :
            refuse(400, "Invalid RPC envelope, transaction hash or node public key", -32600);
        }
        if (rpc.ambiguous) {
          const denied = slot.refuseEnvelope();
          return denied ? limited(req, denied, hint === "execute") : refuse(400, "Ambiguous RPC envelope", -32600);
        }
        // Check eligibility before granting priority, then resolve again after
        // the wait. Pool membership, identity or health may have changed.
        const confirm = rpc.kind === "execute" && !rpc.broadcast;
        const identity = req.headers.get("identity") ?? "";
        const pqc = confirm && /^(?:falcon|ml-dsa):(?:0x)?[a-f0-9]+$/i.test(identity) &&
          /^(?:0x)?[a-f0-9]+$/i.test(req.headers.get("signature") ?? "");
        // The broadcast of a confirmation this instance accepted, naming a
        // key that still maps to an eligible upstream, waits in the broadcast
        // lane. It pays the same tokens and positions. All checks repeat
        // after the wait.
        const eligible = (url: string | undefined) => {
          const state = url ? store.getByUrl(url) : undefined;
          return !!state && state.healthy && (!state.stale || config.forward.allowStale) &&
            candidates([state], true).length > 0;
        };
        const confirmedUrl = rpc.broadcast && rpc.nodeKey ? affinity.get(rpc.nodeKey) : undefined;
        // One receipt, one place: claimed here, synchronously with entering
        // the queue, so concurrent copies of one proof find it taken. It is
        // spent by admission and returned only if this entry never starts.
        const restore = confirmedUrl && eligible(confirmedUrl)
          ? affinity.claim(rpc.hash, confirmedUrl, address) : undefined;
        let delay: number;
        try {
          delay = await slot.admit(rpc.kind, body?.byteLength ?? 0, req.signal,
            rpc.kind === "read" ? { wallet: rpc.wallet, height: rpc.height, bulk: rpc.bulk } : { priority: !!restore });
        } catch (error) {
          restore?.();
          throw error;
        }
        if (delay) {
          restore?.();
          return limited(req, delay, rpc.kind === "execute");
        }
        // A body-bound call is signed for one node: send it there or nowhere.
        const audience = req.headers.has("audience") ? boundAudience(req.headers, body) : undefined;
        if (audience === null || (audience && rpc.kind === "execute")) {
          return refuse(400, "Invalid body-bound credentials", -32600);
        }
        if (rpc.kind === "execute" || rpc.web2) {
          // After admission, so the lookups are paid from the sender's share.
          const verdict = await web2.check(rpc.kind === "execute" ? rpc.transaction : rpc.web2, ip, network, req.signal);
          if (verdict === "busy") return limited(req, 1, true);
          if (verdict === "roster") return refuse(503, "Web2 request cannot be checked while a validator address is unresolved. Retry later.");
          if (verdict) return refuse(403, verdict === "blocked" ? "Web2 request target not allowed"
            : verdict === "hosts" ? `Too many web2 hosts in one transaction (at most ${MAX_WEB2_HOSTS})`
            : "Web2 request host could not be resolved", -32600);
        }

        const roster = store.getAll();
        let endpoints = candidates(roster, rpc.kind === "execute");
        // Only a validator with individual client attribution may check
        // credentials that this gateway cannot verify itself.
        if (pqc && endpoints.length) {
          endpoints = endpoints.filter(e => !store.validatorLimits.shared(e.endpoint.url));
          if (!endpoints.length) return refuse(401, "PQC confirmation requires a validator with client attribution");
        }
        // A confirmed or body-bound call goes back to the node it names.
        if (!rpc.broadcast && !audience) {
          endpoints = capable(endpoints, rpc.subnet, rpc.tlsn);
          if (!endpoints.length && rpc.subnet) return refuse(503, "No available node is a member of this L2PS subnet");
          endpoints = preferred(endpoints);
        }
        const pinned = rpc.nodeKey ?? audience;
        const nodeUrl = pinned && affinity.get(pinned);
        const target = nodeUrl && endpoints.find(e => e.endpoint.url === nodeUrl &&
          e.healthy && (!e.stale || config.forward.allowStale))?.endpoint;
        if (audience && !target) {
          return refuse(503, affinity.disputed(audience) ? "Conflicting identities for the node this request is signed for"
            : "The node this request is signed for is unavailable");
        }
        if (rpc.broadcast && !target) {
          forwardMetrics.affinity_misses++;
          if (rpc.nodeKey && affinity.disputed(rpc.nodeKey)) {
            return refuse(409, "Conflicting confirming node identities. Confirm again.");
          }
          return nodeUrl ? refuse(503, "Confirming node unavailable. Confirm again.") :
            refuse(409, "Unknown or expired confirming node key. Confirm again.");
        }
        const operation = rpc.kind === "read" ? (rpc.nonce ? "nonce" : "read") : rpc.broadcast ? "broadcast" : "confirm";
        let signer: string | undefined;
        // The audience node verifies body-bound credentials itself.
        let credentials = pqc || !!audience;
        if (!credentials && (req.headers.has("identity") || req.headers.has("signature"))) {
          const info = agreedNetworkInfo(roster, config.chainId);
          // During bootstrap a fresh login can travel to the node, but
          // only a fully verified transaction may spend signer credit.
          const checkTx = confirm && info?.chainId != null;
          const key = verifiedSigner(req.headers, info, checkTx ? rpc.transaction : undefined);
          if (checkTx && (!key || !rpc.transaction)) {
            return refuse(401, "Invalid confirmation credentials or signed transaction");
          }
          credentials = !!key;
          if (checkTx) signer = key;
        }
        let attempt = 0;
        const maxRetries = config.forward.maxRetries;

        logger.debug(`[${reqId}] forward ${method} ${path} strategy=${config.forward.strategy}`);

        while (true) {
          if (req.signal.aborted) return new Response(null, { status: 499 });
          if (attempt) endpoints = endpoints.filter(e => store.getByUrl(e.endpoint.url) === e);
          let ep = target || strategy(endpoints, config.forward.allowStale, 0, rpc.kind + address);
          if (!ep) {
            logger.warn(`[${reqId}] no healthy upstream available`);
            return attempt ? rpcError(502, "Upstream failed, outcome unknown") :
              refuse(503, "No healthy upstream endpoints available");
          }

          if (attempt > 0) {
            const wait = slot.charge(rpc.kind, body?.byteLength ?? 0);
            if (wait) return limited(req, wait);
          }
          // No request has been sent yet. Try another eligible destination
          // when the preferred one has exhausted this client's allowance.
          const identityTx = confirm && rpc.transaction?.content?.data?.[0] === "identity";
          const take = (url: string) => store.validatorLimits.take(url, address, operation, signer, identityTx);
          let done = take(ep.url);
          if (!done && !target) {
            for (const other of endpoints) {
              if (other.endpoint.url === ep.url || !other.healthy ||
                  (other.stale && !config.forward.allowStale)) continue;
              done = take(other.endpoint.url);
              if (done) {
                ep = other.endpoint;
                break;
              }
            }
          }
          if (!done) return limited(req, 1, rpc.kind === "execute");
          const state = store.getByUrl(ep.url);
          if (!state || (rpc.kind === "execute" && affinity.disputedUrl(ep.url))) {
            done();
            return attempt ? rpcError(502, "Upstream failed, outcome unknown") :
              refuse(503, "Upstream no longer eligible");
          }
          const canRetry = rpc.kind === "read" && !target && config.forward.strategy === "failover" && attempt < maxRetries;
          if (canRetry) endpoints = endpoints.filter(e => e.endpoint.url !== ep.url);
          const retry = canRetry && strategy(endpoints, config.forward.allowStale, 0);
          const start = Date.now();
          try {
            const upstream = await forwardRequest(req, ep, path, ip, body, credentials, rpc.kind === "execute");
            const latency = Date.now() - start;
            if (store.getByUrl(ep.url) === state) {
              forwardMetrics.total.set(ep.name, (forwardMetrics.total.get(ep.name) ?? 0) + 1);
              const latArr = forwardMetrics.latency.get(ep.name) ?? [];
              latArr.push(latency);
              if (latArr.length > 100) latArr.shift();
              forwardMetrics.latency.set(ep.name, latArr);
            }

            if (upstream.status === 429 || upstream.status === 403) {
              // Client attribution, including identity-limit retryAfter:null,
              // never changes eligibility. Only independent control pings do.
              if (!identityTx) store.refused(state, address);
              slot.discard(upstream);
              return limited(req, 60, true);
            }
            if (upstream.status >= 500 && retry) {
              attempt++;
              logger.info(`[${reqId}] upstream ${ep.name} returned ${upstream.status}, failover attempt ${attempt}`);
              slot.discard(upstream);
              continue;
            }

            logger.info(`[${reqId}] forwarded to ${ep.name} latency=${latency}ms status=${upstream.status}`);
            if (rpc.kind === "execute" && upstream.status >= 500) {
              slot.discard(upstream);
              return rpcError(502, "Upstream execute failed, outcome unknown");
            }
            return await slot.buffer(upstream, req.signal, bytes => {
              if (rpc.hash && !rpc.broadcast && upstream.ok && req.method === "POST" && path === "/" &&
                  state && store.getByUrl(ep.url) === state) {
                const key = confirmedKey(bytes, rpc.hash);
                if (key && !affinity.remember(key, ep.url)) {
                  scheduler.recheck(state);
                  logger.warn(`[${reqId}] conflicting node identity from ${ep.name}`);
                  throw new IdentityConflict();
                }
                if (key) affinity.receipt(rpc.hash, ep.url, address);
              }
            }, () => logger.warn(`[${reqId}] downstream reply deadline exceeded`));
          } catch (err: any) {
            if (req.signal.aborted) return new Response(null, { status: 499 });
            if (err instanceof IdentityConflict) return refuse(502, "Conflicting confirming node identity. Confirmation outcome unknown. Check status before resubmitting.");
            if (err instanceof OverBudget) return limited(req, err.wait);
            if (err instanceof TooLarge) {
              forwardMetrics.reply_too_large++;
              return rpcError(502, "Upstream reply too large");
            }
            if (store.getByUrl(ep.url) === state) forwardMetrics.errors.set(ep.name, (forwardMetrics.errors.get(ep.name) ?? 0) + 1);
            if (retry) {
              attempt++;
              logger.info(`[${reqId}] upstream ${ep.name} failed (${err.message}), failover attempt ${attempt}`);
              continue;
            }
            logger.error(`[${reqId}] upstream ${ep.name} failed after ${attempt} retries: ${err.message}`);
            return rpcError(502, rpc.broadcast ? "Confirmation upstream unreachable" : "Bad Gateway");
          } finally {
            done();
          }
        }
      } finally {
        slot.release();
      }
    },
  });

  function gracefulShutdown() {
    logger.info("Shutting down gracefully...");
    shuttingDown = true;
    scheduler.stop();

    const waitMax = 10000;
    const start = Date.now();
    const interval = setInterval(() => {
      if (limiter.active + managementLimits.active === 0 || Date.now() - start > waitMax) {
        clearInterval(interval);
        server.stop();
        process.exit(0);
      }
    }, 100);
  }

  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);

  return { server, forwardMetrics, limiter };
}
