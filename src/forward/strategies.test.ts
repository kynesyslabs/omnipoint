import { expect, test } from "bun:test";
import type { EndpointState } from "../types.js";
import { getStrategy, preferredPool } from "./strategies.js";

const ep = (name: string, score: number, healthy = true): EndpointState => ({
  endpoint: { url: `http://${name}`, name, weight: 1, tags: [] },
  window: { pings: [], handshakes: [] },
  score,
  healthy,
  stale: false,
  lastPing: null,
  lastHandshake: null,
  emaLatencyMs: 0,
});

test("failover walks healthy endpoints by descending score, then gives up", () => {
  const pick = getStrategy("failover");
  const eps = [ep("mid", 0.5), ep("down", 0.99, false), ep("top", 0.9), ep("low", 0.1)];
  expect(pick(eps, false, 0)?.name).toBe("top");
  expect(pick(eps, false, 1)?.name).toBe("mid");
  expect(pick(eps, false, 2)?.name).toBe("low");
  expect(pick(eps, false, 3)).toBeNull();
});

test("per-client and per-class smooth rotation spans 15 and 100 URLs despite interleaving", () => {
  for (const n of [15, 100]) {
    const pool = Array.from({ length: n }, (_, i) => ep(String(i), 0.9));
    const pick = getStrategy("round_robin");
    const counts = new Map<string, Set<string>>();
    for (let turn = 0; turn < n; turn++) {
      for (const client of ["read-a", "execute-a", "read-b", "execute-b"]) {
        const used = counts.get(client) ?? new Set<string>();
        used.add(pick(pool, false, 0, client)!.url);
        counts.set(client, used);
      }
    }
    for (const used of counts.values()) expect(used.size).toBe(n);
  }
  const pick = getStrategy("round_robin");
  const pool = [ep("a", 0.8), ep("b", 0.4), ep("down", 1, false)];
  const turns = Array.from({ length: 60 }, () => pick(pool, false, 0, "a")!.name);
  expect(turns.filter(name => name === "a")).toHaveLength(40);
  expect(turns.filter(name => name === "b")).toHaveLength(20);
});

test("latency preference stays relative until enough absolute candidates qualify", () => {
  const pool = [600, 650, 2000].map(ms => ({ ...ep(String(ms), 1), emaLatencyMs: ms }));
  expect(preferredPool(pool, false, 500, 2)).toEqual(pool.slice(0, 2));
  pool[0]!.emaLatencyMs = 100;
  expect(preferredPool(pool, false, 500, 2)).toHaveLength(2);
  pool[1]!.emaLatencyMs = 200;
  expect(preferredPool(pool, false, 500, 2)).toHaveLength(2);
});
