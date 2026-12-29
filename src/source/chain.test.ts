import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { expect, test } from "bun:test";
import { loadConfig } from "../config.js";
import { EndpointStore } from "../store/endpointStore.js";
import { Scorer } from "../store/scorer.js";
import { ProbeScheduler } from "../probe/scheduler.js";
import { Chain, roster } from "./chain.js";
import { fetchConfigSource, parseSource } from "./fetcher.js";
import { ValidatorLimits } from "../forward/validator.js";

const peer = (identity: string, url: string) => ({ identity, connection: { string: url } });
const block = (number: number, ...peerlist: ReturnType<typeof peer>[]) => ({
  number, status: "confirmed", content: { peerlist },
});
const first = peer("0xaa", "https://a.demos.sh");
const second = peer("bb", "https://b.demos.sh");
const extra = "https://extra.example.org";

test("confirmed block quorum follows changes and preserves the last good roster on disagreement", async () => {
  const heads = [block(1, first, second), block(1, first, second), block(1, second)];
  let reads = 0;
  const seeds = heads.map((_, i) => Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname === "/peerlist") {
        return Response.json([...heads[i]!.content.peerlist, peer("dd", "https://observer.demos.sh")]);
      }
      const rpc = await req.json() as any;
      const p = rpc.params[0];
      if (p.message === "getLastBlockNumber") return Response.json({ result: 200, response: heads[i]!.number });
      if (p.message !== "getBlockByNumber" || p.data.blockNumber !== heads[i]!.number) return new Response(null, { status: 400 });
      reads++;
      return Response.json({ result: 200, response: { ...heads[i]!,
        content: { peerlist: heads[i]!.content.peerlist.map(p => p.identity) } } });
    },
  }));
  try {
    const source = parseSource({ bootstrap: seeds.map(s => s.url.origin), extra: [extra], exclude: ["https://b.demos.sh/"] });
    const chain = new Chain(new ValidatorLimits());
    expect((await chain.read(source)).map(ep => ep.url)).toEqual([first.connection.string, extra]);
    await chain.read(source);
    expect(reads).toBe(3);
    const moved = peer("aa", "https://new.demos.sh");
    heads[0] = block(2, moved);
    heads[1] = block(2, first);
    await expect(chain.read(source)).rejects.toThrow("quorum");
    expect(chain.current(source)[0]?.chainKey).toBe("aa");
    heads[1] = block(2, moved);
    expect((await chain.read(source))[0]?.url).toBe(moved.connection.string);
    heads.fill(block(1, first));
    await expect(chain.read(source)).rejects.toThrow("height");
    expect(chain.current(source)[0]?.url).toBe(moved.connection.string);
  } finally { for (const seed of seeds) seed.stop(true); }
});

test("discovery accepts published origins only and skips ambiguous entries", () => {
  const source = parseSource(["https://a.demos.sh"]);
  expect(roster(block(3, first, peer("bc", "http://127.0.0.1"), peer("bd", "file:///tmp")), source))
    .toEqual([{ name: "a.demos.sh", url: first.connection.string, chainKey: "aa", weight: 1, tags: [] }]);
  const other = peer("cc", "https://c.demos.sh");
  expect(roster(block(4, first, peer("aa", second.connection.string), other, other), source)
    .map(e => e.chainKey)).toEqual(["cc"]);
});

test("discovery accepts chain-listed validators on any unprivileged port", () => {
  const source = parseSource(["https://a.demos.sh"]);
  for (const url of ["http://8.8.4.4:53550", "http://8.8.4.4:54550", "http://8.8.4.4:54570", "http://node9.demos.sh:54550"])
    expect(roster(block(3, peer("bc", url)), source).map(e => e.url)).toEqual([url]);
  for (const url of ["http://8.8.4.4", "http://8.8.4.4:22", "http://10.0.0.1:54550", "http://node.example:54550", "http://evildemos.sh:54550", "http://node9.demos.sh:22"])
    expect(() => roster(block(3, peer("bc", url)), source)).toThrow("No usable");
});

test("a replacement validator must handshake with its chain identity and stay within the ping thresholds", () => {
  const cfg = loadConfig([]);
  expect(cfg.forward.strategy).toBe("round_robin");
  const store = new EndpointStore(20, cfg.limits);
  const score = () => new Scorer(cfg).recalculate(store);
  const source = parseSource([first.connection.string]);
  const url = first.connection.string;
  const handshake = (peerIdentity: string) => store.recordHandshake(url, { kind: "handshake", success: true,
    latencyMs: 1, blockNumber: 1, timestamp: Date.now(), failure: "ok", peerIdentity });
  const ping = (reachable: boolean, latencyMs: number) => store.recordPing(url, { kind: "ping", reachable,
    latencyMs, blockNumber: 1, timestamp: Date.now(), failure: reachable ? "ok" : "timeout" });
  store.updateEndpoints(roster(block(1, first), source));
  ping(true, 10);
  handshake("cc");
  score();
  expect(store.getByUrl(url)?.healthy).toBe(false);
  handshake("aa");
  score();
  expect(store.getByUrl(url)?.healthy).toBe(true);
  ping(false, 0);
  ping(true, 1);
  score();
  expect(store.getByUrl(url)?.healthy).toBe(false);
  store.updateEndpoints(roster(block(2, peer("cc", url)), source));
  expect(store.affinity.get("aa")).toBeUndefined();
  handshake("cc");
  ping(true, 600);
  score();
  expect(store.getByUrl(url)?.healthy).toBe(true);
  for (let i = 0; i < 10; i++) ping(true, 20);
  score();
  expect(store.getByUrl(url)?.healthy).toBe(true);
});

test("an immediate handshake after a conflict coalesces and leaves a new owner", async () => {
  const cfg = loadConfig([]);
  const requests: string[] = [];
  const node = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(req.method === "GET" ? new URL(req.url).pathname :
      (await req.json() as { params: [{ message: string }] }).params[0].message);
    return Response.json(req.method === "GET" ? { identity: "0xbb" } : { result: 200, response: 1 });
  } });
  try {
    const store = new EndpointStore(5, cfg.limits);
    const url = node.url.origin;
    store.updateEndpoints(parseSource([url]).bootstrap);
    store.recordPing(url, { kind: "ping", reachable: true, latencyMs: 1, blockNumber: 1, timestamp: Date.now(), failure: "ok" });
    store.affinity.remember("aa", url, true);
    store.setHealth(url, 1, true, false);
    const scheduler = new ProbeScheduler(store, cfg, { info() {}, error() {} });
    const state = store.getByUrl(url)!;
    scheduler.recheck(state);
    scheduler.recheck(state);
    expect(state.healthy).toBe(false);
    for (let i = 0; i < 100 && !state.healthy; i++) await Bun.sleep(5);
    expect(state.healthy).toBe(true);
    expect(requests).toEqual(["/info", "getLastBlockNumber", "getNetworkInfo"]);
    expect(store.affinity.get("aa")).toBeUndefined();
    expect(store.affinity.get("bb")).toBe(url);
  } finally { node.stop(true); }
});

test("URL retirement frees block windows even after more than 1024 replacements", () => {
  const store = new EndpointStore(5, loadConfig([]).limits);
  for (let i = 0; i < 1026; i++) {
    const url = "https://node" + i + ".demos.sh";
    store.updateEndpoints(parseSource([url]).bootstrap);
    store.validatorLimits.take(url, "ip", "confirm")!();
  }
  expect(store.getAll()).toHaveLength(1);
});

test("failed urgent handshakes retry before the ordinary refresh", async () => {
  const cfg = loadConfig([]);
  let attempts = 0;
  const node = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.method === "GET" && ++attempts <= 2) return new Response(null, { status: 503 });
    return Response.json(req.method === "GET" ? { identity: "0xbb" } : { result: 200, response: 1 });
  } });
  const store = new EndpointStore(5, cfg.limits);
  const scheduler = new ProbeScheduler(store, cfg, { info() {}, error() {} });
  try {
    const url = node.url.origin;
    store.updateEndpoints(parseSource([url]).bootstrap);
    store.recordPing(url, { kind: "ping", reachable: true, latencyMs: 1, blockNumber: 1, timestamp: Date.now(), failure: "ok" });
    const state = store.getByUrl(url)!;
    scheduler.recheck(state);
    for (let i = 0; i < 300 && !state.healthy; i++) await Bun.sleep(20);
    expect(attempts).toBe(3);
    expect(state.rechecking).toBe(false);
    expect(state.healthy).toBe(true);
    expect(store.affinity.get("bb")).toBe(url);
  } finally { scheduler.stop(); node.stop(true); }
}, 8000);

test("only independent control evidence reports a shared refusal and the next good probe clears it", async () => {
  const cfg = loadConfig([]);
  let rejectControl = false;
  const node = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (req.method === "GET") return Response.json({ identity: "0xbb" });
    if (rejectControl) return new Response(null, { status: 429 });
    return Response.json({ result: 200, response: 1 });
  } });
  try {
    const store = new EndpointStore(20, cfg.limits);
    const scheduler = new ProbeScheduler(store, cfg, { info() {}, error() {} });
    store.updateEndpoints(parseSource([node.url.origin]).bootstrap);
    const state = store.getAll()[0]!;
    await scheduler.runNow();
    for (let i = 0; i < 10; i++) store.recordPing(node.url.origin, state.lastPing!);
    for (let i = 0; i < 4; i++) store.refused(state, String(i));
    expect(state.healthy).toBe(true);
    expect(state.proxyBlocked).toBe(false);
    rejectControl = true;
    await scheduler.runNow();
    expect(state.proxyBlocked).toBe(true);
    expect(state.healthy).toBe(false);
    rejectControl = false;
    await scheduler.runNow();
    expect(state.proxyBlocked).toBe(false);
    expect(state.healthy).toBe(true);
  } finally { node.stop(true); }
});

test("discovery distinguishes a cold fallback from a retained roster", async () => {
  let available = false;
  const seed = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method === "GET") return available ? Response.json([first]) : new Response(null, { status: 503 });
    const rpc = await req.json() as any;
    const response = rpc.params[0].message === "getLastBlockNumber" ? 1 :
      { number: 1, status: "confirmed", content: { peerlist: ["aa"] } };
    return Response.json({ result: 200, response });
  } });
  const dir = await mkdtemp(tmpdir() + "/omnipoint-");
  try {
    const cfg = loadConfig([]);
    cfg.source.url = dir + "/seed.json";
    await Bun.write(cfg.source.url, JSON.stringify([seed.url.origin]));
    const store = new EndpointStore(5, cfg.limits);
    const scheduler = new ProbeScheduler(store, cfg, { info() {}, error() {} });
    await scheduler.refresh(true);
    expect(store.bootstrapFallback).toBe(true);
    expect(store.getAll()[0]?.endpoint.url).toBe(seed.url.origin);
    available = true;
    await scheduler.refresh(true);
    expect(store.bootstrapFallback).toBe(false);
    expect(store.getAll()[0]?.endpoint.chainKey).toBe("aa");
    expect(store.getSourceError()).toBeNull();
    available = false;
    await scheduler.refresh(true);
    expect(store.bootstrapFallback).toBe(false);
    expect(store.getAll()[0]?.endpoint.url).toBe(first.connection.string);
    expect(store.getSourceError()).toContain("quorum");
  } finally { seed.stop(true); await rm(dir, { recursive: true }); }
});

test("configured remote sources reject redirects before requesting a second URL", async () => {
  let requests = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() {
    requests++;
    return requests === 1 ? new Response(null, { status: 302, headers: { Location: "/other" } })
      : Response.json([]);
  } });
  try {
    await expect(fetchConfigSource(server.url.href)).rejects.toThrow();
    expect(requests).toBe(1);
  } finally { server.stop(true); }
});

test("one roster omission suspends routing without renewing identity-type limits", () => {
  const store = new EndpointStore(5, loadConfig([]).limits);
  const url = "https://a.demos.sh";
  const list = parseSource([url]).bootstrap;
  store.updateEndpoints(list);
  const confirm = () => store.validatorLimits.take(url, "ip", "confirm", undefined, true);
  for (let i = 0; i < 3; i++) confirm()!();
  store.updateEndpoints([]);
  expect(store.getByUrl(url)).toBeUndefined();
  store.updateEndpoints(list);
  expect(store.getByUrl(url)?.healthy).toBe(false);
  expect(confirm()).toBeUndefined();
});

test("a confirmed member can miss one directory vote but a removed key loses its route immediately", async () => {
  let height = 1;
  let directory = [first, second];
  let keys = [first.identity, second.identity];
  const seed = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (req.method === "GET") return Response.json(directory);
    const rpc = await req.json() as any;
    return Response.json({ result: 200, response: rpc.params[0].message === "getLastBlockNumber" ? height :
      { number: height, status: "confirmed", content: { peerlist: keys } } });
  } });
  try {
    const source = parseSource([seed.url.origin]);
    const chain = new Chain(new ValidatorLimits());
    const membership = async () => (await chain.read(source)).map(ep => ep.url);
    expect(await membership()).toHaveLength(2);
    directory = [second];
    height++;
    expect(await membership()).toContain(first.connection.string);
    height++;
    expect(await membership()).toEqual([second.connection.string]);
    directory = [first, second];
    height++;
    expect(await membership()).toHaveLength(2);
    keys = [second.identity];
    directory = [second];
    height++;
    expect(await membership()).toEqual([second.connection.string]);
  } finally { seed.stop(true); }
});
