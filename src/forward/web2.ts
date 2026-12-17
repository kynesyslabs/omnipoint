import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { normalizeIp } from "./client.js";
import { Ready } from "./ready.js";

// Defence in depth for the node's DAHR relay. A web2Request transaction or
// a DemosWork web2 step makes a validator fetch the URL it names. Refuse
// targets that are a validator, this instance, or a private, loopback or
// link-local address, before anything is forwarded.

export type Lookup = (host: string) => Promise<string[]>;
// "blocked": a forbidden target. "unresolved": a client-named host without
// an answer in time. "busy": no lookup place within the budget. "hosts": too
// many distinct hosts. "roster": a validator name has never resolved, so the
// forbidden set is unknown and every target is refused (fail closed).
export type Verdict = "blocked" | "unresolved" | "busy" | "hosts" | "roster" | undefined;

export const MAX_WEB2_HOSTS = 8;
// Client-named lookups share one pool, like execute positions: a client
// holds at most 2 and a network 4, and the last quarter is kept for
// networks holding none. A request waits for a place within its 2 s budget.
export const LOOKUP_POOL = 32;
const PER_CLIENT = 2;
const PER_NETWORK = 4;
const RESERVE = LOOKUP_POOL / 4;
// Waiting places: 128 in all, 4 per client and 8 per network.
const WAITERS = 128;
const BUDGET_MS = 2000;
// A lookup that has not answered in 2 s counts as slow. Its place stays
// held while the resolver may still be working, at most 10 s.
const LOOKUP_MS = 2000;
const HOLD_MS = 10000;
const TTL_MS = 30000;
const RETRY_MS = 5000;
const CACHE = 1024;
const HISTORY_LIMIT = 8192;

const defaultLookup: Lookup = host =>
  dnsLookup(host, { all: true, verbatim: true }).then(list => list.map(a => a.address));

// Decode only what SDK 2.11.6 builds: a web2Request transaction puts
// ["web2Request", { message: { web2Request: { raw: { url }, result: { targetUrl } } } }]
// in content.data, prepareDemosWorkPayload puts ["demoswork", { steps }] with
// web2 steps { context: "web2", content: { raw: { url } } }. A confirm
// carries the transaction itself, a broadcast its validity data.
export function web2Targets(data: unknown): string[] | undefined {
  const d = data as any;
  const urls: string[] = [];
  const append = (object: any, field: "url" | "targetUrl") => {
    if (object == null || !Object.hasOwn(object, field)) return true;
    if (typeof object[field] !== "string") return false;
    urls.push(object[field]);
    return true;
  };
  for (const tx of new Set([d, d?.data?.transaction, d?.response?.data?.transaction])) {
    const content = tx?.content?.data;
    if (!Array.isArray(content) || content.length < 2) continue;
    const payload = content[1];
    if (content[0] === "web2Request") {
      const request = payload?.message?.web2Request;
      if (!append(request?.raw, "url") || !append(request?.result, "targetUrl")) return;
    } else if (content[0] === "demoswork") {
      const steps = payload?.steps;
      if (!steps || typeof steps !== "object") continue;
      // Bounded by the request parser's 16,384 structural tokens.
      for (const step of Object.values(steps) as any[]) {
        if (step?.context !== "web2") continue;
        if (!append(step.content?.raw, "url") || !append(step.content?.result, "targetUrl")) return;
      }
    }
  }
  return urls;
}

function privateV4(ip: string) {
  const [a = 0, b = 0, c = 0] = ip.split(".").map(Number);
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) ||
    (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19));
}

function groups(ip: string) {
  const [left = "", right = ""] = ip.split("::");
  const l = left ? left.split(":") : [], r = right ? right.split(":") : [];
  const fill = ip.includes("::") ? 8 - l.length - r.length : 0;
  return [...l, ...Array(fill).fill("0"), ...r].map(h => parseInt(h, 16));
}
const embedded = (hi: number, lo: number) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");

// Only the well-known /96 places all four IPv4 bytes at the end.
// Other NAT64 layouts may have a nonzero suffix. SIIT's translated
// prefix (::ffff:0:0:0/96) is distinct from IPv4-mapped addresses.
function unsupportedTranslation(g: number[]) {
  return (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).some(n => n !== 0)) ||
    (g.slice(0, 4).every(n => n === 0) && g[4] === 0xffff && g[5] === 0);
}

// The IPv4 address inside an IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::/96)
// or 6to4 (2002::) address. IPv4-mapped forms are already normalized to IPv4.
export function embeddedV4(ip: string) {
  if (isIP(ip) !== 6) return;
  const g = groups(ip);
  if (g.length !== 8 || g.some(n => !Number.isInteger(n))) return;
  if (g.slice(0, 6).every(n => n === 0)) return g[6] === 0 && g[7]! <= 1 ? undefined : embedded(g[6]!, g[7]!);
  if (g[0] === 0x64 && g[1] === 0xff9b && !unsupportedTranslation(g)) return embedded(g[6]!, g[7]!);
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!);
}

// Loopback, unspecified, private, CGNAT, link-local (including cloud
// metadata), multicast and reserved, plus the same inside IPv6 forms.
export function privateAddress(raw: string) {
  const ip = normalizeIp(raw);
  if (!ip) return true;
  if (isIP(ip) === 4) return privateV4(ip);
  const g = groups(ip);
  if (g.length !== 8 || g.some(n => !Number.isInteger(n)) || unsupportedTranslation(g)) return true;
  if (g.slice(0, 6).every(n => n === 0) && g[6] === 0 && g[7]! <= 1) return true;
  const v4 = embeddedV4(ip);
  if (v4) return privateV4(v4);
  const first = g[0]!;
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

// The registrable parent of a name, approximated without a suffix list:
// the last two labels, or three under a two-letter country code with a
// short second level (co.uk, com.au).
export function parentDomain(host: string) {
  if (isIP(host)) return;
  const labels = host.split(".");
  const n = labels.length >= 3 && labels.at(-1)!.length === 2 && labels.at(-2)!.length <= 3 ? 3 : 2;
  return labels.slice(-n).join(".");
}

function hostOf(url: string) {
  let parsed: URL;
  try { parsed = new URL(url.trim()); } catch { return; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
  const host = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  return host || undefined;
}

type Holder = { client: string; network: string; parent?: string };
type Waiter = Holder & { grant: (release: () => void) => void };
const bump = (map: Map<string, number>, key: string, by: number) => {
  const n = (map.get(key) ?? 0) + by;
  if (n) map.set(key, n);
  else map.delete(key);
};

// Every event costs at most one pass over the bounded waiting list (128).
class LookupPool {
  active = 0;
  private clients = new Map<string, number>();
  private networks = new Map<string, number>();
  // Parents whose names were slow: one lookup under each at a time, so
  // random labels under one slow domain share a single place.
  private parents = new Set<string>();
  private waiters: Waiter[] = [];
  private waitingClients = new Map<string, number>();
  private waitingNetworks = new Map<string, number>();

  private eligible(h: Holder) {
    const n = this.networks.get(h.network) ?? 0;
    if ((this.clients.get(h.client) ?? 0) >= PER_CLIENT || n >= PER_NETWORK) return false;
    if (h.parent && this.parents.has(h.parent)) return false;
    return this.active < (n ? LOOKUP_POOL - RESERVE : LOOKUP_POOL);
  }

  private take(h: Holder) {
    this.active++;
    bump(this.clients, h.client, 1);
    bump(this.networks, h.network, 1);
    if (h.parent) this.parents.add(h.parent);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.active--;
      bump(this.clients, h.client, -1);
      bump(this.networks, h.network, -1);
      if (h.parent) this.parents.delete(h.parent);
      this.next();
    };
  }

  // One place opened: give it to a waiting network holding none first,
  // otherwise to the earliest eligible waiter.
  private next() {
    let pick = -1;
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i]!;
      if (!this.eligible(w)) continue;
      if (pick < 0) pick = i;
      if (!this.networks.has(w.network)) {
        pick = i;
        break;
      }
    }
    if (pick >= 0) {
      const w = this.waiters[pick]!;
      w.grant(this.take(w));
    }
  }

  acquire(h: Holder, wait: number, signal?: AbortSignal): Promise<(() => void) | undefined> {
    // No waiter is eligible between events, so an eligible arrival passes none.
    if (this.eligible(h)) return Promise.resolve(this.take(h));
    if (wait <= 0 || signal?.aborted || this.waiters.length >= WAITERS ||
        (this.waitingClients.get(h.client) ?? 0) >= 4 || (this.waitingNetworks.get(h.network) ?? 0) >= 8) {
      return Promise.resolve(undefined);
    }
    return new Promise(resolve => {
      const done = (release?: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        bump(this.waitingClients, h.client, -1);
        bump(this.waitingNetworks, h.network, -1);
        resolve(release);
      };
      const cancel = () => done();
      const waiter: Waiter = { ...h, grant: done };
      const timer = setTimeout(cancel, Math.ceil(wait));
      signal?.addEventListener("abort", cancel, { once: true });
      this.waiters.push(waiter);
      bump(this.waitingClients, h.client, 1);
      bump(this.waitingNetworks, h.network, 1);
    });
  }
}

type Entry = { expires: number; addresses: Promise<string[] | undefined> };

export type GuardOptions = {
  now?: () => number;
  // This instance's addresses from configuration, refused in addition to
  // the interface addresses (and instead of them if enumeration fails).
  own?: string[];
  retirementSec?: number;
  interfaces?: typeof networkInterfaces;
  warn?: (message: string) => void;
};

export class Web2Guard {
  // Client-named hosts and roster hosts are cached apart, so client
  // names can neither evict nor delay the validator addresses.
  private cache = new Map<string, Entry>();
  private peers = new Map<string, Entry>();
  // Last good addresses of each roster name, kept through failed lookups.
  private good = new Map<string, string[]>();
  // Keep superseded answers until removal, independently of cache eviction.
  // A null set means the history budget was exhausted for this host.
  private history = new Map<string, Set<string> | null>();
  private historySize = 0;
  private rosterUrls = new Set<string>();
  private rosterVersion = 0;
  private retirementMs: number;
  private retired = new Map<string, number>();
  // Latest expiry first. If the head has expired, so has every unknown
  // name. Entries leave with their retired key or on a successful lookup.
  private unknown = new Ready<string>(host => -this.retired.get(host)!);
  private overflowUntil = 0;
  private slow = new Map<string, number>();
  private pool = new LookupPool();
  private own = new Set<string>();
  private now: () => number;

  constructor(private validators: () => string[], host: string,
              private lookup: Lookup = defaultLookup, options: GuardOptions = {}) {
    this.retirementMs = Math.max(3600, options.retirementSec ?? 0) * 1000;
    this.now = options.now ?? (() => performance.now());
    try {
      for (const i of Object.values((options.interfaces ?? networkInterfaces)()).flat()) {
        const ip = i && normalizeIp(i.address);
        if (ip) this.own.add(ip);
      }
    } catch (error: any) {
      // Never stop the server for this. The configured and listen addresses
      // stay refused, and so does every private or loopback address.
      (options.warn ?? console.warn)(`web2 guard: cannot list network interfaces (${error?.code ?? error?.message}); ` +
        "refusing only the configured ownAddresses, the listen address and private ranges as instance targets");
    }
    for (const raw of [...(options.own ?? []), host]) {
      const ip = normalizeIp(raw);
      if (ip) this.own.add(ip);
    }
  }

  get ownAddresses() { return [...this.own]; }
  get lookupsActive() { return this.pool.active; }

  // Learn the addresses even if the entire roster comes and goes between
  // web2 requests. Share the same cache and in-flight work as check().
  refreshRoster() {
    const urls = new Set(this.validators());
    if (urls.size !== this.rosterUrls.size || [...urls].some(url => !this.rosterUrls.has(url))) {
      this.rosterUrls = urls;
      this.rosterVersion++;
    }
    for (const url of urls) {
      const host = hostOf(url);
      if (host && !isIP(host)) void this.active(host);
    }
  }

  private active(host: string) {
    if (!isIP(host) && !this.history.has(host)) {
      this.history.set(host, new Set());
      this.observe(host, this.good.get(host) ?? []);
    }
    return this.roster(host);
  }

  private observe(host: string, addresses: string[]) {
    const seen = this.history.get(host);
    if (!seen) return;
    for (const address of addresses) {
      if (seen.has(address)) continue;
      if (this.historySize >= HISTORY_LIMIT) {
        this.historySize -= seen.size;
        this.history.set(host, null);
        return;
      }
      seen.add(address);
      this.historySize++;
    }
  }

  // Retire on roster change, including when there are no web2 requests
  // between refreshes. Keep lookups constant-time even under roster churn.
  retire(url: string) {
    const host = hostOf(url);
    if (!host) return;
    this.rosterVersion++;
    const until = this.now() + this.retirementMs;
    if (isIP(host)) {
      this.retain(normalizeIp(host), until);
      return;
    }
    this.retain(host, until);
    const seen = this.history.get(host);
    this.history.delete(host);
    if (seen === null) this.overflowUntil = Math.max(this.overflowUntil, until);
    if (seen) {
      this.historySize -= seen.size;
      for (const address of seen) this.retain(address, until);
    }
    for (const address of this.good.get(host) ?? []) this.retain(address, until);
    // Neither a cached answer nor an older in-flight lookup covers removal.
    if (this.retired.has(host)) this.unknown.add(host);
    this.peers.delete(host);
    void this.roster(host);
  }

  private retain(value: string | undefined, until: number) {
    if (!value || (this.retired.get(value) ?? 0) >= until) return;
    // A superseded DNS request can still add a previously unseen address.
    if (!this.isRetired(value)) this.rosterVersion++;
    this.retired.delete(value);
    if (this.retired.size >= HISTORY_LIMIT) {
      const [oldest, expires] = this.retired.entries().next().value!;
      this.unknown.remove(oldest);
      this.retired.delete(oldest);
      // Fail closed until any unexpired entry displaced by churn is safe.
      this.overflowUntil = Math.max(this.overflowUntil, expires);
    }
    this.retired.set(value, until);
  }

  private isRetired(value: string) {
    return (this.retired.get(value) ?? 0) > this.now();
  }

  private remember(cache: Map<string, Entry>, key: string, entry: Entry) {
    cache.delete(key);
    if (cache.size >= CACHE) cache.delete(cache.keys().next().value!);
    cache.set(key, entry);
  }

  private async addresses(host: string) {
    try {
      const list = await this.lookup(host);
      return list.length ? list : undefined;
    } catch {
      return undefined;
    }
  }

  // Resolves to the addresses, undefined for no answer, or "slow" after LOOKUP_MS.
  private run(physical: Promise<string[] | undefined>, release?: () => void, deadline = this.now() + LOOKUP_MS) {
    if (release) {
      const hold = setTimeout(release, HOLD_MS);
      physical.finally(() => {
        clearTimeout(hold);
        release();
      });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      physical, new Promise<"slow">(resolve => {
        timer = setTimeout(() => resolve("slow"), Math.max(0, Math.ceil(deadline - this.now())));
      }),
    ]).finally(() => clearTimeout(timer));
  }

  // Roster names: no pool (bounded by the roster), last good answer kept.
  private roster(host: string): Promise<string[] | undefined> {
    if (isIP(host)) return Promise.resolve([host]);
    const hit = this.peers.get(host);
    if (hit && hit.expires > this.now()) return hit.addresses;
    // Bound the caller's wait, but still record a physical DNS answer that
    // arrives after the timeout or after a newer lookup replaced this one.
    const physical = this.addresses(host).then(result => {
      const addresses = result?.map(normalizeIp);
      if (!addresses?.length || !addresses.every(ip => ip !== undefined)) return;
      this.observe(host, addresses);
      const until = this.retired.get(host);
      if (until && until > this.now()) {
        for (const address of addresses) this.retain(address, until);
      }
      if (this.peers.get(host) !== entry) return addresses;
      const previous = this.good.get(host);
      const next = new Set(addresses);
      if (!previous || previous.length !== next.size || previous.some(ip => !next.has(ip))) {
        this.rosterVersion++;
      }
      this.good.delete(host);
      if (this.good.size >= CACHE) this.good.delete(this.good.keys().next().value!);
      this.good.set(host, [...next]);
      this.unknown.remove(host);
      return addresses;
    });
    const entry: Entry = { expires: this.now() + TTL_MS, addresses: this.run(physical).then(result => {
      if (Array.isArray(result)) return result;
      entry.expires = Math.min(entry.expires, this.now() + RETRY_MS);
      // Preserve last-good fallback after a failed refresh. A superseded
      // lookup must never clear the current retirement's pending marker.
      const previous = this.good.get(host);
      if (this.peers.get(host) === entry && previous && result !== "slow") this.unknown.remove(host);
      return previous;
    }) };
    this.remember(this.peers, host, entry);
    return entry.addresses;
  }

  private within<T>(promise: Promise<T>, deadline: number, signal?: AbortSignal) {
    const left = deadline - this.now();
    if (left <= 0 || signal?.aborted) return Promise.resolve(undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    return Promise.race([promise, new Promise<undefined>(resolve => {
      stop = () => resolve(undefined);
      if (Number.isFinite(left)) timer = setTimeout(stop, Math.ceil(left));
      signal?.addEventListener("abort", stop, { once: true });
    })]).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    });
  }

  private cached(host: string) {
    const hit = this.cache.get(host);
    return hit && hit.expires > this.now() ? hit.addresses : undefined;
  }

  private async resolve(host: string, holder: Omit<Holder, "parent">, deadline: number, signal?: AbortSignal) {
    if (isIP(host)) return [host];
    const hit = this.cached(host);
    if (hit) return this.within(hit, deadline, signal);
    const parent = parentDomain(host);
    const slow = parent && (this.slow.get(parent) ?? 0) > this.now() ? parent : undefined;
    const remaining = deadline - this.now();
    if (remaining <= 0 || signal?.aborted) return "busy" as const;
    const release = await this.pool.acquire({ ...holder, parent: slow }, remaining, signal);
    if (!release) return "busy" as const;
    if (this.now() >= deadline || signal?.aborted) {
      release();
      return "busy" as const;
    }
    // Someone else may have looked it up meanwhile.
    const again = this.cached(host);
    if (again) {
      release();
      return this.within(again, deadline, signal);
    }
    // Only one deadline for the initiating check. Publish the slow mark
    // before resolving that check, even if acquiring a place took time.
    const addresses = this.run(this.addresses(host), release, deadline).then(result => {
      if (result !== "slow") return result;
      if (parent) {
        this.slow.delete(parent);
        if (this.slow.size >= CACHE) this.slow.delete(this.slow.keys().next().value!);
        this.slow.set(parent, this.now() + TTL_MS);
      }
      return undefined;
    });
    // Answers, failures and slow answers are all cached for 30 s.
    this.remember(this.cache, host, { expires: this.now() + TTL_MS, addresses });
    return signal ? this.within(addresses, Infinity, signal) : addresses;
  }

  async check(data: unknown, client = "", network = "", signal?: AbortSignal): Promise<Verdict> {
    const hosts = new Set<string>();
    const urls = web2Targets(data);
    if (!urls) return "blocked";
    for (const url of urls) {
      const host = hostOf(url);
      if (!host) return "blocked";
      hosts.add(host);
    }
    if (!hosts.size) return;
    if (hosts.size > MAX_WEB2_HOSTS) return "hosts";
    const deadline = this.now() + BUDGET_MS;
    const validatorHosts = new Set<string>();
    for (const url of this.validators()) {
      const host = hostOf(url);
      if (host) validatorHosts.add(host);
    }
    for (const host of hosts) if (validatorHosts.has(host) || this.isRetired(host)) return "blocked";
    if (this.overflowUntil > this.now()) return "roster";
    const membership = this.rosterUrls;
    // Retry at most one missing retired name alongside the live roster.
    const missing = this.unknown.head;
    const lookups = [...validatorHosts].map(host => this.active(host));
    if (missing && this.isRetired(missing)) {
      if (!validatorHosts.has(missing)) lookups.push(this.roster(missing));
      // A cached answer cannot stand in for the pending retirement lookup.
      if (this.good.has(missing)) return "roster";
    }
    const forbidden = new Set(this.own);
    const peers = await Promise.all(lookups);
    if (membership !== this.rosterUrls) return "roster";
    // Fail closed: without every validator's addresses no target is safe.
    const pending = this.unknown.head;
    if (peers.some(p => !p) || (pending && this.isRetired(pending)) || this.overflowUntil > this.now()) return "roster";
    // Warming the roster can itself publish new answers. Snapshot the
    // latest sets together after all joins, then guard each target await.
    const version = this.rosterVersion;
    for (const host of validatorHosts) {
      const addresses = isIP(host) ? [normalizeIp(host)] : this.good.get(host);
      if (!addresses) return "roster";
      for (const ip of addresses) if (ip) forbidden.add(ip);
    }
    const refused = (address: string) => {
      const ip = normalizeIp(address);
      if (!ip || privateAddress(ip) || forbidden.has(ip) || this.isRetired(ip)) return true;
      const v4 = embeddedV4(ip);
      return !!v4 && (forbidden.has(v4) || this.isRetired(v4));
    };
    // Literal addresses first: they need no lookup place.
    for (const host of hosts) if (isIP(host) && refused(host)) return "blocked";
    for (const host of hosts) {
      if (isIP(host)) continue;
      const addresses = await this.resolve(host, { client, network }, deadline, signal);
      if (version !== this.rosterVersion || this.overflowUntil > this.now()) return "roster";
      if (addresses === "busy") return "busy";
      if (!addresses) return "unresolved";
      if (addresses.some(refused)) return "blocked";
    }
  }
}
