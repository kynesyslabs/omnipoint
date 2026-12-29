import { readFileSync, existsSync } from "fs";
import { resolve } from "path";
import type { Config, ForwardStrategy } from "./types.js";

import { parseRPList } from "./source/fetcher.js";
import { nodeKey } from "./forward/rpc.js";
import { normalizeIp } from "./forward/client.js";

const DEFAULTS: Config = {
  expectedNodeKeys: {},
  trustForwardedFor: [],
  ownAddresses: [],
  readPool: [],
  l2psSubnets: [],
  tlsnPool: [],
  executePool: [],
  limits: {
    maxBodyBytes: 1048576,
    maxReadBodyBytes: 16384,
    clientReadReplyBps: 4194304,
    globalReadReplyBps: 67108864,
    maxReplyBytes: 8388608,
    maxExecuteReplyBytes: 1048576,
    clientReplyBytes: 37748736,
    globalReplyBytes: 486539264,
    maxClients: 10000,
    clientConcurrency: 8,
    globalConcurrency: 640,
    clientReadRps: 64,
    clientReadBps: 2097152,
    globalReadRps: 500,
    globalReadBps: 33554432,
    clientExecuteRps: 50,
    clientExecuteBps: 1048576,
    globalExecuteRps: 200,
    globalExecuteBps: 16777216,
    affinityTtlSec: 360,
    maxAffinities: 20000,
  },
  source: {
    url: "",
    refreshIntervalSec: 600,
    chain: true,
    targetValidators: 20,
  },
  probe: {
    pingIntervalSec: 2,
    handshakeIntervalSec: 300,
    pingTimeoutMs: 5000,
    handshakeTimeoutMs: 10000,
    windowSize: 20,
    maxBlockLag: 5,
    maxLatencyMs: 500,
    minPingRatio: 0.9,
  },
  forward: {
    strategy: "round_robin",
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

const lists = ["trustForwardedFor", "ownAddresses", "readPool", "executePool", "l2psSubnets", "tlsnPool"] as const;
const limitKeys = Object.keys(DEFAULTS.limits) as (keyof Config["limits"])[];

function envName(key: string) {
  return "OMNIPOINT_" + key.replace(/[A-Z]/g, "_$&").toUpperCase();
}

function fromFlat(flat: Record<string, any>): Partial<Config> {
  const cfg: Partial<Config> = {};
  if (flat.chainId !== undefined) cfg.chainId = flat.chainId;
  if (flat.expectedNodeKeys !== undefined) cfg.expectedNodeKeys = flat.expectedNodeKeys;
  if (flat.limits !== undefined) {
    if (!flat.limits || typeof flat.limits !== "object" || Array.isArray(flat.limits)) {
      throw new Error("Config error: limits must be an object");
    }
    cfg.limits = flat.limits;
  }
  for (const key of lists) {
    if (flat[key] !== undefined) {
      cfg[key] = typeof flat[key] === "string" && flat[key].startsWith("[")
        ? JSON.parse(flat[key]) : flat[key];
    }
  }
  if (flat.source || flat.source_url !== undefined) {
    cfg.source = {
      chain: flat.source?.chain ?? true,
      targetValidators: flat.source?.targetValidators ?? 20,
      url: flat.source?.url ?? flat.source_url ?? "",
      refreshIntervalSec: flat.source?.refreshIntervalSec ?? flat.source_refreshIntervalSec ?? 600,
    };
  }
  if (flat.probe) {
    cfg.probe = {
      pingIntervalSec: flat.probe.pingIntervalSec ?? 2,
      handshakeIntervalSec: flat.probe.handshakeIntervalSec ?? 300,
      pingTimeoutMs: flat.probe.pingTimeoutMs ?? 5000,
      handshakeTimeoutMs: flat.probe.handshakeTimeoutMs ?? 10000,
      windowSize: flat.probe.windowSize ?? 20,
      minPingRatio: flat.probe.minPingRatio ?? 0.9,
      maxLatencyMs: flat.probe.maxLatencyMs ?? 500,
      maxBlockLag: flat.probe.maxBlockLag ?? 5,
    };
  }
  if (flat.forward) {
    cfg.forward = {
      sharedAddress: flat.forward.sharedAddress ?? false,
      sharedAddressUrls: flat.forward.sharedAddressUrls ?? [],
      strategy: (flat.forward.strategy as ForwardStrategy) ?? "round_robin",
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
  for (const key of limitKeys) {
    const value = e[envName(key)];
    if (value !== undefined) {
      cfg.limits ??= {} as Config["limits"];
      cfg.limits[key] = Number(value);
    }
  }
  for (const key of lists) {
    const value = e[envName(key)];
    if (value !== undefined) cfg[key] = value.trim() ? value.split(",").map(v => v.trim()) : [];
  }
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
      pingIntervalSec: Number(e.OMNIPOINT_PING_SEC ?? 2),
      handshakeIntervalSec: Number(e.OMNIPOINT_HANDSHAKE_SEC ?? 300),
      pingTimeoutMs: Number(e.OMNIPOINT_PING_TIMEOUT_MS ?? 5000),
      handshakeTimeoutMs: Number(e.OMNIPOINT_HANDSHAKE_TIMEOUT_MS ?? 10000),
      windowSize: Number(e.OMNIPOINT_WINDOW ?? 20),
      maxBlockLag: Number(e.OMNIPOINT_MAX_BLOCK_LAG ?? 5),
    };
  }
  if (e.OMNIPOINT_STRATEGY || e.OMNIPOINT_MAX_RETRIES || e.OMNIPOINT_ALLOW_STALE) {
    cfg.forward = {
      strategy: (e.OMNIPOINT_STRATEGY as ForwardStrategy) ?? "round_robin",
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
      limits: { ...result.limits, ...p.limits },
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

  for (const key of limitKeys) {
    if (!Number.isSafeInteger(cfg.limits[key]) || cfg.limits[key] <= 0) {
      throw new Error(`Config error: limits.${key} must be a positive integer`);
    }
  }
  if (cfg.chainId !== undefined && (!Number.isSafeInteger(cfg.chainId) || cfg.chainId < 0)) {
    throw new Error("Config error: chainId must be a nonnegative safe integer");
  }
  const refresh = cfg.probe.handshakeIntervalSec + cfg.probe.handshakeTimeoutMs / 1000;
  if (!Number.isFinite(refresh) || refresh <= 0) throw new Error("Invalid handshake timing");
  cfg.limits.affinityTtlSec = Math.max(cfg.limits.affinityTtlSec, Math.ceil(refresh));
  for (const key of lists) {
    if (!Array.isArray(cfg[key]) || cfg[key].some(v => typeof v !== "string" || !v.trim())) {
      throw new Error(`Config error: ${key} must be a list of nonempty strings`);
    }
  }
  const shared = cfg.forward.sharedAddressUrls ?? [];
  if (!Array.isArray(shared) || shared.some(value => typeof value !== "string")) {
    throw new Error("Config error: forward.sharedAddressUrls must be a list of URLs");
  }
  cfg.forward.sharedAddressUrls = parseRPList(shared).map(ep => ep.url);
  const pins = cfg.expectedNodeKeys;
  if (!pins || typeof pins !== "object" || Array.isArray(pins)) {
    throw new Error("Config error: expectedNodeKeys must map endpoint URLs to hex identities");
  }
  const keys = new Set<string>();
  for (const [url, raw] of Object.entries(pins)) {
    const key = nodeKey(raw);
    if (!key || !/^https?:\/\//i.test(url) || !URL.canParse(url) || keys.has(key)) {
      throw new Error("Config error: expectedNodeKeys requires HTTP(S) URLs and unique hex keys");
    }
    keys.add(key);
  }
  cfg.trustForwardedFor = cfg.trustForwardedFor.map(ip => {
    const normalized = normalizeIp(ip);
    if (!normalized) throw new Error(`Config error: invalid trusted proxy ${ip}`);
    return normalized;
  });
  cfg.ownAddresses = cfg.ownAddresses.map(ip => {
    const normalized = normalizeIp(ip);
    if (!normalized) throw new Error(`Config error: invalid own address ${ip}`);
    return normalized;
  });
  if (!cfg.source.url) {
    throw new Error("Config error: source.url is required (set OMNIPOINT_SOURCE_URL or --source-url)");
  }
  if (!Number.isSafeInteger(cfg.source.refreshIntervalSec) || cfg.source.refreshIntervalSec < 1 ||
      !Number.isSafeInteger(cfg.source.targetValidators) || cfg.source.targetValidators! < 1 ||
      cfg.source.targetValidators! > 256 ||
      typeof cfg.source.chain !== "boolean" ||
      (cfg.forward.sharedAddress !== undefined && typeof cfg.forward.sharedAddress !== "boolean") ||
      !Number.isFinite(cfg.probe.maxLatencyMs) || cfg.probe.maxLatencyMs! <= 0 ||
      !Number.isFinite(cfg.probe.minPingRatio) || cfg.probe.minPingRatio! <= 0 || cfg.probe.minPingRatio! > 1)
    throw new Error("Invalid discovery, proxy or probe thresholds");
  if (cfg.probe.windowSize < 1) {
    throw new Error("Config error: probe.windowSize must be >= 1");
  }
  if (!["best", "round_robin", "failover"].includes(cfg.forward.strategy)) {
    throw new Error("Config error: forward.strategy must be best, round_robin, or failover");
  }

  return cfg;
}
