import { isIP } from "node:net";
import { readBody } from "../forward/proxy.js";
import { nodeKey } from "../forward/rpc.js";
import { nodeFetch, nodeURL } from "../forward/gateway.js";
import type { RPCEndpoint } from "../types.js";
import type { ValidatorLimits } from "../forward/validator.js";
import { cap, type Source } from "./fetcher.js";

// A block is data, never authority to connect to arbitrary DNS names or
// internal services. Operators can explicitly configure other origins.
function publishedUrl(raw: unknown, configured: Set<string>) {
  if (typeof raw !== "string" || raw.length > 512 || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== "/") return;
  const host = url.hostname;
  if (configured.has(url.origin)) return url.origin;
  if (host.endsWith(".demos.sh") && (url.protocol === "https:" ? !url.port : Number(url.port) >= 1024)) return url.origin;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number) as [number, number];
    if (!a || a >= 224 || [10, 127].includes(a) ||
        (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && [0, 168, 88].includes(b)) ||
        (a === 198 && [18, 19, 51].includes(b)) || (a === 203 && b === 0)) return;
    // Validators publish their RPC on any unprivileged port. The roster keeps
    // only keys in the confirmed block, and a probe checks that key first.
    if (url.protocol === "https:" || Number(url.port) >= 1024) return url.origin;
  }
}

// A peer directory describes connections, not membership. Intersect each
// seed's directory with its confirmed block before counting its vote.
export function roster(block: any, source: Source, directory?: unknown) {
  const validators = block?.content?.peerlist;
  if (!Array.isArray(validators) || !validators.length || validators.length > cap)
    throw new Error("Invalid block peerlist");
  const keys = new Set(validators.map(v => nodeKey(typeof v === "string" ? v : v?.identity)).filter(Boolean));
  const peers = directory ?? validators;
  if (!Array.isArray(peers) || peers.length > cap * 4) throw new Error("Invalid peer directory");
  const configured = new Map([...source.bootstrap, ...source.extra].map(ep => [ep.url, ep]));
  const allowed = new Set(configured.keys());
  const members = new Map<string, RPCEndpoint>();
  const origins = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const peer of peers) {
    const key = nodeKey(peer?.identity);
    if (!key || !keys.has(key)) continue;
    const url = publishedUrl(peer?.connection?.string, allowed);
    if (!url || source.exclude.has(url)) continue;
    const prior = members.get(url)?.chainKey;
    if (prior && prior !== key) {
      conflicts.add(prior);
      conflicts.add(key);
    }
    if (origins.has(key) && origins.get(key) !== url) conflicts.add(key);
    origins.set(key, url);
    members.set(url, {
      ...(configured.get(url) ?? { name: url, url, weight: 1, tags: ["chain"] }), chainKey: key,
    });
  }
  const clean = [...members.values()].filter(ep => !conflicts.has(ep.chainKey!));
  if (!clean.length) throw new Error("No usable published RPC URLs");
  return clean.sort((a, b) => a.url.localeCompare(b.url));
}

async function peerDirectory(seed: string) {
  const response = await nodeFetch(seed, nodeURL(seed, "/peerlist"), {
    redirect: "error", signal: AbortSignal.timeout(5000), headers: { "accept-encoding": "identity" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Peer directory HTTP " + response.status);
  }
  const bytes = await readBody(response, 2 * 1024 ** 2, undefined, 5000);
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function mergeRoster(source: Source, members?: RPCEndpoint[]) {
  const combined = new Map((members ?? source.bootstrap).map(ep => [ep.url, ep]));
  for (const ep of source.extra) {
    const chainKey = combined.get(ep.url)?.chainKey;
    combined.set(ep.url, { ...ep, chainKey });
  }
  for (const url of source.exclude) combined.delete(url);
  if (combined.size > cap) throw new Error("Too many RPC URLs");
  return [...combined.values()];
}

async function call(url: string, message: string, data: object, limits: ValidatorLimits) {
  if (!limits.control(url)) throw new Error("Discovery POST quota exhausted");
  const response = await nodeFetch(url, new URL(url), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "content-type": "application/json", "accept-encoding": "identity" },
    body: JSON.stringify({ method: "nodeCall", params: [{ type: "nodeCall", message, data,
      sender: null, receiver: null, timestamp: null, extra: "" }] }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Bootstrap HTTP " + response.status);
  }
  const bytes = await readBody(response, message === "getLastBlockNumber" ? 65536 : 8 * 1024 ** 2, undefined, 5000);
  const rpc = JSON.parse(new TextDecoder().decode(bytes));
  if (rpc.result !== 200 || rpc.error) throw new Error("Unsuccessful chain read");
  return rpc.response;
}

export class Chain {
  private height = -1;
  private members?: RPCEndpoint[];
  private previousVote: RPCEndpoint[] = [];
  private offset = 0;
  constructor(private limits: ValidatorLimits) {}

  get fallback() { return !this.members; }

  current(source: Source) { return mergeRoster(source, this.members); }

  async read(source: Source, force = false) {
    const urls = [...new Set(source.bootstrap.map(ep => ep.url))];
    if (!urls.length) throw new Error("Missing chain bootstrap URL");
    const start = this.offset++ % urls.length;
    const voters = [...urls.slice(start), ...urls.slice(0, start)].slice(0, 3);
    const quorum = Math.floor(voters.length / 2) + 1;
    const tips = await Promise.all(voters.map(url =>
      call(url, "getLastBlockNumber", {}, this.limits).catch(() => null)));
    const heights = tips.filter(h => Number.isSafeInteger(h) && h >= 0).sort((a, b) => b - a);
    const height = heights[quorum - 1];
    if (height === undefined || height < this.height) throw new Error("No current chain height quorum");
    if (!force && height === this.height) return this.current(source);
    const claimed = new Set<string>();
    const votes = await Promise.all(voters.map(async (url, i) => {
      if (!Number.isSafeInteger(tips[i]) || tips[i] < height) return;
      const block = await call(url, "getBlockByNumber", { blockNumber: height }, this.limits);
      if (block?.number !== height || block.status !== "confirmed") return;
      const directory = block.content?.peerlist?.some?.((entry: unknown) => typeof entry === "string")
        ? await peerDirectory(url) : undefined;
      const entries = roster(block, source, directory);
      // A missing directory record is different from a membership change.
      // Do not carry a previous route across an explicit conflicting claim.
      const members = new Set<string>();
      if (Array.isArray(directory)) {
        for (const raw of block.content.peerlist) {
          const key = nodeKey(typeof raw === "string" ? raw : raw?.identity);
          if (key) members.add(key);
        }
        for (const peer of directory) {
          const key = nodeKey(peer?.identity);
          if (key) claimed.add(key);
          const raw = peer?.connection?.string;
          if (typeof raw === "string" && raw.length <= 512 && URL.canParse(raw)) claimed.add(new URL(raw).origin);
        }
      }
      return { entries, members };
    }).map(v => v.catch(() => undefined)));
    // A missing or malformed peer must not veto unrelated validators.
    const tally = new Map<string, { endpoint: RPCEndpoint; count: number }>();
    for (const vote of votes) {
      for (const endpoint of vote?.entries ?? []) {
        claimed.add(endpoint.chainKey!);
        claimed.add(endpoint.url);
        const id = endpoint.chainKey + " " + endpoint.url;
        const entry = tally.get(id) ?? { endpoint, count: 0 };
        entry.count++;
        tally.set(id, entry);
      }
    }
    const winner = [...tally.values()].filter(v => v.count >= quorum)
      .map(v => v.endpoint).sort((a, b) => a.url.localeCompare(b.url));
    if (!winner.length) throw new Error("No confirmed validator roster quorum");
    // Only the previous quorum vote can bridge a single directory gap.
    // Never extend a carried entry or bypass an operator exclusion.
    const configured = new Set([...source.bootstrap, ...source.extra].map(ep => ep.url));
    const retained = this.previousVote.filter(ep =>
      !claimed.has(ep.chainKey!) && !claimed.has(ep.url) && !source.exclude.has(ep.url) &&
      publishedUrl(ep.url, configured) === ep.url &&
      votes.filter(v => v?.members.has(ep.chainKey!)).length >= quorum);
    const members = winner.length + retained.length + source.extra.length <= cap
      ? [...winner, ...retained] : winner;
    const next = mergeRoster(source, members);
    this.previousVote = winner;
    this.members = members;
    this.height = height;
    return next;
  }
}
