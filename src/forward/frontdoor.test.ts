import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { transaction, confirmation, sdk } from "../../test/wallet.js";
import type { RPCResponseWithValidityData, ValidityData } from "@kynesyslabs/demosdk/types";

import { connect } from "node:net";
import { request } from "node:http";
import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "../config.js";
import { EndpointStore } from "../store/endpointStore.js";
import { Scorer } from "../store/scorer.js";
import { ProbeScheduler } from "../probe/scheduler.js";
import { createServer } from "../server/http.js";
import { Limiter, clientAddress, clientNetwork } from "./client.js";
import { verifiedSigner } from "./validator.js";
import { DrainGuard, Replies, replySource } from "./replies.js";
import { RefusalDrains, readBody, TooLarge, upstreamURL, stripRpcPrefix } from "./proxy.js";
import { Affinity, classify, ingressMethod } from "./rpc.js";
import type { Config } from "../types.js";
import type { Lookup } from "./web2.js";

const limits = loadConfig([]).limits;
const readCall = { method: "nodeCall", params: [{ message: "getLastBlockHash" }] };
const auth = { headers: { authorization: "Bearer testing" } };
const quiet = () => {};
const logger = { info: quiet, warn: quiet, error: quiet, debug: quiet };
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop();
});

const legacy = { chainId: 1, signatureDomain: false, nonceEnforcement: false };
const nodeKeys: Record<string, string> = { a: "aa", b: "bb", c: "cc", d: "dd", e: "ee" };

function fixture(edit: (cfg: Config) => void = quiet, names = ["a", "b"], lookup?: Lookup) {
  const cfg = loadConfig([]);
  cfg.server = { host: "127.0.0.1", port: 0 };
  cfg.forward.strategy = "round_robin";
  cfg.auth.refreshToken = "testing";
  edit(cfg);
  const blocked = new Set<string>();
  const latency = { read: 0, execute: 0 };
  const failing = new Set<string>();
  const addressBlocked = new Set<string>();
  const authenticate = new Set<string>();
  const hits: string[] = [];
  const received: Request[] = [];
  const store = new EndpointStore(5, cfg.limits, cfg.expectedNodeKeys);
  const endpoints = names.map(name => {
    const node = Bun.serve({
      hostname: cfg.server.host, port: 0,
      async fetch(req) {
        hits.push(name);
        received.push(req);
        if (req.method === "GET") {
          await Bun.sleep(latency.read);
          return Response.json({ ok: true });
        }
        const request = await req.json() as {
          method?: string;
          large?: boolean;
          reply?: string;
          data?: { hash: string };
          params?: { message?: string; data: { hash?: string; response?: ValidityData } & Partial<ValidityData> }[];
        };
        if (request.method === "execute" && authenticate.has(name) && !verifiedSigner(req.headers, legacy)) {
          return new Response(null, { status: 401 });
        }
        if (request.method === "execute" && latency.execute) await Bun.sleep(latency.execute);
        if (request.method !== "execute" && latency.read) await Bun.sleep(latency.read);
        if (request.params?.[0]?.message === "getNetworkInfo") {
          return Response.json({ result: 200, response: { chainId: "testnet" } });
        }
        if (request.params?.[0]?.message === "getNetworkParameters") {
          return Response.json({ result: 200, response: { networkFee: 3, rpcFee: 1 } });
        }
        if (request.params?.[0]?.message === "getAddressInfo") {
          return Response.json({ result: 200, response: { balance: "123" } });
        }
        if (request.params?.[0]?.message === "getAddressNonce") {
          return Response.json({ result: 200, response: { response: 7 } });
        }
        if (request.params?.[0]?.message === "getTransactionStatus") {
          return Response.json({ result: 200, response: { hash: request.params[0].data.hash, state: "included", blockNumber: 7 } });
        }
        if (blocked.has(name)) await Bun.sleep(300);
        if (addressBlocked.has(name)) return new Response(null, { status: 429 });
        if (failing.has(name)) return new Response(null, { status: 500 });
        if (request.large) return new Response(new Uint8Array(8 * 1024 ** 2));
        if (request.reply) return new Response(request.reply);
        const hash = request.params?.[0]?.data?.hash ?? request.data?.hash;
        const d = request.params?.[0]?.data;
        const validity = d?.response?.rpc_public_key ? d.response : d;
        if (validity?.rpc_public_key && (validity.rpc_public_key.data.replace(/^0x/i, "").toLowerCase() !== nodeKeys[name] ||
            (validity.signature?.data && validity.signature.data !== name))) {
          return new Response("Invalid proof", { status: 400 });
        }
        return new Response(JSON.stringify(confirmation(hash, nodeKeys[name]!, name)), { headers: { "seen": req.headers.get("x-forwarded-for")! } });
      },
    });
    cleanup.push(() => node.stop(true));
    return { name, url: node.url.origin, tags: [], weight: 1 };
  });
  store.updateEndpoints(endpoints);
  for (const ep of endpoints) {
    store.getByUrl(ep.url)!.lastHandshake = { kind: "handshake", success: true, networkInfo: legacy,
      peerIdentity: nodeKeys[ep.name]!, timestamp: Date.now(), latencyMs: 1, blockNumber: 1, failure: "ok" };
    store.setHealth(ep.url, 1, true, false);
  }
  const { server, forwardMetrics } = createServer(cfg, store, new ProbeScheduler(store, cfg, logger), new Scorer(cfg), logger, { lookup });
  cleanup.push(() => server.stop(true));
  const post =(body: unknown, ip = "192.0.2.1") => fetch(server.url + "rpc/", {
    method: "POST", headers: { "X-Forwarded-For": ip }, body: JSON.stringify(body),
  });
  const metrics = () => fetch(server.url + "metrics", auth).then(r => r.text());
  return { received, latency, addressBlocked, blocked, authenticate, forwardMetrics, failing, hits, store, endpoints, post, metrics, url: server.url };
}

test("per-client and global request and byte budgets are independent by method", () => {
  for (const overrides of [
    { clientReadRps: 1, globalReadRps: 2 },
    { clientReadBps: 10, globalReadBps: 20 },
  ]) {
    const limiter = new Limiter({ ...limits, ...overrides });
    const first = limiter.acquire("a")!;
    expect(first.charge("read", 10)).toBe(0);
    expect(first.charge("read", 10)).toBe(1);
    expect(limiter.acquire("b")!.charge("read", 10)).toBe(0);
    expect(limiter.acquire("c")!.charge("read", 10)).toBe(1);
    expect(first.charge("execute", 10)).toBe(0);
  }
});

test("LRU retains recent budgets, never evicts active clients and bounds concurrency", () => {
  const limiter = new Limiter({ ...limits, maxClients: 2, clientReadRps: 1, clientConcurrency: 1 });
  for (const ip of ["a", "b", "a", "c"]) {
    const slot = limiter.acquire(ip)!;
    slot.charge("read", 1);
    slot.release();
  }
  expect(limiter.tracked).toBe(2);
  expect(limiter.acquire("a")!.charge("read", 1)).toBe(1);
  expect(limiter.acquire("a")).toBeUndefined();
  expect(limiter.acquire("b")!.charge("read", 1)).toBe(0);
  expect(limiter.acquire("c")).toBeUndefined();
  const global = new Limiter({ ...limits, globalConcurrency: 1 });
  const first = global.acquire("a")!;
  expect(first.charge("read", 1)).toBe(0);
  const second = global.acquire("b")!;
  expect(second.charge("read", 1)).toBe(1);
  second.release();
  first.release();
  expect(global.acquire("b")).toBeDefined();
});

test("stops a chunked body at the first excess chunk", async () => {
  let chunks = 0, cancelled = false;
  const body = new ReadableStream({
    pull(c) { chunks++; c.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const req = new Request("http://localhost", { method: "POST", body });
  await expect(readBody(req, 7)).rejects.toBeInstanceOf(TooLarge);
  expect(chunks).toBe(2);
  expect(cancelled).toBe(true);
});

test("capped reply buffering cancels an oversized chunked reply", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  });
  await expect(readBody(new Response(body), 7)).rejects.toBeInstanceOf(TooLarge);
  expect(cancelled).toBe(true);
});

test("a paused downstream reader releases the only forwarding slot after buffering", async () => {
  const f = fixture(c => { c.limits.globalConcurrency = 1; c.trustForwardedFor = ["127.0.0.1"]; });
  const slow = request(f.url, { method: "POST" });
  cleanup.push(() => slow.destroy());
  await new Promise<void>((resolve, reject) => {
    slow.once("response", res => { res.pause(); resolve(); });
    slow.once("error", reject);
    slow.end(JSON.stringify({ ...readCall, large: true }));
  });
  expect((await f.post(readCall)).status).toBe(200);
  expect(f.hits).toHaveLength(2);
});

test("413 and 429 never forward, untrusted XFF cannot reset the budget", async () => {
  const f = fixture(c => Object.assign(c.limits, { clientReadRps: 1, maxBodyBytes: 128 }));
  expect((await f.post("x".repeat(127))).status).toBe(413);
  const ok = await f.post(readCall);
  expect(ok.headers.get("seen")).toBe("127.0.0.1");
  const denied = await f.post(readCall, "192.0.2.2");
  expect(denied.status).toBe(429);
  // Selection stops before another read token is spent.
  expect(denied.headers.get("retry-after")).toBe("1");
  expect(f.hits.length).toBe(1);
  const metrics = await f.metrics();
  expect(metrics).toContain("omnipoint_rate_limited_total 1");
  expect(metrics).toContain("omnipoint_request_too_large_total 1");
});

test("trusted proxies walk from the right and forward only the resolved client", async () => {
  const trusted = new Set(["127.0.0.1", "::1"]);
  expect(clientAddress("::ffff:127.0.0.1", "192.0.2.2, 192.0.2.1, ::1", trusted)).toBe("192.0.2.1");
  const f = fixture(c => {
    c.trustForwardedFor = [...trusted];
    c.limits.clientReadRps = 1;
  });
  expect((await f.post(readCall)).headers.get("seen")).toBe("192.0.2.1");
  expect((await f.post(readCall, "192.0.2.2")).status).toBe(200);
});

function tx(extra: string, hash?: string, key = "aa") {
  const data = extra === "confirmTx" ? { hash } :
    confirmation(hash, key);
  return { method: "execute", params: [{ extra, data }] };
}

function broadcast(data: unknown) {
  return { method: "execute", params: [{ extra: "broadcastTx", data }] };
}

test("same-IP round-robin confirmations route each proof to its signer", async () => {
  const f = fixture(c => { c.limits.clientExecuteRps = 10; });
  const confirm = tx("confirmTx", "shared-hash");
  const first = await (await f.post(confirm)).json();
  const second = await (await f.post(confirm)).json();
  const a = f.hits[0]!, b = f.hits[1]!;
  expect(a).not.toBe(b);
  expect((await f.post(broadcast(first))).status).toBe(200);
  expect((await f.post(broadcast(second))).status).toBe(200);
  expect(f.hits).toEqual([a, b, a, b]);
});

test("concurrent duplicate confirmations and a fifth signer retain their own routes", async () => {
  const f = fixture(c => { c.limits.clientExecuteRps = 12; }, Object.keys(nodeKeys));
  const confirm = () => f.post(tx("confirmTx", "shared-hash")).then(r => r.json());
  const proofs = [...await Promise.all([confirm(), confirm()]), await confirm(), await confirm(), await confirm()];
  expect(new Set(f.hits).size).toBe(5);
  for (const proof of proofs) {
    expect((await f.post(broadcast(proof))).status).toBe(200);
  }
  expect(f.hits.slice(5).sort()).toEqual(Object.keys(nodeKeys));
});

test("forged key reaches only the named node and cannot redirect honest proofs", async () => {
  const f = fixture(c => { c.limits.clientExecuteRps = 10; });
  const confirm = tx("confirmTx", "shared-hash");
  const first = await (await f.post(confirm)).json();
  await f.post(confirm);
  const a = f.hits[0]!, b = f.hits[1]!;
  expect(a).not.toBe(b);
  const forged = structuredClone(first) as RPCResponseWithValidityData;
  forged.response.rpc_public_key.data = nodeKeys[b]!;
  expect((await f.post(broadcast(forged))).status).toBe(400);
  expect((await f.post(broadcast(first))).status).toBe(200);
  expect(f.hits).toEqual([a, b, b, a]);
});

test("unknown and unhealthy keys never fall back to another confirming node", async () => {
  const f = fixture(c => { c.limits.clientExecuteRps = 10; });
  for (let i = 0; i < 2; i++) await f.post(tx("confirmTx", "x"));
  f.store.setHealth(f.endpoints[0]!.url, 0, false, false);
  expect((await f.post(tx("broadcastTx", "x", "aa"))).status).toBe(503);
  expect((await f.post(tx("broadcastTx", "x", "cc"))).status).toBe(409);
  expect(f.hits.sort()).toEqual(["a", "b"]);
  expect(await f.metrics()).toContain("omnipoint_affinity_misses_total 2");
});

test("method pools reject hashless transactions even at a shared IP", async () => {
  const f = fixture(c => {
    c.readPool = ["a"];
    c.executePool = ["b"];
    c.trustForwardedFor = ["127.0.0.1"];
  });
  await f.post(readCall);
  expect((await f.post(tx("confirmTx"))).status).toBe(400);
  expect((await f.post(tx("broadcastTx"), "192.0.2.2")).status).toBe(400);
  expect((await f.post(tx("broadcastTx"))).status).toBe(400);
  await f.post(tx("confirmTx", "a"));
  await f.post(tx("broadcastTx", "a", "bb"));
  expect(f.hits).toEqual(["a", "b", "b"]);
});

test("node key cache evicts the least recently refreshed key and expires entries", () => {
  let now = 0;
  const affinity = new Affinity({ ...limits, maxAffinities: 2, affinityTtlSec: 1 }, () => now);
  affinity.remember("aa", "one");
  affinity.remember("bb", "two");
  now = 500;
  affinity.remember("aa", "one");
  affinity.remember("cc", "three");
  expect(affinity.get("bb")).toBeUndefined();
  now = 1000;
  expect(affinity.get("aa")).toBe("one");
  expect(affinity.get("cc")).toBe("three");
  now = 1500;
  expect(affinity.get("aa")).toBeUndefined();
});

test("only successful handshakes teach the proxy a hex node identity", async () => {
  const f = fixture();
  const url = f.endpoints[1]!.url;
  const result = { kind: "handshake", timestamp: Date.now(), success: true,
    peerIdentity: "0xBB", blockNumber: 1, latencyMs: 1, failure: "ok" } as const;
  f.store.recordHandshake(url, { ...result, success: false });
  expect((await f.post(tx("broadcastTx", "x", "bb"))).status).toBe(409);
  f.store.recordHandshake(url, result);
  recoverWithPing(f.store, url);
  expect((await f.post(tx("broadcastTx", "x", "bb"))).status).toBe(200);
  expect(f.hits).toEqual(["b"]);
});

test("signing metadata uses ordinary reads and keeps the nodeCall restrictions", async () => {
  const f = fixture();
  for (const message of ["getNetworkInfo", "getNetworkParameters"]) {
    const body = { method: "nodeCall", params: [{ message, extra: "" }] };
    expect(classify(await Response.json(body).arrayBuffer())).toEqual({
      kind: "read", wallet: false, bulk: false, height: false, nonce: false,
    });
    expect((await f.post(body)).status).toBe(200);
    expect((await f.post({ ...body, params: [{ message, extra: "confirmTx" }] })).status).toBe(403);
  }
  const denied = await f.post({ method: "nodeCall", params: [{ message: "getPeerlist" }] });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: { code: -32601 } });
  expect(f.hits).toHaveLength(2);
});

test("SDK reads signing metadata and nonce, confirms and broadcasts the unchanged reply", async () => {
  const f = fixture();
  const client = await sdk(f.url);
  expect(await client.nodeCall("getNetworkInfo")).toEqual({ chainId: "testnet" });
  expect(await client.nodeCall("getNetworkParameters")).toEqual({ networkFee: 3, rpcFee: 1 });
  expect(await client.getAddressNonce("aa")).toBe(7);
  const reply = await client.call("execute", "", transaction("sdk"), "confirmTx") as RPCResponseWithValidityData;
  expect(reply.response.data.valid).toBe(true);
  expect((await client.call("execute", "", reply, "broadcastTx")).result).toBe(200);
  expect(f.hits).toHaveLength(5);
  expect(f.hits[4]).toBe(f.hits[3]);
}, 15000);

test("direct validity data and wrapped replies normalize prefixed keys", async () => {
  const f = fixture(quiet, ["a"]);
  const reply = confirmation("x", "0xAA");
  await f.post({ ...tx("confirmTx", "x"), reply: JSON.stringify(reply) });
  expect((await f.post(broadcast(reply.response))).status).toBe(200);
  expect((await f.post(broadcast({ ...reply.response, response: { data: {} } }))).status).toBe(200);
  expect((await f.post(broadcast(confirmation("x", "aa")))).status).toBe(200);
});

test("missing, malformed and conflicting broadcast keys are rejected", async () => {
  const f = fixture();
  const missingKey = broadcast({ response: { data: { transaction: transaction("x") } } });
  for (const body of [missingKey, broadcast(confirmation("x", "xyz")), {
    method: "execute", params: ["aa", "bb"].map(key => ({
      extra: "broadcastTx", data: confirmation("x", key),
    })),
  }]) expect((await f.post(body)).status).toBe(400);
  expect((await f.post({ ...missingKey, rpc_public_key: { data: "aa" } })).status).toBe(400);
  expect(f.hits).toHaveLength(0);
});

test("declared oversized upstream reply becomes a counted 502", async () => {
  const f = fixture(c => { c.limits.maxReplyBytes = 2; });
  expect((await f.post({ ...readCall, reply: "abc" })).status).toBe(502);
  expect(await f.metrics()).toContain("omnipoint_reply_too_large_total 1");
});

test("global execute budget blocks other clients but leaves reads available", async () => {
  const f = fixture(c => {
    c.limits.globalExecuteRps = 1;
    c.trustForwardedFor = ["127.0.0.1"];
  });
  expect((await f.post(tx("confirmTx", "x"))).status).toBe(200);
  expect((await f.post(tx("confirmTx", "y"), "192.0.2.2")).status).toBe(429);
  expect((await f.post(readCall)).status).toBe(200);
  expect(f.hits.length).toBe(2);
});

test("limit and pool environment overrides preserve remaining file defaults", () => {
  const env = process.env;
  const before = [env.OMNIPOINT_MAX_CLIENTS, env.OMNIPOINT_READ_POOL];
  try {
    env.OMNIPOINT_MAX_CLIENTS = "27";
    env.OMNIPOINT_READ_POOL = "a, b";
    const cfg = loadConfig([]);
    expect(cfg.limits).toEqual({ ...limits, maxClients: 27 });
    expect(cfg.readPool).toEqual(["a", "b"]);
    env.OMNIPOINT_MAX_CLIENTS = "0";
    expect(() => loadConfig([])).toThrow("maxClients");
  } finally {
    for (const [i, key] of ["OMNIPOINT_MAX_CLIENTS", "OMNIPOINT_READ_POOL"].entries()) {
      if (before[i] === undefined) delete env[key];
      else env[key] = before[i];
    }
  }
});

test("HTTP chunked upload gets 413 before the client finishes writing", async () => {
  const f = fixture(c => { c.limits.maxBodyBytes = 8; });
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(f.url, { method: "POST" }, res => {
      res.resume();
      resolve(res.statusCode);
      req.destroy();
    });
    req.on("error", reject);
    req.setTimeout(1500, () => req.destroy(new Error("No early response")));
    req.write("123456789");
  });
  expect(status).toBe(413);
  expect(f.hits).toHaveLength(0);
});

test("incomplete headers expire despite periodic input on new and reused connections", async () => {
  const f = fixture();
  await Promise.all([false, true].map(reuse => new Promise<void>((resolve, reject) => {
    const socket = connect(Number(f.url.port), "127.0.0.1");
    const header = "GET /health HTTP/1.1\r\nHost: localhost\r\n";
    let ticks = 0;
    let timer: ReturnType<typeof setInterval>;
    function start() {
      socket.write(header + "X-Test: ");
      timer = setInterval(() => { ticks++; socket.write("a"); }, 300);
    }
    socket.once("connect", () => {
      if (!reuse) return start();
      socket.once("data", start);
      socket.write(header + "\r\n");
    });
    socket.on("error", err => { if ((err as NodeJS.ErrnoException).code !== "ECONNRESET") reject(err); });
    socket.on("close", () => {
      clearInterval(timer);
      if (ticks > 1) resolve();
      else reject(new Error("Connection failed before partial header test"));
    });
    cleanup.push(() => { clearInterval(timer); socket.destroy(); });
  })));
}, 18000);

test("dripping upload expires and releases global slot", async () => {
  const f = fixture(c => { c.limits.globalConcurrency = 1; });
  const started = performance.now();
  const result = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(f.url, { method: "POST" }, res => {
      res.resume();
      resolve(res.statusCode);
      req.destroy();
    });
    req.on("error", reject);
    req.write('{"method":"execute"');
    const timer = setInterval(() => req.write("a"), 200);
    cleanup.push(() => { clearInterval(timer); req.destroy(); });
  });
  expect(result).toBe(408);
  expect(performance.now() - started).toBeLessThan(3000);
  expect((await f.post(readCall)).status).toBe(200);
}, 8000);

test("unfinished uploads spend local and global admission tokens and bytes", () => {
  for (const scope of ["client", "global"]) {
    for (const unit of ["Rps", "Bps"]) {
      const limiter = new Limiter({ ...limits, [scope+"Read"+unit]: 1, [scope+"Execute"+unit]: 1 });
      for (let i = 0; i < 2; i++) {
        const slot = limiter.acquire("a")!;
        expect(slot.start(0)).toBe(0);
        expect(slot.receive(1, i ? "execute" : "read")).toBe(0);
        slot.release();
      }
      expect(limiter.acquire(scope === "client" ? "a" : "b")!.start(1, "read")).toBe(1);
    }
  }
  const slot = new Limiter({ ...limits, clientReadBps: 10, clientExecuteBps: 10 }).acquire("a")!;
  expect(slot.start(11)).toBe(1);
});

test("management has independent rate and concurrency limits", async () => {
  const f = fixture(c => { c.limits.globalReadRps = c.limits.globalConcurrency = 1; });
  f.blocked.add("a");
  f.blocked.add("b");
  const pending = f.post(readCall);
  await Bun.sleep(25);
  expect((await f.post(readCall)).status).toBe(429);
  for (const path of ["health", "metrics", "status", "status/a", "openapi.json", "docs"]) {
    const res = await fetch(f.url + path, auth);
    expect(res.status).toBe(200);
    if (path === "status") {
      const status = await res.json() as any;
      expect(status.rpcs).toHaveLength(2);
      expect(status.endpoints).toBeUndefined();
    }
  }
  expect((await pending).status).toBe(200);
  expect((await fetch(f.url + "health")).status).toBe(200);
  const responses = await Promise.all(Array.from({ length: 20 }, () => fetch(f.url + "health")));
  expect(responses.some(r => r.status === 429)).toBe(true);
  expect((await f.post(tx("confirmTx", "a"))).status).toBe(200);
});

test("encoded requests and JSON batches are refused before forwarding", async () => {
  const f = fixture();
  for (const headers of [new Headers({ "content-encoding": "gzip" }),
                         new Headers({ "content-type": 'application/json; charset="UTF-16LE"' })]) {
    expect((await fetch(f.url, { method: "POST", headers, body: "{}" })).status).toBe(415);
  }
  expect((await f.post([tx("confirmTx", "a")])).status).toBe(400);
  expect(f.hits).toHaveLength(0);
});

test("IPv6 /64 shares limits while forwarding full addresses", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; c.limits.clientReadRps = 1; });
  const first = await f.post(readCall, "2001:db8::1");
  expect(first.headers.get("seen")).toContain("2001:db8::1");
  expect((await f.post(readCall, "2001:db8:0:0:abcd::2")).status).toBe(429);
  expect((await f.post(readCall, "2001:db8:0:1::1")).status).toBe(200);
});

test("conflicting extras fail closed, only a single SDK operation can establish affinity", async () => {
  const f = fixture();
  const broadcast = tx("broadcastTx", "h");
  expect((await f.post({ ...broadcast, extra: "noop" })).status).toBe(400);
  expect((await f.post({ ...broadcast, extra: "" })).status).toBe(409);
  expect((await f.post({ method: "execute", extra: "confirmTx", data: { hash: "h" } })).status).toBe(403);
  expect((await f.post(tx("confirmTx", "h"))).status).toBe(200);
  const signed = tx("broadcastTx", "h", nodeKeys[f.hits[0]!]);
  expect((await f.post({ ...signed, extra: "" })).status).toBe(200);
  expect(f.hits).toHaveLength(2);
  expect(f.hits[1]).toBe(f.hits[0]);
});

test("failed broadcast never retries and a fresh proof can use the failover node", async () => {
  const f = fixture(c => { c.forward.strategy = "failover"; c.limits.clientExecuteRps = 8; });
  const confirm = tx("confirmTx", "a");
  const proof = await (await f.post(confirm)).json();
  const first = f.hits[0]!;
  f.failing.add(first);
  expect((await f.post(broadcast(proof))).status).toBe(502);
  expect((await f.post(confirm)).status).toBe(502);
  f.store.setHealth(f.endpoints[0]!.url, 0, false, false);
  expect((await f.post(confirm)).status).toBe(200);
  const other = first === "a" ? "b" : "a";
  expect((await f.post(tx("broadcastTx", "a", nodeKeys[other]))).status).toBe(200);
  expect(f.hits).toEqual([first, first, first, other, other]);
});

test("failover retries require additional request and byte tokens", async () => {
  for (const limit of [{ clientReadRps: 1 }, { globalReadBps: JSON.stringify(readCall).length }]) {
    const f = fixture(c => { c.forward.strategy = "failover"; Object.assign(c.limits, limit); });
    f.failing.add("a");
    f.failing.add("b");
    expect((await f.post(readCall)).status).toBe(429);
    expect(f.hits.length).toBe(1);
  }
});

test("only explicit successful validation of the requested hash teaches a key", async () => {
  const f = fixture(c => { c.limits.clientExecuteRps = 40; });
  const { response } = confirmation("owner", "bb");
  const { data } = response;
  for (const reply of [
    { result: 400, response },
    { result: 200, error: "failed", response },
    { result: 200, response: { ...response, data: { ...data, valid: false } } },
    { result: 200, response: { ...response, data: { ...data, valid: undefined } } },
    { result: 200, response: { ...response, data: { ...data, transaction: undefined } } },
    { result: 200, response: { ...response, data: { ...data, transaction: { hash: "other" } } } },
  ]) {
    await f.post({ ...tx("confirmTx", "owner"), reply: JSON.stringify(reply) });
    expect((await f.post(tx("broadcastTx", "owner", "bb"))).status).toBe(409);
  }
});

test("admission and affinity metrics include HELP text", async () => {
  const metrics = await fixture().metrics();
  for (const name of ["rate_limited", "request_too_large", "reply_too_large", "affinity_misses"]) {
    expect(metrics).toContain(`# HELP omnipoint_${name}_total `);
  }
});

test("oversized confirmation reply is bounded and cannot teach a node key", async () => {
  const f = fixture(c => { c.limits.maxReplyBytes = 10; });
  expect((await f.post(tx("confirmTx", "a"))).status).toBe(502);
  expect((await f.post(tx("broadcastTx", "a"))).status).toBe(409);
  expect(f.hits).toHaveLength(1);
});

test("exhausted read and execute budgets refuse an upload before EOF", async () => {
  const f = fixture(c => { c.limits.clientReadRps = c.limits.clientExecuteRps = 1; });
  await f.post(readCall);
  await f.post(tx("confirmTx", "a"));
  const result = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(f.url, { method: "POST" }, res => {
      res.resume();
      resolve(res.statusCode);
      req.destroy();
    });
    req.on("error", reject);
    req.setTimeout(800, () => req.destroy(new Error("No early rate refusal")));
    req.write("a");
  });
  expect(result).toBe(429);
  expect(f.hits).toHaveLength(2);
});

test("client and global class limits stop uploads without spending the opposite class", () => {
  for (const kind of ["read", "execute"] as const) {
    for (const scope of ["client", "global"]) {
      for (const unit of ["Rps", "Bps"]) {
        const rate = unit === "Rps" ? 1 : 10;
        const limiter = new Limiter({ ...limits, [scope+"Read"+unit]: rate, [scope+"Execute"+unit]: rate });
        let accepted = 0, refused = 0;
        for (let i = 0; i < 50; i++) {
          const slot = limiter.acquire(scope === "client" ? "a" : String(i))!;
          if (!slot.start(10)) {
            if (!slot.receive(10, kind)) {
              if (slot.charge(kind, 10)) refused++;
              else accepted++;
            }
          }
          slot.release();
        }
        expect(accepted).toBe(1);
        // Global exhaustion stops at the prefix, before final classification.
        expect(refused).toBe(0);
        const other = limiter.acquire("a")!;
        const opposite = kind === "read" ? "execute" : "read";
        if (scope === "global") {
          expect(other.start(10)).toBe(0);
          expect(other.receive(10, opposite)).toBe(0);
        }
        expect(other.charge(opposite, 10)).toBe(0);
        other.release();
      }
    }
  }
});

test("refused reads and executes leave the opposite class available locally and globally", async () => {
  for (const method of ["execute", "nodeCall"]) {
    const f = fixture(c => {
      c.trustForwardedFor = ["127.0.0.1"];
      c.limits.clientReadRps = method === "execute" ? 5 : 1;
      c.limits.clientExecuteRps = method === "execute" ? 1 : 5;
      c.limits.globalReadRps = 2 * c.limits.clientReadRps;
      c.limits.globalExecuteRps = 2 * c.limits.clientExecuteRps;
    });
    for (const ip of ["192.0.2.1", "192.0.3.2"]) {
      expect((await f.post(method === "execute" ? tx("confirmTx", "a") : readCall, ip)).status).toBe(200);
    }
    for (const ip of ["192.0.2.1", "192.0.3.2"]) {
      for (let i = 0; i < 4; i++) expect((await f.post(method === "execute" ? tx("confirmTx", "a") : readCall, ip)).status).toBe(429);
    }
    const other = method === "execute" ? "nodeCall" : "execute";
    for (const ip of ["192.0.2.1", "192.0.4.3"]) {
      expect((await f.post(other === "execute" ? tx("confirmTx", "a") : readCall, ip)).status).toBe(200);
    }
    expect((await fetch(f.url + "health")).status).toBe(200);
  }
});

test("ingress identifies only a top-level method in the bounded prefix", () => {
  const hint = (body: string) => ingressMethod(new TextEncoder().encode(body));
  expect(hint(JSON.stringify({ params: [{ method: "execute" }] }))).toBe("read");
  expect(hint(JSON.stringify({ params: ["}", '"'], method: "execute" }))).toBe("execute");
  expect(hint(" ".repeat(4096) + '{"method":"execute"}')).toBe("read");
});

test("fully refused reads leave global execute ingress available", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.globalReadRps = 5;
    c.limits.globalExecuteRps = 1;
  });
  const read = (i: number) => f.post(readCall, "192.0." + i + ".1");
  for (let i = 1; i <= 5; i++) expect((await read(i)).status).toBe(200);
  const refused = await Promise.all(Array.from({ length: 32 }, (_, i) => read(i + 6)));
  expect(refused.every(r => r.status === 429)).toBe(true);
  expect((await f.post(tx("confirmTx", "honest"), "192.0.2.99")).status).toBe(200);
  expect(f.hits).toHaveLength(6);
});

test("sixteen slow clients leave room for reads and submissions", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.globalConcurrency = 43; // 32 reads, 11 executes
  });
  const pending = Array.from({ length: 32 }, (_, i) => {
    const req = request(new URL("rpc/", f.url), { method: "POST", headers: {
      "Content-Length": "64", "X-Forwarded-For": "192.0." + (2 + Math.floor(i / 2)) + ".1",
    } });
    req.on("error", quiet);
    cleanup.push(() => req.destroy());
    req.write("{");
    return req;
  });
  await Bun.sleep(75);
  expect((await f.post(readCall, "192.0.2.99")).status).toBe(200);
  expect((await f.post(tx("confirmTx", "third"), "192.0.2.1")).status).toBe(200);
  expect((await f.post(tx("confirmTx", "honest"), "192.0.2.99")).status).toBe(200);
  expect(pending.every(req => !req.destroyed)).toBe(true);
  expect(f.hits).toHaveLength(3);
});

test("exhausted client class stops repeated requests and bytes at selection", () => {
  for (const overrides of [{ clientReadRps: 1 }, { clientReadBps: 10 }]) {
    const limiter = new Limiter({ ...limits, clientExecuteRps: 100, ...overrides });
    for (let i = 0; i < 20; i++) {
      const slot = limiter.acquire("nat")!;
      expect(slot.start(10)).toBe(0);
      expect(slot.receive(10)).toBe(i ? 1 : 0);
      if (!i) expect(slot.charge("read", 10)).toBe(0);
      slot.release();
    }
  }
});

test("early rejections are bounded independently of both RPC classes", async () => {
  const f = fixture(c => {
    c.limits.globalReadRps = c.limits.globalExecuteRps = 1;
    c.limits.maxBodyBytes = 128;
  });
  const invalid = () => fetch(f.url, { method: "POST", headers: { "content-encoding": "gzip" } });
  expect((await invalid()).status).toBe(415);
  expect((await f.post("x".repeat(129))).status).toBe(413);
  expect((await invalid()).status).toBe(429);
  expect((await f.post(readCall)).status).toBe(200);
  expect((await f.post(tx("confirmTx", "a"))).status).toBe(200);
  expect((await fetch(f.url + "health")).status).toBe(200);
});

test("rejected chunks incur debt and report the full refill delay", async () => {
  const f = fixture(c => { c.limits.clientReadBps = c.limits.clientExecuteBps = 1; });
  const wait = await new Promise<string | undefined>((resolve, reject) => {
    const req = request(f.url, { method: "POST" }, res => {
      res.resume();
      resolve(res.headers["retry-after"]);
      req.destroy();
    });
    req.on("error", reject);
    req.setTimeout(1500, () => req.destroy(new Error("No early response")));
    req.write("123456789");
  });
  expect(wait).toBe("4");
  const next = await fetch(f.url);
  expect(next.status).toBe(429);
  expect(Number(next.headers.get("retry-after"))).toBeGreaterThan(1);
  expect(f.hits).toHaveLength(0);
});

test("global byte overrun delays subsequent uploads even from a new client", () => {
  const limiter = new Limiter({ ...limits, globalReadBps: 1, globalExecuteBps: 1 });
  const first = limiter.acquire("a")!;
  expect(first.start(0, "read")).toBe(0);
  expect(first.receive(9)).toBe(32); // Network refill is one quarter of global.
  first.reject();
  first.release();
  expect(limiter.acquire("b")!.start(0, "read")).toBe(8);
});

test("only a single absolute path can be assigned to a fixed upstream", async () => {
  const base = "https://validator.example:8443/api/";
  for (const path of ["https://example.org", "http:example.org", "//example.org", "/@example.org",
    "/https://example.org", "/:9000", "/\\example.org", "/%2fexample.org", "/%40example.org"]) {
    expect(() => upstreamURL(base, path)).toThrow();
  }
  const f = fixture();
  for (const path of ["/rpc@other", "/rpc:9000", "/rpc.example", "/rpc//other",
    "/rpc/https://other", "/rpc/http:other", "/rpc/%5cother", "/rpc/%2Fother", "/rpc/%40other"]) {
    expect(stripRpcPrefix(path)).toBeUndefined();
    expect((await fetch(f.url.origin + path)).status).toBe(403);
  }
  expect(f.hits).toHaveLength(0);
  // Bun's fetch client collapses leading slashes. Preserve the request target on the wire.
  const status = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(f.url.port), "127.0.0.1", () => {
      socket.write("GET //other HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    });
    socket.once("data", data => { resolve(data.toString().split(" ")[1]!); socket.destroy(); });
    socket.on("error", reject);
  });
  expect(status).toBe("403");
  expect(f.hits).toHaveLength(0);
  expect(() => upstreamURL(base, "/ok?url=https://other")).toThrow();
  expect(upstreamURL(base, "/").href).toBe(base);
  expect(stripRpcPrefix("/rpc")).toBe("/");
});

test("disconnect stops failover without upstream errors or retry charges", async () => {
  const f = fixture(c => { c.forward.strategy = "failover"; c.limits.clientReadRps = 2; });
  f.blocked.add("a");
  f.blocked.add("b");
  const controller = new AbortController();
  const pending = fetch(f.url, { method: "POST", body: JSON.stringify(readCall), signal: controller.signal }).catch(() => {});
  for (let i = 0; !f.hits.length && i < 100; i++) await Bun.sleep(5);
  controller.abort();
  await pending;
  await Bun.sleep(50);
  expect(f.hits).toHaveLength(1);
  expect(f.forwardMetrics.errors.size).toBe(0);
  f.blocked.clear();
  expect((await f.post(readCall)).status).toBe(200);
});

test("unfinished uploads are capped per client and network and release on completion", () => {
  const limiter = new Limiter(limits);
  for (const ip of [(i: number) => "192.0.2." + i, (i: number) => "2001:db8:1:" + i + "::1"]) {
    const slots = Array.from({ length: 64 }, (_, i) => limiter.acquire(ip(Math.floor(i / 8)))!);
    expect(slots.every(Boolean)).toBe(true);
    expect(limiter.acquire(ip(8))).toBeUndefined();
    const buffered = limiter.acquire(ip(8), true)!;
    expect(buffered.start(0, "read")).toBe(0);
    expect(buffered.canWait).toBe(false);
    buffered.release();
    slots.forEach(slot => slot.release());
    expect(limiter.active).toBe(0);
  }
});

test("five clients exhausting execute ingress leave twenty confirmations available", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
  for (let round = 0; round < 24; round++) {
    await Promise.all(Array.from({ length: 5 }, (_, i) =>
      f.post(tx("confirmTx", "busy"), "192.0.2." + i)));
  }
  const replies = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    f.post(tx("confirmTx", "honest"), "198.51.100." + i)));
  expect(replies.every(r => r.status === 200)).toBe(true);
});

for (const prefix of ["", '{"method":"execute","params":[']) {
  const addresses = prefix ? 16 : 64;
  test(`${addresses} addresses with two stalled uploads each leave room for new clients`, async () => {
    const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
    const statuses: number[] = [];
    const started = performance.now();
    const requests = Array.from({ length: addresses * 2 }, (_, i) => new Promise<void>((resolve, reject) => {
      const req = request(new URL("rpc/", f.url), { method: "POST", headers: {
        "Content-Length": "64", "X-Forwarded-For": `192.0.${Math.floor(i / 2)}.1`,
      } }, res => {
        statuses.push(res.statusCode!);
        res.resume();
        resolve();
        req.destroy();
      });
      req.on("error", reject);
      cleanup.push(() => req.destroy());
      if (prefix) req.write(prefix);
      else req.flushHeaders();
    }));
    await Bun.sleep(250);
    // Second holders cannot consume the final quarter of upload slots.
    const early = statuses.length;
    expect(early).toBeLessThanOrEqual(prefix ? 8 : 0);
    expect(statuses.every(s => s === 429)).toBe(true);
    expect((await f.post(tx("confirmTx", "honest"), "198.51.100.1")).status).toBe(200);
    expect((await f.post(readCall, "198.51.100.2")).status).toBe(200);
    expect(f.hits).toHaveLength(2);
    await Promise.all(requests);
    expect(statuses.filter(s => s === 408)).toHaveLength(addresses * 2 - early);
    expect(performance.now() - started).toBeLessThan(prefix ? 3000 : 1800);
  });
}

test("duplicate routing keys spend only the hint's refusal budget under read saturation", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.globalReadRps = 1;
    c.limits.globalExecuteRps = 4;
  });
  expect((await f.post(readCall)).status).toBe(200);
  const send = (body: string) => fetch(f.url + "rpc/", { method: "POST", body });
  for (const suffix of ['"method":"nodeCall"', '"method":"execute"',
    '"m\\u0065thod":"nodeCall"', '"extra":"","extr\\u0061":""']) {
    expect((await send('{"method":"execute",' + suffix + '}')).status).toBe(400);
  }
  expect((await send('{"method":"execute","extra":"","extra":""}')).status).toBe(429);
  expect((await f.post(tx("confirmTx", "ok"))).status).toBe(200);
  expect(f.hits).toHaveLength(2);
});

test("fragmented invalid execute does not consume either forward class", async () => {
  const f = fixture(c => { c.limits.globalReadRps = c.limits.globalExecuteRps = 1; });
  const result = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(f.url, { method: "POST" }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", reject);
    req.write('{"method":"exe');
    setTimeout(() => req.end('cute","params":[]}'), 75);
  });
  expect(result).toBe(400);
  expect((await f.post(readCall)).status).toBe(200);
  expect((await f.post(tx("confirmTx", "ok"))).status).toBe(200);
  expect(f.hits).toHaveLength(2);
});

test("a full IPv4 network waiting pool still admits buffered reads and confirmations", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
  const statuses: number[] = [];
  for (let i = 1; i <= 65; i++) {
    const req = request(f.url, { method: "POST", headers: {
      "Content-Length": "64", "X-Forwarded-For": "192.0.2." + i,
    } }, res => { statuses.push(res.statusCode!); res.resume(); });
    req.on("error", quiet);
    cleanup.push(() => req.destroy());
    req.write('{"method":"execute"');
  }
  await Bun.sleep(250);
  expect(statuses).toEqual(Array(61).fill(429));
  expect((await f.post(readCall, "192.0.2.99")).status).toBe(200);
  expect((await f.post(tx("confirmTx", "buffered"), "192.0.2.99")).status).toBe(200);
});

test("only canonical confirmations pin the first key until a successful handshake rotates it", async () => {
  const f = fixture(quiet, ["a"]);
  const body = JSON.stringify(tx("confirmTx", "pin"));
  await fetch(f.url + "rpc/other", { method: "POST", body });
  const url = f.endpoints[0]!.url;
  const affinity = f.store.affinity;
  expect(affinity.get("aa")).toBeUndefined();
  await f.post(tx("confirmTx", "pin"));
  await f.post({ ...tx("confirmTx", "pin"), reply: JSON.stringify(confirmation("pin", "bb")) });
  expect(affinity.get("bb")).toBeUndefined();
  expect(affinity.remember("0xAA", "other")).toBe(false);
  expect(affinity.get("AA")).toBeUndefined();
  affinity.forgetUrl("other");
  expect(affinity.get("AA")).toBe(url);
  f.store.recordHandshake(url, { kind: "handshake", timestamp: Date.now(), success: true,
    peerIdentity: "0xBB", blockNumber: 1, latencyMs: 1, failure: "ok" });
  expect(affinity.get("aa")).toBeUndefined();
  expect(affinity.get("bb")).toBe(url);
});

test("three concurrent uploads from one address can finish after 300 ms", async () => {
  const f = fixture();
  const statuses = await Promise.all(Array.from({ length: 3 }, () => new Promise<number>((resolve, reject) => {
    const req = request(f.url, { method: "POST" }, res => { res.resume(); resolve(res.statusCode!); });
    req.on("error", reject);
    req.write("{");
    setTimeout(() => req.end(JSON.stringify(readCall).slice(1)), 300);
  })));
  expect(statuses).toEqual([200, 200, 200]);
});

test("concurrent uploads recheck client execute tokens before global settlement", () => {
  const limiter = new Limiter({ ...limits, clientExecuteRps: 1, globalExecuteRps: 2 });
  const slots = ["one", "one", "two"].map(ip => limiter.acquire(ip)!);
  for (const slot of slots) {
    expect(slot.start(1)).toBe(0);
    expect(slot.receive(1, "execute")).toBe(0);
  }
  expect(slots.map(slot => slot.charge("execute", 1))).toEqual([0, 1, 0]);
  slots.forEach(slot => slot.release());
});

test("SDK can submit ten transactions and displays the RPC refusal message", async () => {
  const f = fixture(quiet, ["a", "b", "c", "d"]);
  const client = await sdk(f.url);
  for (let i = 0; i < 10; i++) {
    const proof = await client.call("execute", "", transaction("sdk" + i), "confirmTx");
    expect((await client.call("execute", "", proof, "broadcastTx")).result).toBe(200);
  }
  expect(f.hits.length).toBe(20);
  const limited = fixture(c => { c.limits.clientExecuteRps = 1; });
  const slow = await sdk(limited.url);
  await slow.call("execute", "", transaction("first"), "confirmTx");
  const { DemosTransactions } = await import("@kynesyslabs/demosdk/websdk");
  await expect(DemosTransactions.confirm(transaction("second"), slow)).rejects.toThrow("RPC rate limit reached");
  const denied = await limited.post(tx("confirmTx", "third"));
  expect(denied.status).toBe(429);
  expect(denied.headers.get("Retry-After")).toBe("1");
  expect(await denied.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32005 } });
});

test("eight waiting uploads leave neighbouring nonce reads and confirms available", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
  const client = await sdk(f.url);
  for (const [ip, neighbour] of [["127.0.0.2", "127.0.0.1"], ["2001:db8:1:1::1", "2001:db8:1:2::1"]] as const) {
    for (let i = 0; i < 8; i++) {
      const req = request(f.url, { method: "POST", headers: { "Content-Length": "64", "X-Forwarded-For": ip } });
      req.on("error", quiet);
      cleanup.push(() => req.destroy());
      req.write('{"method":"execute"');
    }
    await Bun.sleep(60);
    expect((await f.post(readCall, ip)).status).toBe(200);
    if (neighbour === "127.0.0.1") expect(await client.getAddressNonce("aa")).toBe(7);
    const nonce = await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, neighbour);
    expect(await nonce.json()).toMatchObject({ response: { response: 7 } });
    expect((await f.post(tx("confirmTx", "ok"), neighbour)).status).toBe(200);
  }
});

test("removed validator URL releases its key for confirmations and probes", async () => {
  const f = fixture(quiet, ["a"]);
  const current = f.endpoints[0]!;
  const old = { ...current, url: "http://old.invalid" };
  f.store.updateEndpoints([old]);
  f.store.affinity.remember("aa", old.url);
  f.store.updateEndpoints([current]);
  f.store.setHealth(current.url, 1, true, false);
  const reply = await (await f.post(tx("confirmTx", "move"))).json();
  expect((await f.post(broadcast(reply))).status).toBe(200);
  f.store.updateEndpoints([]);
  expect(f.store.affinity.get("aa")).toBeUndefined();
  f.store.updateEndpoints([current]);
  f.store.setHealth(current.url, 1, true, false);
  f.store.recordHandshake(current.url, { kind: "handshake", timestamp: Date.now(), success: true,
    peerIdentity: "0xaa", blockNumber: 1, latencyMs: 1, failure: "ok" });
  expect((await f.post(broadcast(reply))).status).toBe(200);
});

test("four clients waiting for slow executes leave other networks room", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  f.blocked.add("a");
  const send = (ip: string) => f.post(tx("confirmTx", "slow"), ip);
  const busy = Array.from({ length: 32 }, (_, i) => send("192.0." + (i % 4) + ".1"));
  await Bun.sleep(80);
  const others = Array.from({ length: 10 }, (_, i) => send("198.51.100." + i));
  expect((await Promise.all(busy)).filter(r => r.status === 200)).toHaveLength(32);
  expect((await Promise.all(others)).every(r => r.status === 200)).toBe(true);
});

test("execute network cap releases independently of client and global slots", () => {
  const limiter = new Limiter(limits);
  const slots = Array.from({ length: 43 }, (_, i) => limiter.acquire("192.0.2." + i)!);
  for (const slot of slots.slice(0, 42)) expect(slot.charge("execute", 1)).toBe(0);
  expect(slots[42]!.charge("execute", 1)).toBe(1);
  slots[0]!.release();
  expect(slots[42]!.charge("execute", 1)).toBe(0);
  slots.forEach(s => s.release());
});

test("paused replies stay charged per client and globally until disconnect", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.clientReplyBytes = 8 * 1024 ** 2;
    c.limits.globalReplyBytes = 26 * 1024 ** 2;
    c.limits.globalConcurrency = 1;
  });
  const first = await pause(f, "192.0.2.1");
  expect((await f.post({ ...readCall, large: true })).status).toBe(429);
  expect(await pause(f, "192.0.3.2")).toBeDefined();
  expect((await f.post({ ...readCall, large: true }, "192.0.4.3")).status).toBe(429);
  first!.destroy();
  // Cancellation frees space immediately, but the upstream bytes still cost tokens.
  expect((await f.post({ ...readCall, large: true })).status).toBe(429);
  await Bun.sleep(1100);
  expect((await (await f.post({ ...readCall, large: true })).arrayBuffer()).byteLength).toBe(8 * 1024 ** 2);
});

function recoverWithPing(store: EndpointStore, url: string) {
  store.recordPing(url, { kind: "ping", timestamp: Date.now(), reachable: true, blockNumber: 1,
    latencyMs: 1, failure: "ok" });
  new Scorer(loadConfig([])).recalculate(store);
}

test("a successful health rotation enables broadcasts with the new key only", async () => {
  const f = fixture(quiet, ["b"]);
  const url = f.endpoints[0]!.url;
  f.store.affinity.remember("aa", url);
  expect((await f.post(tx("confirmTx", "rotate"))).status).toBe(502);
  const proof = confirmation("rotate", "bb");
  expect((await f.post(broadcast(proof))).status).toBe(409);
  f.store.recordHandshake(url, { kind: "handshake", timestamp: Date.now(), success: true,
    peerIdentity: "0xbb", blockNumber: 1, latencyMs: 1, failure: "ok" });
  recoverWithPing(f.store, url);
  expect((await f.post(broadcast(proof))).status).toBe(200);
  expect((await f.post(tx("broadcastTx", "old", "aa"))).status).toBe(409);
});

async function pause(f: ReturnType<typeof fixture>, ip: string) {
  const socket = connect(Number(f.url.port), f.url.hostname);
  cleanup.push(() => socket.destroy());
  const body = JSON.stringify({ ...readCall, large: true });
  const first = await new Promise<string>((resolve, reject) => {
    socket.once("data", chunk => { socket.pause(); resolve(chunk.toString()); });
    socket.on("error", reject);
    socket.write(`POST /rpc/ HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: ${ip}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
  });
  if (!first.startsWith("HTTP/1.1 200")) {
    expect(first).toStartWith("HTTP/1.1 429");
    socket.destroy();
    return;
  }
  return socket;
}

test("chunked replies hold a full reservation until drain or cancellation", async () => {
  const replies = new Replies({ ...limits, maxReplyBytes: 4, clientReplyBytes: 4, globalReplyBytes: 8 });
  const held = replies.reserve("read", "a", "net")!;
  const response = await held.buffer(new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2));
      controller.close();
    },
  })), new AbortController().signal);
  expect(replies.reserve("read", "b", "other")).toBeUndefined();
  await response.body!.cancel();
  expect(replies.reserve("read", "b", "other")).toBeDefined();
});

test("eight paused /64s share large reply space and leave room for their neighbour", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  const paused = await Promise.all(Array.from({ length: 8 }, (_, i) => pause(f, `2001:db8:1:${i}::1`)));
  expect(paused.filter(Boolean)).toHaveLength(1);
  const forwarded = f.hits.length;
  expect(forwarded).toBeLessThanOrEqual(8); // First unknown replies can race to grow.
  const ip = "2001:db8:1:9::2";
  expect((await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, ip)).status).toBe(200);
  const proof = await f.post(tx("confirmTx", "ok"), ip);
  expect(proof.status).toBe(200);
  expect((await f.post(broadcast(await proof.json()), ip)).status).toBe(200);
  expect(f.hits).toHaveLength(forwarded + 3);
  await Bun.sleep(2200);
  expect((await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, "2001:db8:1:9::2")).status).toBe(200);
});

test("seven busy IPv4 clients give a neighbour a turn for confirm and broadcast", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  f.blocked.add("a");
  const busy = Array.from({ length: 21 }, (_, i) =>
    f.post(tx("confirmTx", "busy"), "192.0.2." + (i % 7 + 1)));
  await Bun.sleep(80);
  expect(f.hits).toHaveLength(21);
  const proof = await f.post(tx("confirmTx", "next"), "192.0.2.100");
  expect(proof.status).toBe(200);
  expect((await f.post(broadcast(await proof.json()), "192.0.2.100")).status).toBe(200);
  expect((await Promise.all(busy)).every(r => r.status === 200)).toBe(true);
});

test("32 /64s at 20 executes/s in one /56 leave other networks their submissions", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  let successes = 0, admitted = 0;
  const requests: Promise<void>[] = [];
  const start = performance.now();
  for (let round = 0; round < 20; round++) {
    await Bun.sleep(Math.max(0, start + round * 50 - performance.now()));
    const busy = Array.from({ length: 32 }, (_, i) =>
      f.post(tx("confirmTx", "busy"), `2001:db8:1:${i.toString(16)}::1`));
    const ip = `2001:db8:${round + 2}::1`;
    const proof = await f.post(tx("confirmTx", "honest"), ip);
    if (proof.ok && (await f.post(broadcast(await proof.json()), ip)).ok) successes++;
    requests.push(Promise.all(busy).then(rs => { admitted += rs.filter(r => r.ok).length; }));
  }
  await Promise.all(requests);
  expect(admitted).toBeGreaterThanOrEqual(50);
  expect(admitted).toBeLessThanOrEqual(50 + Math.ceil((performance.now() - start) / 20));
  expect(successes).toBeGreaterThanOrEqual(19);
}, 10000);

test("refused SDK reads get HTTP 429 and only the JSON-RPC error", async () => {
  const f = fixture(c => { c.limits.clientReadRps = 1; });
  await f.post(readCall);
  const result = await fetch(f.url + "rpc/", {
    method: "POST", headers: { identity: "user", signature: "sig" }, body: '{"method":"nodeCall"}',
  });
  expect(result.status).toBe(429);
  expect(result.headers.get("Retry-After")).toBe("1");
  const body = await result.json();
  expect(body).toMatchObject({ error: { code: -32005 } });
  expect(body).not.toHaveProperty("result");
});

test("network read tokens survive client release and do not spend other networks' tokens", async () => {
  for (const [first, second, other] of [
    ["192.0.2.1", "192.0.2.2", "192.0.3.1"],
    ["2001:db8:1:0::1", "2001:db8:1:ff::1", "2001:db8:2:100::1"],
  ] as const) {
    const f = fixture(c => {
      c.trustForwardedFor = ["127.0.0.1"];
      c.limits.globalReadRps = 4;
    });
    expect((await f.post(readCall, first)).status).toBe(200);
    expect((await f.post(readCall, second)).status).toBe(429);
    expect((await f.post(readCall, other)).status).toBe(200);
    expect(f.hits).toHaveLength(2);
  }
});

test("full large-read allowance leaves small reads and execute replies available", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.globalReplyBytes = 12 * 1024 ** 2;
  }, ["a"]);
  expect(await pause(f, "192.0.2.1")).toBeDefined();
  const ip = "198.51.100.1";
  expect((await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, ip)).status).toBe(200);
  const proof = await f.post(tx("confirmTx", "reserved"), ip);
  expect(proof.status).toBe(200);
  expect((await f.post(broadcast(await proof.json()), ip)).status).toBe(200);
  expect(f.hits).toHaveLength(4);
});

test("a drain with regular write progress can take longer than ten seconds", async () => {
  let releases = 0;
  let writes = 0;
  const source = replySource(new ArrayBuffer(11 * 65536), new AbortController().signal, () => releases++);
  await source.pull({
    async write() {
      await Bun.sleep(1000);
      writes++;
      return 65536;
    },
    flush: () => 0,
    close: () => { throw new Error("premature timeout"); },
  });
  expect(writes).toBe(11);
  expect(releases).toBe(1);
}, 15000);

test("denied execute failover preserves the upstream failure instead of reporting local refusal", async () => {
  const f = fixture(c => {
    c.forward.strategy = "failover";
    c.limits.clientExecuteRps = 1;
  });
  f.failing.add("a");
  f.failing.add("b");
  expect((await f.post(tx("confirmTx", "failed"))).status).toBe(502);
  expect(f.hits).toHaveLength(1);
});

test("a full execute reply reserve queues new executes before forwarding", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.maxReplyBytes = 1024 ** 2;
    c.limits.globalReplyBytes = 4 * 1024 ** 2;
  }, ["a"]);
  f.blocked.add("a");
  const pending = f.post(tx("confirmTx", "first"), "192.0.2.1");
  await Bun.sleep(80);
  expect(f.hits).toHaveLength(1);
  const second = f.post(tx("confirmTx", "second"), "198.51.100.1");
  await Bun.sleep(60);
  expect(f.hits).toHaveLength(1);
  expect((await pending).status).toBe(200);
  expect((await second).status).toBe(200);
  expect(f.hits).toHaveLength(2);
});

test("150 ms reads support eight from one client and forty independent networks", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
  f.latency.read = 150;
  const responses = await Promise.all(Array.from({ length: 48 }, (_, i) =>
    f.post(readCall, i < 8 ? "192.0.2.1" : `198.51.${i}.1`)));
  expect(responses.every(r => r.ok)).toBe(true);
  expect(f.hits).toHaveLength(48);
});

test("two SDK wallets sharing an address can connect and read the correct nonce", async () => {
  const f = fixture();
  f.latency.read = 150;
  const { Demos } = await import("@kynesyslabs/demosdk/websdk");
  const wallets = [new Demos(), new Demos()];
  await Promise.all(wallets.map(d => d.connect(f.url + "rpc/")));
  expect(await Promise.all(wallets.map(d => d.getAddressNonce("aa")))).toEqual([7, 7]);
  // Body-bound SDK calls read both from the node they then sign for.
  const pair = await Promise.all(["publickey", "genesisBlock"].map(path => fetch(f.url + path)));
  expect(pair.every(r => r.status === 200)).toBe(true);
});

test("a paused IPv4 response leaves room for a neighbour's nonce", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
  expect(await pause(f, "192.0.2.1")).toBeDefined();
  const r = await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, "192.0.2.2");
  expect(await r.json()).toMatchObject({ response: { response: 7 } });
});

test("global read growth stops before consuming small-read headroom", async () => {
  const replies = new Replies({ ...limits, globalReplyBytes: 128 * 1024 ** 2 });
  const responses: Response[] = [];
  const signal = new AbortController().signal;
  for (let i = 0; i < 10; i++) {
    const held = replies.reserve("read", String(i), String(i))!;
    responses.push(await held.buffer(new Response(new Uint8Array(8 * 1024 ** 2)), signal));
  }
  const extra = replies.reserve("read", "a", "a")!;
  await expect(extra.buffer(new Response(new Uint8Array(8 * 1024 ** 2)), signal)).rejects.toThrow("budget");
  extra.release();
  const small = replies.reserve("read", "b", "b", { wallet: true })!;
  expect(small).toBeDefined();
  small.release();
  for (const r of responses) await r.body!.cancel();
});

test("a /48 cannot multiply execute slots by cycling /56s", () => {
  const limiter = new Limiter(limits);
  const slots = Array.from({ length: 44 }, (_, i) =>
    limiter.acquire(`2001:db8:1:${(i * 256).toString(16)}::1`)!);
  expect(slots.filter(s => !s.charge("execute", 1))).toHaveLength(42);
  const other = limiter.acquire("2001:db8:2::1")!;
  expect(other.charge("execute", 1)).toBe(0);
  for (const s of [...slots, other]) s.release();
});

test("global release rotates networks and cancellation removes a queued client", async () => {
  const limiter = new Limiter({ ...limits, globalConcurrency: 1 });
  const a = limiter.acquire("192.0.2.1")!;
  expect(a.charge("read", 1)).toBe(0);
  const order: string[] = [];
  const abort = new AbortController();
  const pending = ["192.0.2.2", "192.0.2.3", "198.51.100.1", "203.0.113.1"].map(async (ip, i) => {
    const slot = limiter.acquire(ip)!;
    const signal = i === 3 ? abort.signal : new AbortController().signal;
    if (!await slot.admit("read", 1, signal)) order.push(ip);
    slot.release();
  });
  abort.abort();
  a.release();
  await Promise.all(pending);
  expect(order).toEqual(["192.0.2.2", "198.51.100.1", "192.0.2.3"]);
  expect(limiter.active).toBe(0);
});

test("conflicting listed claims disable a route until removal and are counted", async () => {
  const f = fixture();
  const [a, b] = f.endpoints;
  f.store.affinity.remember("aa", b!.url);
  f.store.affinity.remember("0xAA", a!.url);
  const denied = await f.post(tx("broadcastTx", "collision", "aa"));
  expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
  expect(f.hits).toHaveLength(0);
  expect(await f.metrics()).toContain("omnipoint_affinity_conflicts_total 1");
  f.store.updateEndpoints([a!]);
  expect((await f.post(tx("broadcastTx", "collision", "aa"))).status).toBe(200);
  expect(f.hits).toEqual(["a"]);
});

test("expected identities reject an incorrect first claim and unlisted URLs", () => {
  const affinity = new Affinity(limits, undefined, { a: "0xaa", b: "bb" });
  expect(affinity.remember("aa", "b", true)).toBe(false);
  expect(affinity.remember("aa", "c")).toBe(false);
  expect(affinity.get("aa")).toBeUndefined();
  expect(affinity.remember("AA", "a")).toBe(true);
  expect(affinity.get("aa")).toBe("a");
  expect(affinity.remember("bb", "a", true)).toBe(false);
  expect(affinity.get("aa")).toBeUndefined();
});

test("conflict at cache capacity cannot evict the owner and silently take its route", () => {
  const affinity = new Affinity({ ...limits, maxAffinities: 1 });
  expect(affinity.remember("aa", "a")).toBe(true);
  expect(affinity.remember("aa", "b")).toBe(false);
  expect(affinity.remember("aa", "a", true)).toBe(false);
  expect(affinity.get("aa")).toBeUndefined();
  affinity.forgetUrl("a");
  expect(affinity.remember("aa", "b", true)).toBe(true);
});

test("global rate refill gives each waiting network a turn", async () => {
  const limiter = new Limiter({ ...limits, globalReadRps: 40 });
  for (let i = 0; i < 40; i++) {
    const s = limiter.acquire(`192.0.${i}.1`)!;
    expect(s.charge("read", 1)).toBe(0);
    s.release();
  }
  const order: number[] = [];
  await Promise.all([41, 41, 42, 43].map(async (net, i) => {
    const s = limiter.acquire(`192.0.${net}.${i}`, true)!;
    expect(s.start(1)).toBe(0);
    expect(s.receive(1)).toBe(0);
    expect(await s.admit("read", 1, new AbortController().signal)).toBe(0);
    order.push(net);
    s.release();
  }));
  expect(order).toEqual([41, 42, 43, 41]);
});

test("pipelined requests leave queue space for a new client in the same network", async () => {
  const limiter = new Limiter({ ...limits, globalConcurrency: 1 });
  const blocker = limiter.acquire("192.0.2.1")!;
  expect(blocker.charge("read", 1)).toBe(0);
  const controller = new AbortController();
  const waiting = Array.from({ length: 64 * 8 }, async (_, i) => {
    const s = limiter.acquire("192.0.2." + (2 + Math.floor(i / 8)), true)!;
    const result = await s.admit("read", 1, controller.signal);
    s.release();
    return result;
  });
  const neighbour = limiter.acquire("192.0.2.99", true)!;
  const admitted = neighbour.admit("read", 1, new AbortController().signal);
  controller.abort();
  blocker.release();
  expect(await admitted).toBe(0);
  neighbour.release();
  expect((await Promise.all(waiting)).every(Boolean)).toBe(true);
  expect(limiter.active).toBe(0);
});

test("SDK block, transaction and balance requests retain the read class", async () => {
  const f = fixture(c => { c.readPool = ["a"]; c.executePool = ["b"]; });
  const { Demos } = await import("@kynesyslabs/demosdk/websdk");
  const wallet = new Demos();
  await wallet.connect(f.url + "rpc/");
  const [block, transactions, info] = await Promise.all([
    wallet.getBlockByNumber(7), wallet.getTransactions(0, 1), wallet.getAddressInfo("aa"),
  ]);
  expect(block).toMatchObject({ data: { valid: true } });
  expect(transactions).toMatchObject({ data: { valid: true } });
  expect(info?.balance).toBe(123n);
  expect(f.hits).toEqual(["a", "a", "a"]);
});

test("concurrent incomplete releases cannot stack shared ingress debt", async () => {
  const limiter = new Limiter(limits);
  const partial = Array.from({ length: 256 }, (_, i) => {
    const s = limiter.acquire(`192.0.${i}.1`, true)!;
    expect(s.start(0)).toBe(0);
    expect(s.receive(128 * 1024, "execute")).toBe(0);
    return s;
  });
  for (const s of partial) s.release();
  const next = limiter.acquire("198.51.100.1", true)!;
  expect(next.start(100)).toBe(0);
  expect(next.receive(100, "execute")).toBe(0);
  expect(await next.admit("execute", 100, new AbortController().signal)).toBe(0);
  next.release();
});

test("maximum string bodies stay linear and leave health and SDK nonces responsive", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  const wallet = await sdk(f.url);
  const bytes = (method: string) => {
    const prefix = JSON.stringify({ ...(method === "execute" ? tx("confirmTx", "cpu") : readCall), value: "" });
    return new TextEncoder().encode(prefix.slice(0, -2) + "x".repeat(limits.maxBodyBytes - prefix.length) + '"}');
  };
  const read = bytes("nodeCall"), execute = bytes("execute");
  const times = Array.from({ length: 5 }, () => {
    const start = performance.now();
    expect(classify(execute.buffer as ArrayBuffer).kind).toBe("execute");
    return performance.now() - start;
  });
  expect(times.sort((a, b) => a - b)[2]!).toBeLessThan(20);
  let tick = performance.now(), worst = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    worst = Math.max(worst, now - tick - 5);
    tick = now;
  }, 5);
  cleanup.push(() => clearInterval(timer));
  const jobs = Array.from({ length: 4 }, async (_, i) => {
    const headers = { "X-Forwarded-For": "192.0.2." + i };
    for (const body of [read, execute]) {
      const r = await fetch(f.url, { method: "POST", headers, body });
      expect(r.status).toBe(body === read ? 413 : 200);
      await r.arrayBuffer();
    }
  });
  for (let i = 0; i < 5; i++) {
    await Bun.sleep(5);
    const start = performance.now();
    expect(await wallet.getAddressNonce("aa")).toBe(7);
    expect((await fetch(f.url + "health")).status).toBe(200);
    expect(performance.now() - start).toBeLessThan(250);
  }
  await Promise.all(jobs);
  expect(worst).toBeLessThan(150);
});

async function concurrentWallets(read: number, execute: number) {
  const f = fixture(quiet, ["a"]);
  f.latency.read = read;
  f.latency.execute = execute;
  const wallets = await Promise.all(Array.from({ length: 50 }, () => sdk(f.url)));
  const start = performance.now();
  await Promise.all(wallets.map(async (client, i) => {
    expect(await client.getAddressNonce("aa")).toBe(7);
    expect(performance.now() - start).toBeLessThan(1000);
    const proof = await client.call("execute", "", transaction("nat" + i), "confirmTx");
    expect(proof.result).toBe(200);
    expect((await client.call("execute", "", proof, "broadcastTx")).result).toBe(200);
  }));
  expect(performance.now() - start).toBeLessThan(2000);
  expect(f.hits).toHaveLength(150);
}

test("one NAT queues 50 concurrent SDK wallets through nonce, confirm and broadcast",
  () => concurrentWallets(20, 50), 10000);
test("fast confirms leave combined ingress for all 50 broadcasts",
  () => concurrentWallets(10, 30), 10000);

test("four addresses in one /24 sustain ten pairs per second plus reads", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  f.latency.execute = 150;
  const start = performance.now();
  await Promise.all(Array.from({ length: 40 }, async (_, i) => {
    await Bun.sleep(Math.max(0, start + i * 100 - performance.now()));
    const ip = "192.0.2." + (i % 4);
    const nonce = await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, ip);
    expect(await nonce.json()).toMatchObject({ response: { response: 7 } });
    const proof = await f.post(tx("confirmTx", "sustained" + i), ip);
    expect(proof.status).toBe(200);
    expect((await f.post(broadcast(await proof.json()), ip)).status).toBe(200);
  }));
  expect(f.hits).toHaveLength(120);
}, 8000);

test("eight networks with slow confirmations leave outside SDK pairs room", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  f.latency.execute = 5500;
  const slow = Array.from({ length: 32 }, (_, i) =>
    f.post(tx("confirmTx", "held"), "192.0." + (i % 8) + "." + i));
  await Bun.sleep(150);
  expect(f.hits).toHaveLength(32);
  f.latency.execute = 0;
  for (let i = 0; i < 20; i++) {
    const client = await sdk(f.url);
    expect(await client.getAddressNonce("aa")).toBe(7);
    const proof = await client.call("execute", "", transaction("new" + i), "confirmTx");
    expect((await client.call("execute", "", proof, "broadcastTx")).result).toBe(200);
  }
  expect((await Promise.all(slow)).every(r => r.ok)).toBe(true);
}, 10000);

test("one network cannot take the upload pool from a split mobile confirm", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  for (let i = 0; i < 64; i++) {
    const req = request(f.url, { method: "POST", headers: {
      "Content-Length": limits.maxBodyBytes, "X-Forwarded-For": "192.0.2." + i,
    } });
    req.on("error", quiet);
    cleanup.push(() => req.destroy());
    req.write('{"method":"execute","pad":"');
  }
  await Bun.sleep(100);
  const proof = await new Promise<unknown>((resolve, reject) => {
    const body = JSON.stringify({ ...tx("confirmTx", "mobile"), pad: "x".repeat(900) });
    const req = request(f.url, { method: "POST", headers: {
      "Content-Length": body.length, "X-Forwarded-For": "198.51.100.1",
    } }, async res => {
      let text = "";
      for await (const chunk of res) text += chunk;
      resolve(JSON.parse(text));
    });
    req.on("error", reject);
    req.write(body.slice(0, 300));
    setTimeout(() => req.end(body.slice(300)), 30);
  });
  expect(proof).toMatchObject({ result: 200 });
  expect((await f.post(broadcast(proof), "198.51.100.1")).status).toBe(200);
});

test("eight undrained 100 KiB reads leave a protected nonce reservation", async () => {
  const replies = new Replies(limits);
  const held: Response[] = [];
  for (let i = 0; i < 8; i++) {
    const r = replies.reserve("read", String(i), "net")!;
    held.push(await r.buffer(new Response(new Uint8Array(102400)), new AbortController().signal));
  }
  expect(replies.reserve("read", "next", "net")).toBeUndefined();
  const wallet = replies.reserve("read", "next", "net", { wallet: true });
  expect(wallet).toBeDefined();
  wallet!.release();
  for (const r of held) await r.body!.cancel();
  expect(replies.reserve("read", "next", "net")).toBeDefined();
});

test("discarded and delivered upstream bytes gate new reads before forwarding", async () => {
  for (const discarded of [false, true]) {
    const f = fixture(c => {
      c.trustForwardedFor = ["127.0.0.1"];
      c.limits.clientReadReplyBps = 1024;
      c.limits.globalReadReplyBps = 65536;
      if (discarded) c.limits.clientReplyBytes = 131072;
    });
    const r = await f.post({ ...readCall, large: true });
    expect(r.status).toBe(discarded ? 429 : 200);
    await r.arrayBuffer();
    for (const ip of ["192.0.2.1", "192.0.2.2", "198.51.100.1"]) {
      expect((await f.post(readCall, ip)).status).toBe(429);
      const n = await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, ip);
      expect(await n.json()).toMatchObject({ response: { response: 7 } });
    }
    expect(f.hits.length).toBe(4);
  }
});

test("bulk reads wait before producing a second reply and release on cancellation", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  f.latency.read = 150;
  const b = { method: "nodeCall", params: [{ message: "getBlocks" }] };
  const jobs = [f.post(b, "192.0.2.1"), f.post(b, "192.0.2.2")];
  await Bun.sleep(80);
  expect(f.hits).toHaveLength(1);
  expect((await Promise.all(jobs)).every(r => r.ok)).toBe(true);
});

test("disputed URLs are visible and skipped for confirms but can still serve reads", async () => {
  const f = fixture(c => { c.forward.strategy = "best"; }, ["a", "b", "c"]);
  const [a, b] = f.endpoints;
  for (const ep of [a!, b!]) f.store.affinity.remember("aa", ep.url);
  expect(await (await fetch(f.url + "health")).json()).toMatchObject({ status: "degraded", endpoints: { disputed: 2 } });
  expect(await (await fetch(f.url + "status", auth)).json()).toMatchObject({ summary: { disputed: 2 } });
  const reply = await f.post(tx("confirmTx", "undisputed"));
  expect((await f.post(broadcast(await reply.json()))).status).toBe(200);
  expect((await f.post(readCall)).status).toBe(200);
  expect(f.hits).toEqual(["c", "c", "a"]);
  f.store.updateEndpoints([a!, b!]);
  expect((await f.post(tx("confirmTx", "none"))).status).toBe(503);
  expect(f.hits).toHaveLength(3);
});

test("repeat holders cannot use the final quarter of execute reservations", () => {
  const limiter = new Limiter({ ...limits, globalExecuteRps: 400 });
  const slots: NonNullable<ReturnType<Limiter["acquire"]>>[] = [];
  const attempt = (net: number) => {
    const s = limiter.acquire("10.2." + net + ".1", true)!;
    slots.push(s);
    return s.charge("execute", 1);
  };
  for (let net = 0; net < 12; net++) {
    for (let j = 0; j < 20; j++) expect(attempt(net)).toBe(0);
  }
  for (let net = 0; net < 12; net++) expect(attempt(net)).toBe(1);
  for (let net = 12; net < 92; net++) expect(attempt(net)).toBe(0);
  expect(attempt(92)).toBe(1);
  for (const s of slots) s.release();
  expect(limiter.active).toBe(0);
});

test("a pin mismatch stops execute selection until a matching handshake", () => {
  const affinity = new Affinity(limits, undefined, { a: "aa" });
  expect(affinity.remember("bb", "a", true)).toBe(false);
  expect(affinity.disputedUrl("a")).toBe(true);
  expect(affinity.remember("aa", "a", true)).toBe(true);
  expect(affinity.disputedUrl("a")).toBe(false);
});

test("progress cannot extend the overall downstream deadline", async () => {
  let released = 0, closed = 0;
  const source = replySource(new ArrayBuffer(16 * 65536), new AbortController().signal, () => released++);
  await source.pull({
    async write() { await Bun.sleep(900); return 65536; },
    flush: () => 0,
    close: () => { closed++; },
  });
  expect(closed).toBe(1);
  expect(released).toBe(1);
}, 16000);

test("the SDK can display a local non-rate rejection without retrying a broadcast", async () => {
  const f = fixture();
  const client = await sdk(f.url);
  const result = await client.call("execute", "", confirmation("unknown", "ff"), "broadcastTx");
  expect(result).toMatchObject({
    result: 409, error: { code: -32000 },
    response: { data: { valid: false, message: "Unknown or expired confirming node key. Confirm again." } },
  });
  expect(f.hits).toHaveLength(0);
});

test("50 SDK wallets sustain 150 pairs at one address at 300 ms per execute", async () => {
  const f = fixture();
  f.latency.execute = 300;
  const wallets = await Promise.all(Array.from({ length: 50 }, () => sdk(f.url)));
  const start = performance.now();
  await Promise.all(wallets.map(async (client, i) => {
    for (let cycle = 0; cycle < 3; cycle++) {
      await Bun.sleep(Math.max(0, start + cycle * 5000 + i * 100 - performance.now()));
      const before = performance.now();
      expect(await client.getAddressNonce("aa")).toBe(7);
      expect(performance.now() - before).toBeLessThan(1000);
      const hash = `wallet-${i}-${cycle}`;
      const signed = transaction(hash);
      const proof = await client.call("execute", "", signed, "confirmTx") as RPCResponseWithValidityData;
      expect(proof.result).toBe(200);
      expect(proof.response.data.transaction.hash).toBe(signed.hash);
      const reply = await client.call("execute", "", proof, "broadcastTx") as RPCResponseWithValidityData;
      // The fixture checks the incoming proof's signer and public key too.
      expect(reply.result).toBe(200);
      expect(reply.response.rpc_public_key.data).toBe(proof.response.rpc_public_key.data);
      expect(performance.now() - before).toBeLessThan(2000);
    }
  }));
  expect(f.hits.length).toBe(450);
}, 25000);

test("all execute legs at a single client take FIFO turns", async () => {
  const limiter = new Limiter({ ...limits, globalConcurrency: 1 });
  const blocker = limiter.acquire("192.0.2.1")!;
  expect(blocker.charge("execute", 1)).toBe(0);
  const order: number[] = [];
  const jobs = [1, 2, 3, 4].map(async id => {
    const s = limiter.acquire("192.0.2.1", true)!;
    expect(await s.admit("execute", 1, new AbortController().signal)).toBe(0);
    order.push(id);
    s.release();
  });
  blocker.release();
  await Promise.all(jobs);
  expect(order).toEqual([1, 2, 3, 4]);
});

test("handshake timing floors route lifetime even with a shorter override", () => {
  const env = { ...process.env };
  try {
    process.env.OMNIPOINT_HANDSHAKE_SEC = "410";
    process.env.OMNIPOINT_HANDSHAKE_TIMEOUT_MS = "12500";
    process.env.OMNIPOINT_AFFINITY_TTL_SEC = "120";
    const cfg = loadConfig([]);
    expect(cfg.limits.affinityTtlSec).toBe(423);
    let now = 0;
    const routes = new Affinity(cfg.limits, () => now);
    routes.remember("aa", "a");
    now = 422500;
    expect(routes.get("aa")).toBe("a");
    now = 423001;
    expect(routes.get("aa")).toBeUndefined();
  } finally {
    for (const key of ["OMNIPOINT_HANDSHAKE_SEC", "OMNIPOINT_HANDSHAKE_TIMEOUT_MS", "OMNIPOINT_AFFINITY_TTL_SEC"]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
  }
});

test("every SDK wallet and token read helper posts to the configured root", async () => {
  const { Demos, createTokensClient } = await import("@kynesyslabs/demosdk/websdk");
  const f = fixture(quiet, ["a"]);
  for (const suffix of ["", "rpc", "rpc/"]) {
    const d = new Demos();
    await d.connect(f.url + suffix);
    const count = f.hits.length;
    const tokens = createTokensClient(d);
    const replies = await Promise.all([
      d.getLastBlockNumber(), d.getLastBlockHash(), d.getBlocks(1, 2), d.getBlockByNumber(7),
      d.getBlockByHash("aa"), d.getTxByHash("aa"), d.getAllTxs(), d.getTransactions(0, 1),
      d.getTransactionHistory("aa"), d.getAddressInfo("aa"), d.getAddressNonce("aa"),
      tokens.getToken("aa"), tokens.getBalance("aa", "bb"), tokens.getAllowance("aa", "bb", "cc"),
      tokens.getTokensOf("aa"), tokens.callView("aa", "balance", []),
    ]);
    expect(f.hits.length - count).toBe(replies.length);
    expect(replies[10]).toBe(7);
  }
  expect(f.received.every(r => r.method === "POST" && new URL(r.url).pathname === "/")).toBe(true);
});

test("SDK transaction status polls use the ordinary read pool", async () => {
  const { Demos } = await import("@kynesyslabs/demosdk/websdk");
  const f = fixture(c => { c.readPool = ["a"]; c.executePool = ["b"]; });
  const d = new Demos();
  await d.connect(f.url.toString());
  const hash = "ab".repeat(32);
  // SDK 2.11.6 predates broadcastAndWait. Send its poll through the same call API.
  expect(await d.call("nodeCall", "getTransactionStatus", { hash })).toEqual({ hash, state: "included", blockNumber: 7 });
  const param = { type: "nodeCall", message: "getTransactionStatus", data: { hash }, extra: "" };
  const poll = { method: "nodeCall", params: [param] };
  expect(classify(await Response.json(poll).arrayBuffer())).toEqual({
    kind: "read", wallet: false, bulk: false, height: false, nonce: false,
  });
  expect((await f.post({ ...poll, params: [{ ...param, extra: "broadcastTx" }] })).status).toBe(403);
  expect(f.hits).toEqual(["a"]);
});

test("only listed envelopes, paths and verbs are accepted", async () => {
  const f = fixture();
  for (const method of ["consensus_routine", "hello_peer", "mempool", "gcr_routine", "sync", "peerlist"]) {
    const r = await f.post({ ...readCall, method });
    expect(r.status).toBe(403);
    expect(await r.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32601 } });
  }
  for (const message of ["getPeerlist", "getPeerIdentity", "getPeerInfo", "getPeerlistHash", "sync", "hots", ""]) {
    expect((await f.post({ method: "nodeCall", params: [{ message }] })).status).toBe(403);
  }
  expect((await f.post(tx("unknown", "a"))).status).toBe(403);
  expect((await f.post({ ...readCall, params: [...readCall.params, { message: "other" }] })).status).toBe(400);
  expect((await f.post({ method: "nodeCall", params: [{ type: "execute", message: "getAddressInfo" }] })).status).toBe(400);
  for (const body of [
    '{"method":"nodeCall","params":[{"message":"sync","mess\\u0061ge":"getAddressNonce"}]}',
    '{"method":"execute","params":[{"extra":"bad","extra":"confirmTx","data":{"hash":"x"}}]}',
    '{"method":"nodeCall","params":[],"params":[{"message":"getBlocks"}]}',
  ]) expect((await fetch(f.url, { method: "POST", body })).status).toBe(400);
  for (const suffix of ["rpc/%2e%2e%2finfo", "rpc/other", "rpc?debug=true", "info", "admin"]) {
    expect((await fetch(f.url + suffix, { method: "POST", body: JSON.stringify(readCall) })).status).toBe(403);
  }
  for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"]) {
    expect((await fetch(f.url, { method })).status).toBe(405);
  }
  expect(f.hits).toHaveLength(0);
});

test("upstream headers are rebuilt and trusted proxy hops may include ports", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1", "::1"]; });
  const denied = ["cf-connecting-ip", "true-client-ip", "x-client-ip", "x-forwarded-host",
    "forwarded", "x-real-ip", "cookie", "authorization", "x-extra"];
  for (const [hop, ip] of [["192.0.2.1:8080", "192.0.2.1"], ["[2001:db8::1]", "2001:db8::1"],
    ["[2001:db8::2]:443", "2001:db8::2"]] as const) {
    const r = await fetch(f.url, { method: "POST", body: JSON.stringify(readCall), headers: {
      ...Object.fromEntries(denied.map(name => [name, "drop"])),
      "x-forwarded-for": "192.0.2.9, " + hop + ", [::1]:88", identity: "user", signature: "sig", accept: "application/json",
    } });
    expect(r.status).toBe(200);
    const h = f.received.at(-1)!.headers;
    for (const name of denied) expect(h.has(name)).toBe(false);
    expect(h.get("x-forwarded-for")).toBe(ip);
    expect(h.get("content-type")).toBe("application/json");
    expect(h.has("identity")).toBe(false);
    expect(h.has("signature")).toBe(false);
    expect(h.get("accept")).toBe("application/json");
  }
});

test("health is public, diagnostics and refresh require a configured bearer", async () => {
  const f = fixture();
  for (const path of ["status", "status/a", "metrics", "docs", "openapi.json"]) {
    expect((await fetch(f.url + path)).status).toBe(401);
  }
  const health = await (await fetch(f.url + "health")).text();
  expect(health).not.toContain("source");
  expect(health).not.toContain(f.endpoints[0]!.url);
  for (const authorization of ["testing", "Bearer other"]) {
    expect((await fetch(f.url + "refresh", { method: "POST", headers: { authorization } })).status).toBe(401);
  }
  const off = fixture(c => { c.auth.refreshToken = null; });
  expect((await fetch(off.url + "status", auth)).status).toBe(403);
  const response = await new Promise<string>((resolve, reject) => {
    const socket = connect(Number(f.url.port), "127.0.0.1", () => {
      socket.write("GET / HTTP/1.1\r\nHost: evil:99999\r\nConnection: close\r\n\r\n");
    });
    let text = "";
    socket.on("data", chunk => text += chunk);
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
  expect(response).toContain("400");
  expect(response).toContain("jsonrpc");
  expect(response.length).toBeLessThan(1024);
});

test("one SDK identity fails over before dispatch, blocks locally, and keeps broadcast capacity", async () => {
  const f = fixture(c => { c.forward.strategy = "best"; c.limits.maxClients = 1; });
  const d = await sdk(f.url);
  const proofs = [];
  for (let i = 0; i < 6; i++) proofs.push(await d.call("execute", "", transaction(String(i)), "confirmTx"));
  expect(f.hits).toEqual(["a", "a", "a", "b", "b", "b"]);
  expect(await d.call("execute", "", transaction("more"), "confirmTx")).toMatchObject({ result: 429 });
  expect(f.hits.length).toBe(6);
  for (const proof of proofs) expect((await d.call("execute", "", proof, "broadcastTx")).result).toBe(200);
  expect(f.hits.slice(6)).toEqual(f.hits.slice(0, 6));
});

test("a single signer can burst five SDK pairs within two seconds at 300 ms", async () => {
  const f = fixture();
  f.latency.execute = 300;
  const client = await sdk(f.url);
  const start = performance.now();
  await Promise.all(Array.from({ length: 5 }, async (_, i) => {
    const proof = await client.call("execute", "", transaction("burst" + i), "confirmTx");
    expect(proof.result).toBe(200);
    expect((await client.call("execute", "", proof, "broadcastTx")).result).toBe(200);
  }));
  expect(performance.now() - start).toBeLessThan(2000);
});

test("DemosTransactions helpers preserve the signed confirmation through broadcast", async () => {
  const { DemosTransactions } = await import("@kynesyslabs/demosdk/websdk");
  const f = fixture();
  const wallet = await sdk(f.url);
  const proof = await DemosTransactions.confirm(transaction("helpers"), wallet);
  const reply = await DemosTransactions.broadcast(proof, wallet);
  expect(reply.result).toBe(200);
  expect(f.hits).toHaveLength(2);
  const signer = f.hits[0]!;
  expect(proof.response.rpc_public_key.data).toBe(nodeKeys[signer]!);
  expect(f.hits[1]).toBe(signer);
  for (const request of f.received) {
    expect(request.headers.get("identity")).toStartWith("ed25519:");
    expect(request.headers.has("signature")).toBe(true);
  }
});

test("admission LRU churn cannot reset validator identity counters", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.maxClients = 1;
  }, ["a"]);
  const wallet = await sdk(f.url);
  for (let i = 0; i < 3; i++) {
    expect((await wallet.call("execute", "", transaction(String(i)), "confirmTx")).result).toBe(200);
    expect((await f.post(readCall, "192.0.2." + i)).status).toBe(200);
  }
  expect((await wallet.call("execute", "", transaction("last"), "confirmTx")).result).toBe(429);
  expect(f.hits.length).toBe(6);
});

test("rejected SDK credentials at one address cannot spend another address's confirms", async () => {
  const names = ["a", "b", "c"];
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, names);
  for (const name of names) f.authenticate.add(name);
  const wallet = await sdk(f.url);
  const identity = "ed25519:0x" + Buffer.from(wallet.keypair.publicKey).toString("hex");
  const invalid = { identity, signature: "0x" + "00".repeat(64), "x-forwarded-for": "192.0.2.1" };
  for (let i = 0; i < 12; i++) {
    for (let j = 0; j < names.length; j++) {
      const r = await fetch(f.url, {
        method: "POST", headers: invalid, body: JSON.stringify(tx("confirmTx", "invalid-" + i + "-" + j)),
      });
      expect(await r.json()).toMatchObject({ result: 401 });
    }
    const proof = await wallet.call("execute", "", transaction("sdk-" + i), "confirmTx");
    expect(proof.result).toBe(200);
    expect((await wallet.call("execute", "", proof, "broadcastTx")).result).toBe(200);
    if (i % 4 === 3) for (const ep of f.endpoints) f.store.validatorLimits.observe(ep.url, i);
  }
  expect(f.received).toHaveLength(24);
  expect(f.received[0]!.headers.get("identity")).toBe(identity);
  expect(new Set(f.hits).size).toBe(3);
});

test("the reply pool independently protects its last quarter through downstream drain", () => {
  const replies = new Replies({ ...limits, globalReplyBytes: 16 * 1024 ** 2 });
  const held = [0, 1, 2].map(() => replies.reserve("execute", "client", "net")!);
  expect(held.every(Boolean)).toBe(true);
  expect(replies.reserve("execute", "next", "net")).toBeUndefined();
  const outside = replies.reserve("execute", "other", "outside")!;
  expect(outside).toBeDefined();
  expect(replies.reserve("execute", "last", "last")).toBeUndefined();
  for (const slot of [...held, outside]) slot.release();
});

test("SDK connect uses only local capacity while the forwarding slot is held", async () => {
  const f = fixture(c => { c.limits.globalConcurrency = 1; });
  f.latency.read = 300;
  const read = f.post(readCall);
  await Bun.sleep(50);
  expect(f.hits).toHaveLength(1);
  for (const path of ["", "rpc", "rpc/"]) expect(await (await fetch(f.url + path)).json()).toEqual({ ok: true });
  expect((await read).ok).toBe(true);
  expect(f.hits).toHaveLength(1);
});

test("local connection checks share a network budget independent of POSTs", async () => {
  const f = fixture(c => {
    c.trustForwardedFor = ["127.0.0.1"];
    c.limits.globalReadRps = 4;
  });
  const connect = (ip: string) => fetch(f.url, { headers: { "x-forwarded-for": ip } });
  expect((await connect("192.0.2.1")).status).toBe(200);
  expect((await connect("192.0.2.2")).status).toBe(429);
  expect((await connect("198.51.100.1")).status).toBe(200);
  expect((await f.post(readCall, "192.0.2.2")).status).toBe(200);
  expect(f.hits).toHaveLength(1);
});

test("refill serves each waiting network once before a second turn", async () => {
  const limiter = new Limiter({ ...limits, globalExecuteRps: 16 });
  for (let i = 0; i < 16; i++) {
    const slot = limiter.acquire(`10.0.${i}.1`)!;
    expect(slot.charge("execute", 1)).toBe(0);
    slot.release();
  }
  const order: number[] = [];
  await Promise.all([1, 1, 2, 2, 3, 3].map(async n => {
    const slot = limiter.acquire(`10.1.${n}.1`, true)!;
    expect(await slot.admit("execute", 1, new AbortController().signal)).toBe(0);
    order.push(n);
    slot.release();
  }));
  expect(order).toEqual([1, 2, 3, 1, 2, 3]);
});

test("eight networks can spend their local connect and health budgets independently", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; });
  const get = async (path: string, ip: string) => {
    const reply = await fetch(f.url + path, { headers: { "x-forwarded-for": ip } });
    await reply.arrayBuffer();
    return reply.status;
  };
  for (const [path, turns] of [["", 64], ["health", 10]] as const) {
    for (let i = 0; i < turns; i++) {
      await Promise.all(Array.from({ length: 16 }, (_, j) => get(path, "10.0." + (j >> 1) + "." + (j % 2 + 1))));
    }
    for (let i = 0; i < 20; i++) {
      expect(await get(path, path ? "192.0.2." + i : "192.0.2.1")).toBe(200);
    }
  }
  expect(f.hits).toHaveLength(0);
});

test("client refusals leave the destination available to other wallets", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  f.addressBlocked.add("a");
  for (const ip of ["192.0.2.1", "198.51.100.1"]) {
    const reply = await f.post(readCall, ip);
    expect(reply.status).toBe(429);
    expect(reply.headers.get("retry-after")).toBe("60");
  }
  const state = f.store.getAll()[0]!;
  expect(state.proxyBlocked).toBeFalsy();
  f.addressBlocked.clear();
  expect((await f.post(readCall, "203.0.113.1")).status).toBe(200);
  expect(f.hits).toHaveLength(3);
});

function launchWallet(url: URL) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = "0x" + publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const identity = "ed25519:" + key;
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const proof = (text: string) => "0x" + sign(null, Buffer.from(text), privateKey).toString("hex");
  const login = (timestamp = String(Date.now())) =>
    ({ identity, timestamp, signature: proof(sha256(identity + ":" + timestamp)) });
  const bare = { identity, signature: proof(key) };
  const submit = async (body: unknown, headers: Record<string, string> = login()) => {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    return await res.json() as RPCResponseWithValidityData;
  };
  let nonce = 0;
  const confirm = (chain: number | null = 42, data = transaction("")) => {
    data.content.from_ed25519_address = key;
    data.content.nonce = ++nonce;
    data.hash = sha256(JSON.stringify(data.content));
    data.signature = { type: "ed25519", data: proof(chain === null ? data.hash : `demos-tx:v1:${chain}:${data.hash}`) };
    return { method: "execute", params: [{ extra: "confirmTx", data }] };
  };
  return { login, bare, submit, confirm };
}

const launch = { chainId: 42, signatureDomain: true, nonceEnforcement: true };

test("launch SDK login reaches confirm, broadcast, nonce and DAHR and spends only its signer's credits", async () => {
  const f = fixture(quiet, ["a"], async () => ["93.184.216.34"]);
  f.store.getAll()[0]!.lastHandshake!.networkInfo = launch;
  const w = launchWallet(f.url);
  const headers = w.login();
  const proof = await w.submit(w.confirm(), headers);
  expect(proof.result).toBe(200);
  expect((await w.submit(broadcast(proof), headers)).result).toBe(200);
  expect((await w.submit({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, headers)).result).toBe(200);
  const web2 = web2Confirm("https://public.example/", "").params[0]!.data;
  expect((await w.submit(w.confirm(42, web2), headers)).result).toBe(200);
  expect(f.received).toHaveLength(4);
  for (const req of f.received) {
    for (const [name, value] of Object.entries(headers)) expect(req.headers.get(name)).toBe(value);
  }
  expect((await w.submit(w.confirm())).result).toBe(200);
  expect((await w.submit(w.confirm())).result).toBe(429);
  const other = launchWallet(f.url);
  expect((await other.submit(other.confirm())).result).toBe(200);
});

test("launch confirms reject wrong domains, bare login and stale, future or malformed timestamps", async () => {
  const f = fixture(quiet, ["a"]);
  f.store.getAll()[0]!.lastHandshake!.networkInfo = launch;
  const w = launchWallet(f.url);
  for (const chain of [null, 43]) expect((await w.submit(w.confirm(chain))).result).toBe(401);
  const now = Date.now();
  for (const headers of [w.bare, { ...w.bare, timestamp: String(now) },
    w.login(String(now - 301000)), w.login(String(now + 301000)), w.login(now + ".0")]) {
    expect((await w.submit(w.confirm(), headers)).result).toBe(401);
  }
  expect(f.hits).toHaveLength(0);
  await w.submit(readCall, w.login(String(now - 301000)));
  for (const name of ["identity", "signature", "timestamp"]) expect(f.received[0]!.headers.has(name)).toBe(false);
  expect((await w.submit(w.confirm(), w.login(String(now + 10000)))).result).toBe(200);
});

test("unknown network or null chain forwards without signer credit until agreement", async () => {
  const f = fixture(quiet, ["a"]);
  const hs = f.store.getAll()[0]!.lastHandshake!;
  const w = launchWallet(f.url);
  for (const info of [undefined, { ...launch, chainId: null }]) {
    hs.networkInfo = info;
    for (let i = 0; i < 4; i++) expect((await w.submit(w.confirm())).result).toBe(200);
  }
  hs.networkInfo = launch;
  for (let i = 0; i < 3; i++) expect((await w.submit(w.confirm())).result).toBe(200);
  expect((await w.submit(w.confirm())).result).toBe(429);
});

test("chainId override leaves both fork gates independent", async () => {
  const f = fixture(c => { c.chainId = 42; }, ["a"]);
  const hs = f.store.getAll()[0]!.lastHandshake!;
  const w = launchWallet(f.url);
  hs.networkInfo = { ...launch, nonceEnforcement: false, chainId: 7 };
  expect((await w.submit(w.confirm(), w.bare)).result).toBe(200);
  expect((await w.submit(w.confirm(7))).result).toBe(401);
  hs.networkInfo = { ...launch, signatureDomain: false };
  expect((await w.submit(w.confirm(null))).result).toBe(200);
  expect((await w.submit(w.confirm())).result).toBe(401);
  expect((await w.submit(w.confirm(null), w.bare)).result).toBe(401);
});

test("signed confirms require the matching sender, content hash and transaction signature", async () => {
  const f = fixture();
  const client = await sdk(f.url);
  const signed = transaction("local-signature-check");
  expect((await client.call("execute", "", signed, "confirmTx")).result).toBe(200);
  const headers = f.received[0]!.headers;
  const submit = async (data: unknown) => {
    const reply = await fetch(f.url, { method: "POST",
      headers: { identity: headers.get("identity")!, signature: headers.get("signature")! },
      body: JSON.stringify({ method: "execute", params: [{ extra: "confirmTx", data }] }) });
    expect(await reply.json()).toMatchObject({ result: 401 });
  };
  await submit({ ...signed, signature: null });
  await submit({ ...signed, content: { ...signed.content, amount: 2 } });
  await submit({ ...signed, content: { ...signed.content, from_ed25519_address: "bb" } });
  expect(f.hits).toHaveLength(1);
});

test("large replies account only for local stalls and preserve smaller pages", () => {
  const guard = new DrainGuard(4 * 1024 ** 2);
  guard.stall("net", 3 * 1024 ** 2);
  expect(guard.blocked("net", 262144)).toBe("network");
  expect(guard.blocked("other", 262144)).toBeUndefined();
  expect(guard.blocked("other", 1048576)).toBeUndefined();
  expect(guard.blocked("other", 1048577)).toBe("global");
  guard.stall("overrun", 1048576 * 3);
  expect(guard.blocked("other", 1048576)).toBeUndefined();
  guard.stall("pages", 1048576);
  expect(guard.blocked("other", 262144)).toBe("global");
});

test("SDK connectWallet and pay produce an accepted signed transaction for confirm and broadcast", async () => {
  const { Demos } = await import("@kynesyslabs/demosdk/websdk");
  const f = fixture();
  const wallet = new Demos();
  await wallet.connect(f.url + "rpc");
  await wallet.connectWallet(crypto.getRandomValues(new Uint8Array(128)));
  const payment = await wallet.pay("0x" + "12".repeat(32), 1);
  const proof = await wallet.confirm(payment);
  expect(proof.response.data.transaction.hash).toBe(payment.hash);
  expect((await wallet.broadcast(proof)).result).toBe(200);
  expect(f.hits.at(-1)).toBe(f.hits.at(-2));
}, 15000);

test("network grouping expands zero words for direct IPv6 inputs", () => {
  expect(clientNetwork("2a0c::1")).toBe(clientNetwork("2a0c:0:0:12::1"));
  expect(clientNetwork("2001:db8::1")).toBe("2001:db8:0");
});

test("GET with a body is refused on connect and health routes", async () => {
  const f = fixture();
  for (const path of ["", "rpc", "health"]) {
    for (const headers of [{ "Transfer-Encoding": "chunked" }, { "Content-Length": "3" }]) {
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(f.url + path, { method: "GET", headers }, res => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on("error", reject);
        req.end("abc");
      });
      expect(status).toBe(400);
    }
  }
  expect(f.hits).toHaveLength(0);
});

test("a split before or inside the method preserves valid confirms", async () => {
  const f = fixture();
  const body = JSON.stringify(tx("confirmTx", "mobile"));
  for (const split of [1, 8, 14, 18]) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(f.url, { method: "POST" }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on("error", reject);
      req.write(body.slice(0, split));
      setTimeout(() => req.end(body.slice(split)), 50);
    });
    expect(status).toBe(200);
  }
  expect(f.hits).toHaveLength(4);
});

test("identity-type confirms have a separate address limit on each validator", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  const body = { method: "execute", params: [{ extra: "confirmTx",
    data: { hash: "identity", content: { data: ["identity"] } } }] };
  for (let i = 0; i < 3; i++) expect((await f.post(body)).status).toBe(200);
  expect((await f.post(body)).status).toBe(429);
  expect((await f.post(body, "192.0.2.2")).status).toBe(200);
  expect((await f.post(tx("confirmTx", "native"))).status).toBe(200);
  expect(f.hits).toHaveLength(5);
});

test("PQC confirms use address accounting and unverified broadcast headers stay local", async () => {
  const f = fixture(quiet, ["a"]);
  for (const algorithm of ["falcon", "ml-dsa"]) {
    const headers = { identity: algorithm + ":0x1234", signature: "0xabcd" };
    const call = (extra: string) => fetch(f.url, { method: "POST", headers, body: JSON.stringify(tx(extra, algorithm)) });
    expect(await (await call("confirmTx")).json()).toMatchObject({ result: 200 });
    expect(f.received.at(-1)!.headers.get("identity")).toBe(headers.identity);
    expect(await (await call("broadcastTx")).json()).toMatchObject({ result: 200 });
    expect(f.received.at(-1)!.headers.has("identity")).toBe(false);
    expect(f.received.at(-1)!.headers.has("signature")).toBe(false);
  }
});

test("capacity warnings reflect fallback, target and pool eligibility without failing health", async () => {
  for (const [fallback, target, pool, expected] of [
    [false, 2, [], false], [true, 2, [], true], [false, 3, [], true], [false, 2, ["a"], true],
  ] as [boolean, number, string[], boolean][]) {
    const f = fixture(c => { c.source.targetValidators = target; c.executePool = pool; });
    f.store.bootstrapFallback = fallback;
    expect(await (await fetch(f.url + "health")).json()).toMatchObject({ status: "ok", degraded: expected });
    expect(await (await fetch(f.url + "status", auth)).json()).toMatchObject({ summary: { degraded: expected } });
  }
});

test("a full signed pipeline has matching wallet read permits and reply holders", () => {
  const limiter = new Limiter(limits);
  const held: NonNullable<ReturnType<Limiter["acquire"]>>[] = [];
  const acquire = (ip = "192.0.2.1") => {
    const s = limiter.acquire(ip, true)!;
    held.push(s);
    return s;
  };
  for (const ip of ["198.51.100.1", "203.0.113.1", "192.0.2.1"]) {
    for (let i = 0; i < 22; i++) expect(acquire(ip).charge("execute", 1)).toBe(i < 21 ? 0 : 1);
  }
  for (let i = 0; i < 25; i++) {
    expect(acquire().admit("read", 1, undefined, { wallet: true })).toBe(i < 24 ? 0 : 1);
  }
  for (const s of held) s.release();
  expect(limiter.active).toBe(0);
});

test("local and RPC refusals close unread uploads", async () => {
  for (const [method, path] of [["PUT", ""], ["DELETE", ""], ["OPTIONS", ""], ["PATCH", ""], ["POST", "status"]] as const) {
    const f = fixture();
    const response = await new Promise<[number | undefined, string | undefined]>((resolve, reject) => {
      const req = request(f.url + path, { method, headers: { "Transfer-Encoding": "chunked" } }, res => {
        res.resume();
        resolve([res.statusCode, res.headers.connection]);
      });
      req.on("error", reject);
      req.end("abc");
    });
    // The full unknown-body charge exceeds the smaller management budget.
    expect(response).toEqual([path === "status" ? 429 : 405, "close"]);
    expect(f.hits).toHaveLength(0);
  }
});

test("PQC credentials require a validator with individual attribution", async () => {
  const f = fixture(quiet, ["a", "b"]);
  const call = () => fetch(f.url, { method: "POST", headers: { identity: "falcon:1234", signature: "abcd" },
    body: JSON.stringify(tx("confirmTx", "pqc")) });
  f.store.validatorLimits.sharedUrls.add(f.endpoints[0]!.url);
  expect(await (await call()).json()).toMatchObject({ result: 200 });
  expect(f.hits).toEqual(["b"]);
  f.store.validatorLimits.sharedAddress = true;
  expect(await (await call()).json()).toMatchObject({ result: 401 });
  expect(f.hits).toEqual(["b"]);
});

test("a small execute can queue behind a spent execute refill", async () => {
  const limiter = new Limiter({ ...limits, clientExecuteRps: 12 });
  for (let i = 0; i < 12; i++) {
    const s = limiter.acquire("192.0.2.1", true)!;
    expect(s.charge("execute", 1)).toBe(0);
    s.release();
  }
  const followup = limiter.acquire("192.0.2.1", true)!;
  expect(followup.start(128, "execute")).toBe(0);
  expect(followup.receive(128, "execute")).toBe(0);
  const start = performance.now();
  expect(await followup.admit("execute", 128, new AbortController().signal)).toBe(0);
  expect(performance.now() - start).toBeGreaterThan(30);
  followup.release();
});

test("a disconnected execute keeps its validator call, position and reservation until the reply", async () => {
  // At four positions the instance has a single execute position.
  const f = fixture(c => { c.limits.globalConcurrency = 4; });
  f.latency.execute = 400;
  const controller = new AbortController();
  const gone = fetch(f.url + "rpc/", {
    method: "POST", headers: { "X-Forwarded-For": "192.0.2.1" },
    body: JSON.stringify(tx("confirmTx", "gone")), signal: controller.signal,
  }).catch(() => {});
  for (let i = 0; !f.hits.length && i < 100; i++) await Bun.sleep(5);
  controller.abort();
  await gone;
  const start = performance.now();
  const next = f.post(tx("confirmTx", "next"), "198.51.100.1");
  for (let i = 0; f.hits.length < 2 && i < 200; i++) await Bun.sleep(5);
  // The next network reached a validator only after the abandoned call
  // settled there, and the abandoned call itself was never aborted.
  expect(performance.now() - start).toBeGreaterThan(250);
  expect(f.received[0]!.signal.aborted).toBe(false);
  expect((await next).status).toBe(200);
  expect(f.hits).toHaveLength(2);
  // Reads still stop with their client (see the failover disconnect test).
});

test("a client's execute backlog leaves its own nonce reads available", async () => {
  const f = fixture(c => {
    c.limits.globalConcurrency = 4;
    c.limits.clientExecuteRps = c.limits.globalExecuteRps = 1000;
  });
  f.latency.execute = 2000;
  const controller = new AbortController();
  let refused = 0;
  const confirms = Array.from({ length: 90 }, (_, i) => fetch(f.url + "rpc/", {
    method: "POST", headers: { "X-Forwarded-For": "192.0.2.9" },
    body: JSON.stringify(tx("confirmTx", "q" + i)), signal: controller.signal,
  }).then(r => { if (r.status === 429) refused++; }, () => {}));
  await Bun.sleep(300);
  const start = performance.now();
  const nonce = await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] }, "192.0.2.9");
  expect(nonce.status).toBe(200);
  expect(performance.now() - start).toBeLessThan(1000);
  // At most 64 classified executes per client, refused with a clear 429.
  expect(refused).toBeGreaterThanOrEqual(90 - 64);
  controller.abort();
  await Promise.all(confirms);
});

test("a matched broadcast takes the next position ahead of its client's queued confirms", async () => {
  // At four positions the instance has a single execute position.
  const f = fixture(c => { c.limits.globalConcurrency = 4; });
  f.latency.execute = 150;
  const ip = "192.0.2.5";
  const proof = await (await f.post(tx("confirmTx", "paired"), ip)).json() as any;
  const done: string[] = [];
  const statuses: number[] = [];
  const confirms = [1, 2, 3].map(async i => {
    await Bun.sleep(5 * i);
    statuses.push((await f.post(tx("confirmTx", "later" + i), ip)).status);
    done.push("confirm" + i);
  });
  await Bun.sleep(40);
  const forged = { ...proof, response: { ...proof.response, data: { ...proof.response.data,
    transaction: { ...proof.response.data.transaction, hash: "never-confirmed" } } } };
  const unmatched = f.post(broadcast(forged), ip).then(r => { statuses.push(r.status); done.push("forged"); });
  await Bun.sleep(5);
  const pair = f.post(broadcast(proof), ip).then(r => { statuses.push(r.status); done.push("broadcast"); });
  await Promise.all([...confirms, pair, unmatched]);
  expect(statuses.every(s => s === 200)).toBe(true);
  // confirm1 held the position. The matched broadcast takes the next one,
  // ahead of confirms queued earlier. A proof this instance never accepted
  // waits in arrival order like any other execute.
  expect(done.slice(0, 2)).toEqual(["confirm1", "broadcast"]);
  expect(done.indexOf("forged")).toBeGreaterThan(done.indexOf("confirm3"));
});

test("a receipt is claimed once, only by its client, and returned at most once before expiry", () => {
  let now = 0;
  const affinity = new Affinity(limits, () => now);
  affinity.receipt("h", "http://a", "192.0.2.1");
  expect(affinity.claim("h", "http://a", "192.0.2.2")).toBeUndefined();
  expect(affinity.claim("h", "http://b", "192.0.2.1")).toBeUndefined();
  const restore = affinity.claim("h", "http://a", "192.0.2.1")!;
  expect(restore).toBeDefined();
  // Every concurrent copy after the first gets nothing.
  for (let i = 0; i < 100; i++) expect(affinity.claim("h", "http://a", "192.0.2.1")).toBeUndefined();
  restore();
  restore();
  const again = affinity.claim("h", "http://a", "192.0.2.1")!;
  expect(again).toBeDefined();
  expect(affinity.claim("h", "http://a", "192.0.2.1")).toBeUndefined();
  // Returned after expiry: gone.
  now += limits.affinityTtlSec * 1000 + 1;
  again();
  expect(affinity.receiptCount).toBe(0);
});

test("a refused small body keeps its connection; a large or unknown-length one closes it", async () => {
  const f = fixture(c => { c.limits.clientReadRps = 1; });
  expect((await f.post(readCall)).status).toBe(200);
  const refused = await f.post(readCall);
  expect(refused.status).toBe(429);
  expect(refused.headers.get("connection")).not.toBe("close");
  await refused.arrayBuffer();
  // Refused before the body is read: never read a large body to keep a socket.
  const large = await fetch(f.url + "rpc/", { method: "POST", headers: { "X-Forwarded-For": "192.0.2.1" },
    body: JSON.stringify({ ...readCall, pad: "x".repeat(64 * 1024) }) });
  expect([413, 429]).toContain(large.status);
  expect(large.headers.get("connection")).toBe("close");
  expect(f.hits).toHaveLength(1);
});

test("copies of one receipt buy one broadcast-lane place; the rest wait their fair turn", async () => {
  const f = fixture(c => { c.limits.globalConcurrency = 4; c.trustForwardedFor = ["127.0.0.1"]; });
  f.latency.execute = 100;
  const proof = await (await f.post(tx("confirmTx", "copied"), "192.0.2.5")).json() as any;
  const done: string[] = [];
  const statuses: number[] = [];
  const send = (label: string, body: unknown, ip: string) =>
    f.post(body, ip).then(r => { statuses.push(r.status); done.push(label); });
  const all = [send("holder", tx("confirmTx", "holder"), "198.51.100.1")];
  await Bun.sleep(10);
  // Three honest confirms from three other networks queue first.
  for (const n of [1, 2, 3]) {
    all.push(send("honest" + n, tx("confirmTx", "honest" + n), `203.0.${n}.1`));
    await Bun.sleep(3);
  }
  // Six copies from the confirming client and four from another network.
  for (let i = 0; i < 6; i++) all.push(send("copy", broadcast(proof), "192.0.2.5"));
  for (let i = 0; i < 4; i++) all.push(send("foreign", broadcast(proof), `198.18.0.${10 + i}`));
  await Bun.sleep(3);
  expect(f.store.affinity.receiptCount).toBe(0);
  await Promise.all(all);
  expect(statuses.every(s => s === 200)).toBe(true);
  // Exactly one copy took the broadcast lane, straight after the holder.
  expect(done.slice(0, 2)).toEqual(["holder", "copy"]);
  const second = done.indexOf("copy", 2);
  for (const n of [1, 2, 3]) expect(done.indexOf("honest" + n)).toBeLessThan(second);
});

test("a claimed receipt returns when its broadcast is cancelled before admission", async () => {
  const f = fixture(c => { c.limits.globalConcurrency = 4; });
  f.latency.execute = 150;
  const ip = "192.0.2.5";
  const proof = await (await f.post(tx("confirmTx", "returned"), ip)).json() as any;
  expect(f.store.affinity.receiptCount).toBe(1);
  const holder = f.post(tx("confirmTx", "holder2"), "198.51.100.1");
  await Bun.sleep(10);
  const controller = new AbortController();
  const cancelled = fetch(f.url + "rpc/", { method: "POST", headers: { "X-Forwarded-For": ip },
    body: JSON.stringify(broadcast(proof)), signal: controller.signal }).catch(() => undefined);
  await Bun.sleep(20);
  expect(f.store.affinity.receiptCount).toBe(0);
  controller.abort();
  await cancelled;
  await Bun.sleep(20);
  expect(f.store.affinity.receiptCount).toBe(1);
  // The honest retry still gets the broadcast lane, then the receipt is spent.
  const order: string[] = [];
  const confirm = f.post(tx("confirmTx", "queued"), "203.0.1.1").then(() => order.push("confirm"));
  await Bun.sleep(5);
  const retry = f.post(broadcast(proof), ip).then(r => { order.push("broadcast"); return r.status; });
  await holder;
  expect(await retry).toBe(200);
  await confirm;
  expect(order).toEqual(["broadcast", "confirm"]);
  // Only the two newer confirmations' receipts remain: the returned one is spent.
  expect(f.store.affinity.receiptCount).toBe(2);
});

test("a full broadcast lane sends a matched broadcast to the fair lane instead of refusing it", async () => {
  const limiter = new Limiter({ ...limits, globalConcurrency: 4 });
  const queue = (limiter as any).queues.execute;
  const holder = limiter.acquire("198.51.100.1", true)!;
  expect(holder.charge("execute", 1)).toBe(0);
  const signal = new AbortController();
  const waiting: { slot: NonNullable<ReturnType<Limiter["acquire"]>>; result: Promise<number> | number }[] = [];
  // 512 matched broadcasts from eight networks fill the broadcast lane.
  for (let n = 0; n < 8; n++) for (let c = 0; c < 64; c++) {
    const slot = limiter.acquire(`10.${n}.0.${c}`, true)!;
    const result = slot.admit("execute", 100, signal.signal, { priority: true });
    expect(typeof result).not.toBe("number");
    waiting.push({ slot, result });
  }
  expect(queue.priorityWaiting).toBe(512);
  const honest = limiter.acquire("203.0.113.5", true)!;
  const result = honest.admit("execute", 100, signal.signal, { priority: true });
  // Queued in the fair lane, not refused with a rate error.
  expect(typeof result).not.toBe("number");
  expect(queue.priorityWaiting).toBe(512);
  signal.abort();
  expect(await result).toBe(1);
  for (const w of waiting) expect(await w.result).toBe(1);
  for (const w of [...waiting.map(w => w.slot), honest, holder]) w.release();
});

test("a client's own confirm backlog cannot refuse its receipt-holding broadcast", async () => {
  const limiter = new Limiter({ ...limits, globalConcurrency: 4 });
  const holder = limiter.acquire("198.51.100.1", true)!;
  expect(holder.charge("execute", 1)).toBe(0);
  const signal = new AbortController();
  const ip = "192.0.2.9";
  const slots = [];
  // A NAT address at its 64 classified executes.
  for (let i = 0; i < 64; i++) {
    const slot = limiter.acquire(ip, true)!;
    expect(typeof slot.admit("execute", 100, signal.signal)).not.toBe("number");
    slots.push(slot);
  }
  const confirm = limiter.acquire(ip, true)!;
  expect(confirm.admit("execute", 100, signal.signal)).toBe(1);
  const paired = limiter.acquire(ip, true)!;
  const result = paired.admit("execute", 100, signal.signal, { priority: true });
  expect(typeof result).not.toBe("number");
  signal.abort();
  expect(await result).toBe(1);
  for (const s of [...slots, confirm, paired, holder]) s.release();
});

test("the server starts and serves when network interfaces cannot be listed", async () => {
  const cfg = loadConfig([]);
  cfg.server = { host: "127.0.0.1", port: 0 };
  cfg.ownAddresses = ["198.51.100.99"];
  const node = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ result: 200, response: "ok" }) });
  cleanup.push(() => node.stop(true));
  const store = new EndpointStore(5, cfg.limits, cfg.expectedNodeKeys);
  store.updateEndpoints([{ name: "a", url: node.url.origin, tags: [], weight: 1 }]);
  store.setHealth(node.url.origin, 1, true, false);
  const warnings: string[] = [];
  const log = { ...logger, warn: (m: string) => warnings.push(m) };
  const { server } = createServer(cfg, store, new ProbeScheduler(store, cfg, log), new Scorer(cfg), log, {
    interfaces: () => { throw Object.assign(new Error("getifaddrs"), { code: "ERR_SYSTEM_ERROR" }); },
    lookup: async () => ["93.184.216.34"],
  });
  cleanup.push(() => server.stop(true));
  expect(warnings.some(w => w.includes("cannot list network interfaces"))).toBe(true);
  const r = await fetch(server.url + "rpc/", { method: "POST", body: JSON.stringify(readCall) });
  expect(r.status).toBe(200);
  const own = await fetch(server.url + "rpc/", { method: "POST", body: JSON.stringify(web2Confirm("http://198.51.100.99/", "own")) });
  expect(((await own.json()) as any).error.message).toContain("Web2 request target not allowed");
});

function web2Confirm(url: string, hash: string, targetUrl = url) {
  const t = transaction(hash) as any;
  t.content.type = "web2Request";
  t.content.data = ["web2Request", { message: { sessionId: "s", payload: "", authorization: "", web2Request: {
    raw: { action: "START_PROXY", method: "GET", url, headers: {}, parameters: [], stage: { origin: { identity: "", connection_url: "" } } },
    result: { targetUrl }, hash: "", signature: { type: "ed25519", data: "" },
  } } }];
  return { method: "execute", params: [{ extra: "confirmTx", data: t }] };
}

test("web2 rejects unparsed targets in either field before forwarding", async () => {
  const f = fixture(quiet, ["a"], async () => ["93.184.216.34"]);
  const valid = "https://public.example/";
  for (const url of ["http://[203.0.113.1]/", "http://203.0.113.1:99999/",
    "203.0.113.1:53550/", "ftp://203.0.113.1/"]) {
    for (const raw of [true, false]) {
      const rpc = web2Confirm(raw ? url : valid, "invalid-" + url + raw, raw ? valid : url);
      const response = await f.post(rpc);
      expect(response.status).toBe(403);
      expect((await response.json() as any).error.message).toContain("Web2 request target not allowed");
    }
  }
  expect(f.hits).toHaveLength(0);
});

test("web2 requests naming a validator, this host or a private address are refused before forwarding", async () => {
  const lookups: string[] = [];
  const f = fixture(quiet, ["a", "b"], async host => {
    lookups.push(host);
    if (host === "validator.example") return ["127.0.0.1"];
    if (host === "public.example") return ["93.184.216.34"];
    throw new Error("NXDOMAIN");
  });
  const validator = new URL(f.endpoints[0]!.url);
  for (const url of [
    validator.href, `http://${validator.hostname}:1/other`, "http://169.254.169.254/latest/meta-data/",
    "http://10.1.2.3/", "http://[::1]:8080/", "http://2130706433/", "https://validator.example/path",
  ]) {
    const r = await f.post(web2Confirm(url, "web2-" + url));
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).error.message).toContain("Web2 request target not allowed");
  }
  expect(f.hits).toHaveLength(0);
  // Unknown names fail closed. A public URL and undecodable content still go through.
  expect((await f.post(web2Confirm("https://missing.example/", "web2-missing"))).status).toBe(403);
  expect(f.hits).toHaveLength(0);
  expect((await f.post(web2Confirm("https://public.example/data", "web2-public"))).status).toBe(200);
  const opaque = web2Confirm("http://10.0.0.1/", "web2-opaque");
  (opaque.params[0]!.data as any).content.data = ["web2Request", "not an object"];
  expect((await f.post(opaque)).status).toBe(200);
  expect(f.hits).toHaveLength(2);
  expect(lookups).toEqual(["validator.example", "missing.example", "public.example"]);
});

test("busy neighbours have independent execute pipelines without any broadcast history", () => {
  const limiter = new Limiter(limits);
  const held = [];
  for (const ip of ["192.0.2.1", "192.0.2.2"]) {
    for (let i = 0; i < 21; i++) {
      const slot = limiter.acquire(ip, true)!;
      expect(slot.charge("execute", 1)).toBe(0);
      held.push(slot);
    }
  }
  for (const slot of held) slot.release();
});

test("an incomplete upload can delay a new execute but cannot spend a queued execute's turn", async () => {
  const limiter = new Limiter({ ...limits, globalConcurrency: 1, globalExecuteRps: 1 });
  const held = limiter.acquire("192.0.2.1")!;
  expect(held.charge("read", 1)).toBe(0);
  // A queued upload and an incomplete upload have both passed selection.
  const next = limiter.acquire("192.0.3.1", true)!;
  const partial = limiter.acquire("192.0.4.1", true)!;
  for (const slot of [next, partial]) {
    expect(slot.start(1)).toBe(0);
    expect(slot.receive(1, "execute")).toBe(0);
  }
  const queued = next.admit("execute", 1, new AbortController().signal);
  partial.release();
  const fresh = limiter.acquire("192.0.5.1", true)!;
  expect(fresh.start(1, "execute")).toBe(1);
  fresh.release();
  held.release();
  expect(await Promise.race([queued, Bun.sleep(250)])).toBe(0);
  next.release();
});

test("a neighbour's hash and key alone leave the confirming client's broadcast receipt available", async () => {
  const f = fixture(c => { c.trustForwardedFor = ["127.0.0.1"]; }, ["a"]);
  const owner = "192.0.2.5";
  const proof = await (await f.post(tx("confirmTx", "owned"), owner)).json() as any;
  const fake = broadcast({ rpc_public_key: proof.response.rpc_public_key, data: { transaction: { hash: "owned" } } });
  // This fixture checks the key, not the proof. Only the real client spends priority.
  expect((await f.post(fake, "192.0.2.6")).status).toBe(200);
  expect(f.store.affinity.receiptCount).toBe(1);
  expect((await f.post(broadcast(proof), owner)).status).toBe(200);
  expect(f.store.affinity.receiptCount).toBe(0);
});

test("web2 still refuses a validator removed between requests", async () => {
  const f = fixture(quiet, ["a"]);
  const retired = { ...f.endpoints[0]!, name: "retired", url: "http://203.0.113.10:53550" };
  f.store.updateEndpoints([...f.endpoints, retired]);
  f.store.updateEndpoints(f.endpoints);
  expect((await f.post(web2Confirm(retired.url, "retired"))).status).toBe(403);
  expect(f.hits).toHaveLength(0);
});

test("the roster learns a validator address even if it leaves before the first web2 request", async () => {
  const lookups: string[] = [];
  let online = true;
  const f = fixture(quiet, ["a"], async host => {
    lookups.push(host);
    if (host === "node.example" && !online) throw new Error("NXDOMAIN");
    return [host === "public.example" ? "93.184.216.34" : "203.0.113.10"];
  });
  const node = { ...f.endpoints[0]!, name: "extra", url: "https://node.example/" };
  f.store.updateEndpoints([...f.endpoints, node]);
  await Bun.sleep(0);
  expect(lookups).toEqual(["node.example"]);
  online = false;
  f.store.updateEndpoints(f.endpoints);
  for (const host of ["203.0.113.10", "alias.example", "[64:ff9b::cb00:710a]"]) {
    expect((await f.post(web2Confirm(`https://${host}/`, host))).status).toBe(403);
  }
  expect(f.hits).toHaveLength(0);
  expect((await f.post(web2Confirm("https://public.example/", "public"))).status).toBe(200);
  expect(lookups).toEqual(["node.example", "node.example", "alias.example", "public.example"]);
});

test("adding a validator during target DNS returns a retryable web2 error before dispatch", async () => {
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string[]>();
  const f = fixture(quiet, ["a"], async host => {
    if (host === "node2.example") return ["93.184.216.36"];
    started.resolve();
    return answer.promise;
  });
  const url = "https://alias.example/";
  const pending = f.post(web2Confirm(url, "pending"));
  await started.promise;
  const node = { ...f.endpoints[0]!, name: "extra", url: "https://node2.example/" };
  f.store.updateEndpoints([...f.endpoints, node]);
  await Bun.sleep(0);
  answer.resolve(["93.184.216.36"]);
  const r = await pending;
  expect(r.status).toBe(503);
  expect(await r.json()).toMatchObject({
    jsonrpc: "2.0", error: { code: -32000, message: expect.stringContaining("Retry later") },
  });
  expect((await f.post(web2Confirm(url, "retry"))).status).toBe(403);
  expect(f.hits).toHaveLength(0);
});

test("an unresolved removal returns a retryable web2 error and leaves nonce reads available", async () => {
  const f = fixture(quiet, ["a"], async () => { throw new Error("NXDOMAIN"); });
  const node = { ...f.endpoints[0]!, name: "extra", url: "https://gone.example/" };
  f.store.updateEndpoints([...f.endpoints, node]);
  f.store.updateEndpoints(f.endpoints);
  const r = await f.post(web2Confirm("https://203.0.113.10/", "unknown"));
  expect(r.status).toBe(503);
  expect(await r.json()).toMatchObject({
    jsonrpc: "2.0", error: { code: -32000, message: expect.stringContaining("Retry later") },
  });
  expect(f.hits).toHaveLength(0);
  const nonce = await f.post({ method: "nodeCall", params: [{ message: "getAddressNonce" }] });
  expect(await nonce.json()).toMatchObject({ response: { response: 7 } });
});

test("refusal drains delay excess requests at both caps and release reader places", async () => {
  const drains = new RefusalDrains();
  const req = new Request("http://localhost/", { method: "POST", headers: { "content-length": "2" }, body: "ok" });
  const pending = Promise.withResolvers<{ done: true; value: undefined }>();
  const reader = { read: () => pending.promise, cancel: async () => {} };
  const full = Array.from({ length: 64 }, () => drains.discard(req, "0", reader));
  const start = performance.now();
  const local = drains.discard(req, "0");
  for (let i = 0; i < 960; i++) full.push(drains.discard(req, String(1 + i % 15), reader));
  const global = drains.discard(req, "new", reader, 1);
  expect(await drains.discard(req, "0", reader, 2)).toBe(true);
  await Promise.all([local, global].map(async refusal => {
    expect(await refusal).toBe(false);
    expect(performance.now() - start).toBeGreaterThanOrEqual(950);
  }));
  pending.resolve({ done: true, value: undefined });
  expect((await Promise.all(full)).some(Boolean)).toBe(false);
  expect(await drains.discard(req, "new")).toBe(true);
});

test("two clients confirming the same transaction retain independent receipts", () => {
  const affinity = new Affinity(limits);
  for (const client of ["192.0.2.1", "192.0.2.2"]) affinity.receipt("h", "http://a", client);
  expect(affinity.receiptCount).toBe(2);
  for (const client of ["192.0.2.1", "192.0.2.2"]) {
    expect(affinity.claim("h", "http://a", client)).toBeDefined();
    expect(affinity.claim("h", "http://a", client)).toBeUndefined();
  }
});

test("listed node GET routes go upstream with their query; other GET routes never do", async () => {
  const f = fixture(quiet, ["a"]);
  const r = await fetch(f.url + "rpc/storage-program/abc/fields?x=1");
  expect(r.status).toBe(200);
  const seen = new URL(f.received.at(-1)!.url);
  expect([f.received.at(-1)!.method, seen.pathname, seen.search]).toEqual(["GET", "/storage-program/abc/fields", "?x=1"]);
  expect((await fetch(f.url + "publickey")).status).toBe(200);
  for (const path of ["diagnostics", "public_logs", "rate-limit/stats", "mcp", "sse", "peerlist",
    "storage-program/%2e%2e/all", "storage-program/a/b/c/d/e/f", "info/extra", "zk/nullifier/a%2fb"]) {
    expect((await fetch(f.url + path)).status).toBe(403);
  }
  expect(f.hits).toEqual(["a", "a"]);
  expect(await (await fetch(f.url)).json()).toEqual({ ok: true });
});

test("forwards user read calls beyond nodeCall and refuses peer, sync and operator calls", async () => {
  const f = fixture(quiet, ["a"], async () => ["93.184.216.34"]);
  const allowed = [
    { method: "gcr_routine", params: [{ method: "getIdentities", params: ["aa"] }] },
    { method: "bridge", params: [{ method: "get_trade", chain: "eth", params: [{}] }] },
    { method: "nodeCall", params: [{ message: "getStorageProgram", data: { address: "x" } }] },
    { method: "nodeCall", params: [{ message: "getL2PSNonce", data: {} }] },
    { method: "web2ProxyRequest", params: [{ type: "web2ProxyRequest", message: { web2Request: { raw: { url: "https://public.example/" } } } }] },
  ];
  for (const body of allowed) expect((await f.post(body)).status).toBe(200);
  const refused = [
    { method: "gcr_routine", params: [{ method: "syncNewBlock", params: [] }] },
    { method: "gcr_routine", params: [{ method: "getIdentities", params: [], extra: 1 }] },
    { method: "consensus_routine", params: [{}] },
    { method: "hello_peer", params: [{}] },
    { method: "mempool", params: [{}] },
    { method: "awardPoints", params: [{}] },
    { method: "nodeCall", params: [{ message: "getPeerlist", data: {} }] },
    { method: "bridge", params: [{ method: "execute_mock_trade", chain: "eth", params: [{}] }] },
  ];
  for (const body of refused) expect((await f.post(body)).status).toBe(403);
  const ssrf = { method: "web2ProxyRequest", params: [{ message: { web2Request: { raw: { url: "http://10.0.0.1/" } } } }] };
  const r = await f.post(ssrf);
  expect(r.status).toBe(403);
  expect(((await r.json()) as any).error.message).toContain("Web2 request target not allowed");
  expect(f.hits).toHaveLength(allowed.length);
});

test("a body-bound call goes only to the node it names, with its credentials", async () => {
  const f = fixture(c => { c.limits.clientReadRps = 20; }, ["a", "b"]);
  const key = "ab".repeat(32);
  f.store.affinity.remember(key, f.endpoints[1]!.url, true);
  const body = JSON.stringify({ method: "nodeCall", params: [{ message: "requestTLSNproxy", data: { targetUrl: "https://x" } }] });
  const bound = (bodyHash: string, audience = key) => fetch(f.url + "rpc/", { method: "POST", body, headers: {
    identity: "ed25519:" + "cd".repeat(32), signature: "ef".repeat(64), timestamp: String(Date.now()),
    "body-hash": bodyHash, audience: "0x" + audience,
  } });
  const hash = createHash("sha256").update(body).digest("hex");
  for (let i = 0; i < 3; i++) expect((await bound(hash)).status).toBe(200);
  expect(f.hits).toEqual(["b", "b", "b"]);
  const sent = f.received.at(-1)!.headers;
  expect([sent.get("audience"), sent.get("body-hash"), sent.get("signature")]).toEqual(["0x" + key, hash, "ef".repeat(64)]);
  // SDK-signed calls get local refusals as JSON-RPC errors with HTTP 200.
  const error = async (res: Promise<Response>) => ((await (await res).json()) as any).error?.message;
  expect(await error(bound("00".repeat(32)))).toBe("Invalid body-bound credentials");
  expect(await error(bound(hash, "12".repeat(32)))).toBe("The node this request is signed for is unavailable");
  f.store.setHealth(f.endpoints[1]!.url, 0, false, false);
  expect(await error(bound(hash))).toBe("The node this request is signed for is unavailable");
  expect(f.hits).toEqual(["b", "b", "b"]);
});
