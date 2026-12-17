// Run the proxy in isolation so the client's GC, socket queues and mock
// validator delays do not contribute to the proxy's RSS or timer sample.
import { readFileSync } from "node:fs";
import { loadConfig } from "../src/config.js";
import { EndpointStore } from "../src/store/endpointStore.js";
import { ProbeScheduler } from "../src/probe/scheduler.js";
import { Scorer } from "../src/store/scorer.js";
import { createServer } from "../src/server/http.js";

// Namespace totals are observational only. They never affect admission.
function tcpOrphans() {
  if (process.platform !== "linux") return;
  try {
    const data = readFileSync("/proc/net/sockstat", "utf8");
    const count = /^TCP:.*? orphan (\d+)/m.exec(data);
    if (count) return Number(count[1]);
  } catch { /* optional Linux observation */ }
}

const cfg = loadConfig([]);
cfg.server = { host: "127.0.0.1", port: 0 };
cfg.trustForwardedFor = [cfg.server.host];
const store = new EndpointStore(5, cfg.limits);
const endpoints = process.argv.slice(2).map((url, i) => ({ url, name: String(i), weight: 1, tags: [] }));
store.updateEndpoints(endpoints);

const quiet = () => {};
const logger = { info: quiet, warn: quiet, error: quiet, debug: quiet };
const probes = new ProbeScheduler(store, cfg, logger);
await probes.runNow();
new Scorer(cfg).recalculate(store);
probes.start();
const created = createServer(cfg, store, probes, new Scorer(cfg), logger);
const server = created.server;
// Peak broadcast-lane occupancy (-1 on builds without the counter).
const laneNow = () => (created as { limiter?: { broadcastLane?: number } }).limiter?.broadcastLane ?? -1;
let orphans = 0;
let last = performance.now(), lag = 0, rss = 0, lane1 = laneNow();
setInterval(() => {
  const now = performance.now();
  lag = Math.max(lag, now - last - 5);
  last = now;
  lane1 = Math.max(lane1, laneNow());
}, 5);
setInterval(() => { orphans = Math.max(orphans, tcpOrphans() ?? 0); rss = Math.max(rss, process.memoryUsage.rss()); }, 100);
process.on("message", cmd => {
  if (cmd === "stats") process.send!({ lag, orphans, rss: rss / 1024 ** 2, lane1 });
});
process.send!(server.url.origin);
