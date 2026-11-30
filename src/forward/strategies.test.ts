import { expect, test } from "bun:test";
import type { EndpointState } from "../types.js";
import { getStrategy } from "./strategies.js";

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
