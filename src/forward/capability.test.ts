import { afterEach, expect, test } from "bun:test";
import { loadConfig } from "../config.js";
import { ProbeScheduler } from "../probe/scheduler.js";
import { createServer } from "../server/http.js";
import { EndpointStore } from "../store/endpointStore.js";
import { Scorer } from "../store/scorer.js";

const SUBNET = "demos_mainnet";
const quiet = () => {};
const logger = { info: quiet, warn: quiet, error: quiet, debug: quiet };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const stop of cleanup.splice(0)) stop(); });

// Four real HTTP nodes, probed by the real handshake: "a" and "b" are subnet
// members, "a" also has a public relay.
async function mixed() {
  const members = new Set(["a", "b"]);
  const silent = new Set<string>();
  const hits: string[] = [];
  const cfg = loadConfig([]);
  cfg.server = { host: "127.0.0.1", port: 0 };
  cfg.l2psSubnets = [SUBNET];
  cfg.tlsnPool = ["a"];
  cfg.source.targetValidators = 4;
  const store = new EndpointStore(5, cfg.limits);
  store.updateEndpoints(["a", "b", "c", "d"].map((name, i) => {
    const node = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === "/info") return Response.json({ identity: String(i).repeat(64) });
      if (req.method === "GET") { hits.push(name + path); return Response.json({ node: name }); }
      const body = await req.json() as any;
      const { message, data } = body.params[0];
      if (message === "getL2PSParticipationById" && !data.user) {
        return silent.has(name) ? new Response(null, { status: 500 })
          : Response.json({ result: 200, response: { participating: members.has(name), l2psUid: data.l2psUid } });
      }
      if (message === "getLastBlockNumber") return Response.json({ result: 200, response: 9 });
      if (message === "getNetworkInfo") return Response.json({ result: 200, response: {} });
      hits.push(name + ":" + (message ?? body.method));
      return Response.json({ result: 200, response: name });
    } });
    cleanup.push(() => node.stop(true));
    return { name, url: node.url.origin, tags: [], weight: 1 };
  }));
  const scheduler = new ProbeScheduler(store, cfg, logger);
  const probe = async () => {
    await scheduler.runNow();
    for (const s of store.getAll()) store.setHealth(s.endpoint.url, 1, true, false);
  };
  await probe();
  const { server } = createServer(cfg, store, scheduler, new Scorer(cfg), logger);
  cleanup.push(() => server.stop(true), () => scheduler.stop());
  const post = (body: unknown) => fetch(server.url + "rpc/", { method: "POST", body: JSON.stringify(body) });
  const read = (message: string, data: object = {}) => post({ method: "nodeCall", params: [{ message, data }] });
  const served = async (send: () => Promise<Response>, times = 12) => {
    hits.length = 0;
    for (let i = 0; i < times; i++) await (await send()).text();
    return [...new Set(hits.map(h => h[0]!))].sort().join("");
  };
  const health = async () => (await fetch(server.url + "health")).json() as Promise<{ degraded: boolean }>;
  return { members, silent, store, probe, post, read, served, health, url: server.url };
}

const l2psTx = (l2ps_uid: string) => ({ method: "execute", params: [{ type: "execute", extra: "confirmTx",
  data: { hash: "ab".repeat(32), content: { type: "l2psEncryptedTx", data: ["l2psEncryptedTx", { l2ps_uid }] } } }] });

test("subnet calls reach members only, everything else reaches every node", async () => {
  const net = await mixed();
  expect(await net.served(() => net.post(l2psTx(SUBNET)))).toBe("ab");
  expect(await net.served(() => net.read("getL2PSTransactions", { l2psUid: SUBNET }))).toBe("ab");
  expect(await net.served(() => net.read("getL2PSParticipationById", { l2psUid: SUBNET, user: true }))).toBe("ab");
  expect(await net.served(() => net.read("getLastBlockHash"))).toBe("abcd");
  expect(await net.served(() => net.read("getL2PSNonce", { l2psUid: SUBNET }))).toBe("abcd");
  // Not configured here: the node's own answer is passed on.
  expect(await net.served(() => net.post(l2psTx("other")))).toBe("abcd");
});

test("relay calls and the key the SDK picks a relay node by come from the pool", async () => {
  const net = await mixed();
  expect(await net.served(() => fetch(net.url + "rpc/publickey"))).toBe("a");
  expect(await net.served(() => net.read("requestTLSNproxy"))).toBe("a");
  expect(await net.served(() => fetch(net.url + "rpc/version"))).toBe("abcd");
});

test("membership follows the handshake and a missing answer keeps the last one", async () => {
  const net = await mixed();
  net.members.add("c");
  net.members.delete("a");
  net.silent.add("b");
  await net.probe();
  expect(await net.served(() => net.post(l2psTx(SUBNET)))).toBe("bc");
});

test("without an available member a subnet call is refused and health is degraded", async () => {
  const net = await mixed();
  net.members.clear();
  await net.probe();
  const reply = await net.post(l2psTx(SUBNET));
  expect(reply.status).toBe(503);
  expect(await reply.text()).toContain("member of this L2PS subnet");
  expect((await net.health()).degraded).toBe(true);
  expect(await net.served(() => net.read("getLastBlockHash"))).toBe("abcd");
});
