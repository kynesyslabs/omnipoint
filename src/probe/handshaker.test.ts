import { expect, test } from "bun:test";
import { loadConfig } from "../config.js";
import { agreedNetworkInfo } from "../forward/validator.js";
import { EndpointStore } from "../store/endpointStore.js";
import { ProbeScheduler } from "./scheduler.js";

test("handshakes refresh signing rules by healthy majority and ignore invalid answers", async () => {
  const cfg = loadConfig([]);
  const store = new EndpointStore(5, cfg.limits);
  const scheduler = new ProbeScheduler(store, cfg, { info() {}, error() {} });
  const reply = (chainId: number, active: boolean) => ({ chainId, forks: {
    signatureDomain: { activated: active }, nonceEnforcement: { activated: active },
  } });
  const answers: unknown[] = [reply(42, true), reply(42, true), reply(7, false)];
  let calls = 0;
  const nodes = answers.map((_, i) => Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.method === "GET") return Response.json({ identity: "aa" + i });
      const { params } = await req.json() as { params: { message: string }[] };
      if (params[0]?.message === "getNetworkInfo") {
        calls++;
        return Response.json({ result: 200, response: answers[i] });
      }
      return Response.json({ result: 200, response: 30 });
    },
  }));
  try {
    store.updateEndpoints(nodes.map((n, i) => ({ url: n.url.origin, name: String(i), weight: 1, tags: [] })));
    const info = () => agreedNetworkInfo(store.getAll());
    await scheduler.runNow();
    expect(calls).toBe(3);
    expect(info()).toEqual({ chainId: 42, signatureDomain: true, nonceEnforcement: true });
    store.setHealth(nodes[0]!.url.origin, 0, false, false);
    expect(info()).toBeUndefined();
    store.setHealth(nodes[2]!.url.origin, 1, true, true);
    expect(info()?.chainId).toBe(42);
    answers[1] = { chainId: 42, forks: { signatureDomain: { activated: "true" } } };
    await scheduler.runNow();
    expect(calls).toBe(6);
    expect(store.getAll().every(state => state.healthy)).toBe(true);
    expect(info()).toBeUndefined();
    answers[0] = reply(7, false);
    await scheduler.runNow();
    expect(info()).toEqual({ chainId: 7, signatureDomain: false, nonceEnforcement: false });
  } finally {
    scheduler.stop();
    for (const node of nodes) node.stop(true);
  }
});
