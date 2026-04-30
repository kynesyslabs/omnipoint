import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import type { Config, ForwardStrategy } from "./types.js";

const DEFAULTS: Config = {
  source: {
    url: "",
    refreshIntervalSec: 600,
  },
  probe: {
    pingIntervalSec: 60,
    handshakeIntervalSec: 300,
    pingTimeoutMs: 5000,
    handshakeTimeoutMs: 10000,
    windowSize: 20,
    maxBlockLag: 5,
  },
  forward: {
    strategy: "best",
    maxRetries: 2,
    allowStale: false,
  },
  server: {
    port: 8080,
    host: "0.0.0.0",
  },
  auth: {
    refreshToken: null,
  },
  persist: {
    snapshotPath: null,
  },
  logLevel: "info",
};

function loadConfigFile(path: string): Partial<Config> {
  if (!existsSync(path)) return {};
  const raw = readFileSync(path, "utf-8");
  if (path.endsWith(".toml")) {
    // Minimal TOML parser for flat tables only
    const result: Record<string, any> = {};
    let currentTable = "";
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const tableMatch = trimmed.match(/^\[(.+?)\]$/);
      if (tableMatch && tableMatch[1]) {
        currentTable = tableMatch[1];
        continue;
      }
      const kvMatch = trimmed.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
      if (kvMatch && kvMatch[1] && kvMatch[2]) {
        const key = kvMatch[1];
        let value: any = kvMatch[2].trim();
        if (value === "true") value = true;
        else if (value === "false") value = false;
        else if (/^-?\d+$/.test(value)) value = Number(value);
        else if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
        else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
        if (currentTable) {
          result[currentTable] = result[currentTable] || {};
          result[currentTable][key] = value;
        } else {
          result[key] = value;
        }
      }
    }
    return fromFlat(result);
  }
  return fromFlat(JSON.parse(raw));
}

function fromFlat(flat: Record<string, any>): Partial<Config> {
  const cfg: Partial<Config> = {};
  if (flat.source || flat.source_url !== undefined) {
    cfg.source = {
      url: flat.source?.url ?? flat.source_url ?? "",
      refreshIntervalSec: flat.source?.refreshIntervalSec ?? flat.source_refreshIntervalSec ?? 600,
    };
  }
  if (flat.probe) {
    cfg.probe = {
      pingIntervalSec: flat.probe.pingIntervalSec ?? 60,
      handshakeIntervalSec: flat.probe.handshakeIntervalSec ?? 300,
      pingTimeoutMs: flat.probe.pingTimeoutMs ?? 5000,
      handshakeTimeoutMs: flat.probe.handshakeTimeoutMs ?? 10000,
      windowSize: flat.probe.windowSize ?? 20,
      maxBlockLag: flat.probe.maxBlockLag ?? 5,
    };
  }
  if (flat.forward) {
    cfg.forward = {
      strategy: (flat.forward.strategy as ForwardStrategy) ?? "best",
      maxRetries: flat.forward.maxRetries ?? 2,
      allowStale: flat.forward.allowStale ?? false,
    };
  }
  if (flat.server || flat.port !== undefined) {
    cfg.server = {
      port: Number(flat.server?.port ?? flat.port ?? 8080),
      host: flat.server?.host ?? flat.host ?? "0.0.0.0",
    };
  }
  if (flat.auth || flat.refreshToken !== undefined) {
    cfg.auth = {
      refreshToken: flat.auth?.refreshToken ?? flat.refreshToken ?? null,
    };
  }
  if (flat.persist || flat.snapshotPath !== undefined) {
    cfg.persist = {
      snapshotPath: flat.persist?.snapshotPath ?? flat.snapshotPath ?? null,
    };
  }
  if (flat.logLevel !== undefined) cfg.logLevel = flat.logLevel;
  return cfg;
}

function fromEnv(): Partial<Config> {
  const e = process.env;
  const cfg: Partial<Config> = {};
  if (e.OMNIPOINT_SOURCE_URL) {
    cfg.source = { url: e.OMNIPOINT_SOURCE_URL, refreshIntervalSec: Number(e.OMNIPOINT_SOURCE_REFRESH_SEC ?? 600) };
  } else if (e.OMNIPOINT_SOURCE_REFRESH_SEC) {
    cfg.source = { url: "", refreshIntervalSec: Number(e.OMNIPOINT_SOURCE_REFRESH_SEC) };
  }
  if (
    e.OMNIPOINT_PING_SEC ||
    e.OMNIPOINT_HANDSHAKE_SEC ||
    e.OMNIPOINT_PING_TIMEOUT_MS ||
    e.OMNIPOINT_HANDSHAKE_TIMEOUT_MS ||
    e.OMNIPOINT_WINDOW ||
    e.OMNIPOINT_MAX_BLOCK_LAG
  ) {
    cfg.probe = {
      pingIntervalSec: Number(e.OMNIPOINT_PING_SEC ?? 60),
      handshakeIntervalSec: Number(e.OMNIPOINT_HANDSHAKE_SEC ?? 300),
      pingTimeoutMs: Number(e.OMNIPOINT_PING_TIMEOUT_MS ?? 5000),
      handshakeTimeoutMs: Number(e.OMNIPOINT_HANDSHAKE_TIMEOUT_MS ?? 10000),
      windowSize: Number(e.OMNIPOINT_WINDOW ?? 20),
      maxBlockLag: Number(e.OMNIPOINT_MAX_BLOCK_LAG ?? 5),
    };
  }
  if (e.OMNIPOINT_STRATEGY || e.OMNIPOINT_MAX_RETRIES || e.OMNIPOINT_ALLOW_STALE) {
    cfg.forward = {
      strategy: (e.OMNIPOINT_STRATEGY as ForwardStrategy) ?? "best",
      maxRetries: Number(e.OMNIPOINT_MAX_RETRIES ?? 2),
      allowStale: e.OMNIPOINT_ALLOW_STALE === "true",
    };
  }
  if (e.PORT || e.HOST) {
    cfg.server = { port: Number(e.PORT ?? 8080), host: e.HOST ?? "0.0.0.0" };
  }
  if (e.OMNIPOINT_REFRESH_TOKEN) {
    cfg.auth = { refreshToken: e.OMNIPOINT_REFRESH_TOKEN };
  }
  if (e.OMNIPOINT_SNAPSHOT) {
    cfg.persist = { snapshotPath: e.OMNIPOINT_SNAPSHOT };
  }
  if (e.LOG_LEVEL) cfg.logLevel = e.LOG_LEVEL;
  return cfg;
}

function fromCliArgs(argv: string[]): Partial<Config> {
  const cfg: Partial<Config> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--config" && argv[i + 1]) {
      // handled separately
      i++;
      continue;
    }
    if (arg === "--source-url" && argv[i + 1]) {
      cfg.source = { url: argv[i + 1]!, refreshIntervalSec: cfg.source?.refreshIntervalSec ?? 600 };
      i++;
    }
    if (arg === "--port" && argv[i + 1]) {
      cfg.server = { port: Number(argv[i + 1]), host: cfg.server?.host ?? "0.0.0.0" };
      i++;
    }
    if (arg === "--host" && argv[i + 1]) {
      cfg.server = { port: cfg.server?.port ?? 8080, host: argv[i + 1]! };
      i++;
    }
    if (arg === "--strategy" && argv[i + 1]) {
      cfg.forward = {
        strategy: argv[i + 1] as ForwardStrategy,
        maxRetries: cfg.forward?.maxRetries ?? 2,
        allowStale: cfg.forward?.allowStale ?? false,
      };
      i++;
    }
    if (arg === "--snapshot" && argv[i + 1]) {
      cfg.persist = { snapshotPath: argv[i + 1]! };
      i++;
    }
  }
  return cfg;
}

function merge(base: Config, ...partials: Partial<Config>[]): Config {
  let result = structuredClone(base);
  for (const p of partials) {
    result = {
      ...result,
      ...p,
      source: { ...result.source, ...p.source },
      probe: { ...result.probe, ...p.probe },
      forward: { ...result.forward, ...p.forward },
      server: { ...result.server, ...p.server },
      auth: { ...result.auth, ...p.auth },
      persist: { ...result.persist, ...p.persist },
    };
  }
  return result;
}

export function loadConfig(argv: string[] = process.argv.slice(2)): Config {
  let configPath = "omnipoint.config.json";
  const configIdx = argv.indexOf("--config");
  if (configIdx !== -1 && argv[configIdx + 1]) {
    configPath = argv[configIdx + 1]!;
  }

  const fileCfg = loadConfigFile(resolve(configPath));
  const envCfg = fromEnv();
  const cliCfg = fromCliArgs(argv);

  const cfg = merge(DEFAULTS, fileCfg, envCfg, cliCfg);

  if (!cfg.source.url) {
    throw new Error("Config error: source.url is required (set OMNIPOINT_SOURCE_URL or --source-url)");
  }
  if (cfg.probe.windowSize < 1) {
    throw new Error("Config error: probe.windowSize must be >= 1");
  }
  if (!["best", "round_robin", "failover"].includes(cfg.forward.strategy)) {
    throw new Error("Config error: forward.strategy must be best, round_robin, or failover");
  }

  return cfg;
}
