import type { Config } from "../types.js";
import { EndpointStore } from "../store/endpointStore.js";
import { ProbeScheduler } from "../probe/scheduler.js";
import { Scorer } from "../store/scorer.js";
import { createServer } from "../server/http.js";
import { fetchSource } from "../source/fetcher.js";
import { pingEndpoint } from "../probe/pinger.js";
import { handshakeEndpoint } from "../probe/handshaker.js";
import { bestStrategy } from "../forward/strategies.js";

function makeLogger(level: string) {
  const levels = { debug: 0, info: 1, warn: 2, error: 3 };
  const current = levels[level as keyof typeof levels] ?? 1;
  return {
    debug: (msg: string) => { if (current <= 0) console.log(JSON.stringify({ level: "debug", message: msg, time: new Date().toISOString() })); },
    info: (msg: string) => { if (current <= 1) console.log(JSON.stringify({ level: "info", message: msg, time: new Date().toISOString() })); },
    warn: (msg: string) => { if (current <= 2) console.log(JSON.stringify({ level: "warn", message: msg, time: new Date().toISOString() })); },
    error: (msg: string) => { if (current <= 3) console.log(JSON.stringify({ level: "error", message: msg, time: new Date().toISOString() })); },
  };
}

export async function serveCommand(config: Config) {
  const logger = makeLogger(config.logLevel);
  const store = new EndpointStore(config.probe.windowSize);
  const scheduler = new ProbeScheduler(store, config, logger);
  const scorer = new Scorer(config);

  // Initial fetch
  try {
    const endpoints = await fetchSource(config.source.url);
    store.updateEndpoints(endpoints);
    logger.info(`Loaded ${endpoints.length} endpoints from ${config.source.url}`);
  } catch (err: any) {
    logger.error(`Initial source fetch failed: ${err.message}`);
    store.setSourceError(err.message);
  }

  // Periodic source refresh
  let sourceTimer: ReturnType<typeof setInterval> | null = null;
  async function refreshSource() {
    try {
      const endpoints = await fetchSource(config.source.url);
      store.updateEndpoints(endpoints);
      store.setSourceError(null);
      logger.info(`Refreshed source: ${endpoints.length} endpoints`);
    } catch (err: any) {
      logger.error(`Source refresh failed: ${err.message}`);
      store.setSourceError(err.message);
    }
  }
  sourceTimer = setInterval(refreshSource, config.source.refreshIntervalSec * 1000);

  // Periodic scoring
  const scoreTimer = setInterval(() => scorer.recalculate(store), 5000);

  // Start probing
  scheduler.start();
  // Immediate first cycle so endpoints aren't stale on startup
  scheduler.runNow().catch((err) => logger.error(`Initial probe failed: ${err.message}`));

  // Snapshot persistence
  let snapshotTimer: ReturnType<typeof setInterval> | null = null;
  if (config.persist.snapshotPath) {
    const { writeFileSync } = await import("fs");
    snapshotTimer = setInterval(() => {
      try {
        writeFileSync(config.persist.snapshotPath!, JSON.stringify(store.snapshot(), null, 2));
      } catch (err: any) {
        logger.error(`Snapshot failed: ${err.message}`);
      }
    }, 30000);
  }

  const { server } = createServer(config, store, scheduler, scorer, logger);
  logger.info(`MetaRPC listening on http://${config.server.host}:${config.server.port}`);

  // Restore snapshot on startup if present
  if (config.persist.snapshotPath) {
    const { existsSync, readFileSync } = await import("fs");
    if (existsSync(config.persist.snapshotPath)) {
      try {
        const snap = JSON.parse(readFileSync(config.persist.snapshotPath, "utf-8"));
        store.restore(snap);
        logger.info("Restored snapshot from disk");
      } catch (err: any) {
        logger.error(`Restore failed: ${err.message}`);
      }
    }
  }

  // Keep process alive
  await new Promise(() => {});
}

function formatTable(rows: string[][]): string {
  if (rows.length === 0) return "";
  const first = rows[0];
  if (!first) return "";
  const colCount = first.length;
  const widths = Array(colCount).fill(0);
  for (const row of rows) {
    for (let i = 0; i < colCount; i++) {
      widths[i] = Math.max(widths[i], (row[i] ?? "").length);
    }
  }
  return rows
    .map((row) => row.map((cell, i) => (cell ?? "").padEnd(widths[i])).join("  "))
    .join("\n");
}

export async function probeCommand(config: Config) {
  const logger = makeLogger(config.logLevel);
  const store = new EndpointStore(config.probe.windowSize);

  try {
    const endpoints = await fetchSource(config.source.url);
    store.updateEndpoints(endpoints);
  } catch (err: any) {
    console.error("Failed to fetch source:", err.message);
    process.exit(1);
  }

  const states = store.getAll();
  await Promise.all(
    states.map(async (state) => {
      const ping = await pingEndpoint(state.endpoint.url, config.probe.pingTimeoutMs);
      store.recordPing(state.endpoint.url, ping);
      const hs = await handshakeEndpoint(state.endpoint.url, config.probe.handshakeTimeoutMs);
      store.recordHandshake(state.endpoint.url, hs);
    })
  );

  const scorer = new Scorer(config);
  scorer.recalculate(store);

  const headers = ["name", "url", "ping", "handshake", "latency", "score", "healthy"];
  const rows = [headers];
  for (const s of store.getAll()) {
    rows.push([
      s.endpoint.name,
      s.endpoint.url,
      s.lastPing?.reachable ? "ok" : "fail",
      s.lastHandshake?.success ? "ok" : "fail",
      String(Math.round(s.emaLatencyMs)),
      s.score.toFixed(3),
      s.healthy ? "yes" : "no",
    ]);
  }
  console.log(formatTable(rows));
}

export async function listCommand(config: Config) {
  try {
    const endpoints = await fetchSource(config.source.url);
    for (const ep of endpoints) {
      console.log(`${ep.name}\t${ep.url}\tweight=${ep.weight}\ttags=[${ep.tags.join(",")}]`);
    }
  } catch (err: any) {
    console.error("Failed to fetch source:", err.message);
    process.exit(1);
  }
}

export async function watchCommand(config: Config) {
  const logger = makeLogger(config.logLevel);
  const store = new EndpointStore(config.probe.windowSize);
  const scheduler = new ProbeScheduler(store, config, logger);
  const scorer = new Scorer(config);

  try {
    const endpoints = await fetchSource(config.source.url);
    store.updateEndpoints(endpoints);
  } catch (err: any) {
    console.error("Failed to fetch source:", err.message);
    process.exit(1);
  }

  scheduler.start();

  const draw = () => {
    scorer.recalculate(store);
    const states = store.getAll();
    const headers = ["name", "url", "ping", "handshake", "latency", "score", "healthy", "stale"];
    const rows = [headers];
    for (const s of states) {
      rows.push([
        s.endpoint.name,
        s.endpoint.url.length > 40 ? s.endpoint.url.slice(0, 37) + "..." : s.endpoint.url,
        s.lastPing?.reachable ? "ok" : "fail",
        s.lastHandshake?.success ? "ok" : "fail",
        String(Math.round(s.emaLatencyMs)),
        s.score.toFixed(3),
        s.healthy ? "yes" : "no",
        s.stale ? "yes" : "no",
      ]);
    }
    console.clear();
    console.log("MetaRPC Watch — Ctrl+C to exit\n");
    console.log(formatTable(rows));
  };

  const timer = setInterval(draw, 2000);
  draw();

  process.on("SIGINT", () => {
    clearInterval(timer);
    scheduler.stop();
    console.log("\nExiting...");
    process.exit(0);
  });

  await new Promise(() => {});
}

export async function bestCommand(config: Config) {
  const store = new EndpointStore(config.probe.windowSize);

  try {
    const endpoints = await fetchSource(config.source.url);
    store.updateEndpoints(endpoints);
  } catch (err: any) {
    console.error("Failed to fetch source:", err.message);
    process.exit(1);
  }

  await Promise.all(
    store.getAll().map(async (state) => {
      const ping = await pingEndpoint(state.endpoint.url, config.probe.pingTimeoutMs);
      store.recordPing(state.endpoint.url, ping);
      const hs = await handshakeEndpoint(state.endpoint.url, config.probe.handshakeTimeoutMs);
      store.recordHandshake(state.endpoint.url, hs);
    })
  );

  const scorer = new Scorer(config);
  scorer.recalculate(store);

  const ep = bestStrategy(store.getAll(), config.forward.allowStale);
  if (ep) {
    console.log(ep.url);
  } else {
    console.error("No healthy endpoint found");
    process.exit(1);
  }
}
