import type { Limits } from "../types.js";

import { BRIDGE_METHODS, BULK_READS, GCR_READS, L2PS_READS, NODE_READS, TLSN_READS, WALLET_READS } from "./whitelist.js";
import type { GetRoute } from "./routes.js";

// Scan once, even on an incomplete first chunk. Only decode possible
// routing keys (seven letters, at most six bytes each in escaped form).
function scan(json: string, prefix: boolean) {
  let depth = 0, tokens = 0;
  const seen = new Set<string>();
  const space = (i: number) => {
    while (i < json.length && json.charCodeAt(i) <= 32) i++;
    return i;
  };
  if (prefix && json[space(0)] !== "{") return {};
  for (let i = 0; i < json.length; i++) {
    const c = json.charCodeAt(i);
    if (c === 123 || c === 91) depth++;
    else if (c === 125 || c === 93) depth--;
    else if (c === 34) {
      const start = i;
      while (++i < json.length) {
        const ch = json.charCodeAt(i);
        if (ch === 92) i++;
        else if (ch === 34) break;
      }
      if ((depth !== 1 && (prefix || depth !== 3)) || i - start > 43) continue;
      const colon = space(i + 1);
      if (json[colon] !== ":") continue;
      const raw = json.slice(start, i + 1);
      if (prefix) {
        if (raw === '"method"') {
          const value = space(colon + 1);
          if (json.startsWith('"execute"', value)) return { execute: true };
          if (json.startsWith('"nodeCall"', value)) return { execute: false };
          return {};
        }
        continue;
      }
      let key = raw;
      if (raw.includes("\\")) {
        try { key = '"' + JSON.parse(raw) + '"'; } catch { return { invalid: true }; }
      }
      if (['"method"', '"params"', '"extra"', '"message"', '"data"', '"type"'].includes(key)) {
        const field = depth + key;
        if (seen.has(field)) return { ambiguous: true };
        seen.add(field);
      }
    } else if (c !== 44) continue;
    // Bound object allocation and nesting before JSON.parse, including
    // dense arrays of primitives and keys that JSON.parse would overwrite.
    if (depth > 64 || ++tokens > 16384) return { invalid: true };
  }
  return {};
}

const PREFIX = 4096;
function prefixMethod(chunk: Uint8Array) {
  const prefix = new TextDecoder().decode(chunk.subarray(0, PREFIX));
  const result = scan(prefix, true).execute;
  return result === undefined ? undefined : result ? "execute" : "read";
}

export function ingressMethod(chunk: Uint8Array) {
  return prefixMethod(chunk) ?? "read";
}

// Inspect the first packet directly. On fragmentation, double the scan
// threshold each time, so one-byte chunks still cost linear total work.
export class MethodPrefix {
  private bytes?: Uint8Array;
  private length = 0;
  private next = 1;

  push(chunk: Uint8Array) {
    if (!this.bytes) {
      const kind = prefixMethod(chunk);
      if (kind || chunk.length >= PREFIX) return kind ?? "read";
      this.bytes = new Uint8Array(PREFIX);
      this.next = chunk.length * 2;
    }
    const part = chunk.subarray(0, PREFIX - this.length);
    this.bytes.set(part, this.length);
    this.length += part.length;
    if (this.length === PREFIX) return this.finish();
    if (this.length < this.next) return;
    this.next = this.length * 2;
    return prefixMethod(this.bytes.subarray(0, this.length));
  }

  finish() {
    return this.bytes ? ingressMethod(this.bytes.subarray(0, this.length)) : "read";
  }
}

export type Classified = {
  readonly kind: "read" | "execute";
  readonly forbidden?: true; readonly invalid?: true; readonly ambiguous?: true;
  readonly wallet?: boolean; readonly bulk?: boolean; readonly height?: boolean; readonly nonce?: boolean;
  readonly hash?: string; readonly transaction?: any; readonly nodeKey?: string; readonly broadcast?: boolean;
  // A web2ProxyRequest, shaped as a web2 transaction for Web2Guard.check.
  readonly web2?: unknown;
  // The L2PS subnet the call is for: only its member nodes can serve it.
  readonly subnet?: string;
  // Needs a node with a TLSNotary relay.
  readonly tlsn?: boolean;
};

const uid = (value: unknown) => typeof value === "string" && value ? value : undefined;

export function classify(body: ArrayBuffer | undefined, hint?: "read" | "execute", route?: GetRoute): Classified {
  if (route) return { kind: "read", bulk: route.bulk, tlsn: route.tlsn } as const;
  let rpc;
  const json = new TextDecoder().decode(body);
  const flags = scan(json, false);
  if (flags.ambiguous) return { kind: hint ?? "read", ambiguous: true } as const;
  if (flags.invalid) return { kind: hint ?? "read", invalid: true } as const;
  try {
    rpc = body && JSON.parse(json);
  } catch {
    // Preserve forwarding of non-RPC traffic.
  }
  const kind = rpc?.method === "execute" ? "execute" : "read";
  if (hint && hint !== kind) {
    return { kind, ambiguous: true } as const;
  }
  if (Array.isArray(rpc)) return { kind: "read", invalid: true } as const;
  const param = Array.isArray(rpc?.params) && rpc.params.length === 1 ? rpc.params[0] : undefined;
  if (rpc?.method !== "execute" && rpc?.method !== "nodeCall") {
    const read = Array.isArray(rpc?.params) ? otherRead(rpc.method, rpc.params) : undefined;
    return read ?? { kind, forbidden: true } as const;
  }
  if (!param && !Array.isArray(rpc.params)) return { kind, forbidden: true } as const;
  if (!param || typeof param !== "object" || Array.isArray(param) ||
      (Object.hasOwn(param, "type") && param.type !== rpc.method) || param.method != null ||
      (Object.hasOwn(rpc, "type") && rpc.type !== rpc.method) ||
      (rpc.extra && rpc.extra !== param.extra) || rpc.data != null || rpc.message != null) {
    return { kind, invalid: true } as const;
  }
  if (rpc.method === "nodeCall") {
    const message = param.message;
    if (!NODE_READS.has(message) || param.extra) return { kind: "read", forbidden: true } as const;
    const wallet = message === "getAddressNonce" || message === "getAddressInfo";
    const bulk = BULK_READS.has(message) && (WALLET_READS.has(message) || !wallet);
    return { kind: "read", wallet, bulk, height: message === "getLastBlockNumber", nonce: message === "getAddressNonce",
      subnet: L2PS_READS.has(message) ? uid(param.data?.l2psUid) : undefined, tlsn: TLSN_READS.has(message) || undefined } as const;
  }

  const broadcast = param.extra === "broadcastTx";
  if ((!broadcast && param.extra !== "confirmTx") || param.message) {
    return { kind: "execute", forbidden: true } as const;
  }
  if (!param.data || typeof param.data !== "object" || Array.isArray(param.data)) {
    return { kind: "execute", invalid: true } as const;
  }
  const envelopes = [param, rpc];
  const keys = new Set<string>();
  const hashes = new Set<string>();
  for (const p of envelopes) {
    if (broadcast && p?.data != null) {
      const d = p.data;
      const v = d.response?.rpc_public_key ? d.response : d;
      const key = nodeKey(v.rpc_public_key?.data);
      const hash = v.data?.transaction?.hash;
      if (!key || typeof hash !== "string" || !hash.trim()) {
        return { kind: "execute", invalid: true } as const;
      }
      keys.add(key);
      hashes.add(hash);
      continue;
    }
    collectHashes(hashes, p);
    collectHashes(hashes, p?.data);
    collectHashes(hashes, p?.transaction);
    collectHashes(hashes, p?.data?.transaction);
    collectHashes(hashes, p?.data?.response?.data);
    collectHashes(hashes, p?.data?.response?.data?.transaction);
  }
  if (hashes.size !== 1) return { kind: "execute", invalid: true } as const;
  if (broadcast && keys.size !== 1) return { kind: "execute", invalid: true } as const;
  return { kind: "execute", hash: [...hashes][0]!, transaction: param.data, nodeKey: [...keys][0], broadcast,
    subnet: broadcast ? undefined : subnetOf(param.data) } as const;
}

function subnetOf(transaction: any): string | undefined {
  const content = transaction?.content;
  // The node dispatches on content.type.
  return content?.type === "l2psEncryptedTx" && Array.isArray(content.data) ? uid(content.data[1]?.l2ps_uid) : undefined;
}

function collectHashes(hashes: Set<string>, value: any) {
  for (const hash of [value?.hash, value?.txHash, value?.transactionHash]) {
    if (typeof hash === "string" && hash.trim()) hashes.add(hash);
  }
}

// Bound retained key bytes as well as the number of entries.
const isObject = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every(key => keys.includes(key));

// Read calls other than nodeCall. The node reads only `method` and
// `params[0]` for these, so the checks hold params[0] to what the node uses.
function otherRead(method: unknown, params: unknown[]) {
  const param = params[0];
  if (method === "gcr_routine") {
    if (params.length !== 1 || !isObject(param) || !onlyKeys(param, ["method", "params"]) ||
        !GCR_READS.has(param.method) || (param.params !== undefined && !Array.isArray(param.params))) return;
    return { kind: "read", bulk: BULK_READS.has(param.method) } as const;
  }
  if (method === "bridge") {
    if (params.length !== 1 || !isObject(param) || !onlyKeys(param, ["method", "chain", "params"]) ||
        !BRIDGE_METHODS.has(param.method) || !Array.isArray(param.params)) return;
    return { kind: "read", bulk: false } as const;
  }
  // Answered 501 by current nodes; forwarded so clients see the node's answer.
  if (method === "nativeBridge") {
    if (params.length < 1 || params.length > 2 || !isObject(param)) return;
    return { kind: "read", bulk: false } as const;
  }
  // The node fetches the URL itself, so the target goes through the same
  // checks as a web2 transaction's.
  if (method === "web2ProxyRequest") {
    if (params.length !== 1 || !isObject(param) || !isObject(param.message) ||
        (Object.hasOwn(param, "type") && param.type !== method)) return;
    return { kind: "read", bulk: false, web2: { content: { data: ["web2Request", param] } } } as const;
  }
}

export function nodeKey(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 8194
    ? /^(?:0x)?([0-9a-f]{1,8192})$/i.exec(value)?.[1]?.toLowerCase() : undefined;
}

export function confirmedKey(body: ArrayBuffer | undefined, requested: string) {
  if (!body) return;
  try {
    const reply = JSON.parse(new TextDecoder().decode(body));
    const data = reply?.response?.data;
    if (reply?.result !== 200 || reply.error || data?.valid !== true) return;
    const hash = data?.transaction?.hash;
    if (hash !== requested) return;
    return nodeKey(reply.response.rpc_public_key?.data);
  } catch {
    return;
  }
}

export class Affinity {
  private byUrl = new Map<string, { key: string; expires: number }>();
  private owners = new Map<string, Set<string>>();
  private mismatches = new Set<string>();
  private expected = new Map<string, string>();
  // At capacity even a second claimant must not displace a live owner.
  private overflow = new Set<string>();
  // Accepted confirmations, by hash and confirming URL. A receipt is one
  // broadcast-lane place: available here, claimed by exactly one waiting
  // broadcast, or spent when that broadcast is admitted. It never adds a
  // token or position, and only a confirmation start (paid like any other)
  // from the same client can create one.
  private receipts = new Map<string, { expires: number }>();
  conflicts = 0;

  constructor(private limits: Limits, private now = () => performance.now(),
              pins: Record<string, string> = {}) {
    for (const [url, key] of Object.entries(pins)) this.expected.set(url, nodeKey(key)!);
  }

  get(raw: string) {
    const key = nodeKey(raw);
    if (!key) return;
    const owners = this.owners.get(key);
    if (owners?.size !== 1 || this.overflow.has(key)) return;
    const url = owners.values().next().value!;
    if (this.byUrl.get(url)!.expires > this.now()) return url;
  }

  // Keyed by the confirming URL, not the (up to 8 KiB) key, and only for
  // hashes of ordinary length: at most `maxAffinities` short entries.
  receipt(hash: string, url: string, client: string) {
    if (hash.length > 128) return;
    this.store(client + " " + hash + " " + url, { expires: this.now() + this.limits.affinityTtlSec * 1000 });
  }

  private store(id: string, entry: { expires: number }) {
    this.receipts.delete(id);
    if (this.receipts.size >= this.limits.maxAffinities) {
      this.receipts.delete(this.receipts.keys().next().value!);
    }
    this.receipts.set(id, entry);
  }

  // Take the receipt for one waiting broadcast from the confirming client,
  // atomically: every concurrent copy after the first gets nothing. The
  // returned function puts it back, at most once, if that entry is refused,
  // cancelled or times out before admission. After admission it is spent.
  claim(hash: string | undefined, url: string | undefined, client: string) {
    if (!hash || !url || hash.length > 128) return;
    const id = client + " " + hash + " " + url;
    const entry = this.receipts.get(id);
    if (!entry) return;
    if (entry.expires <= this.now()) {
      this.receipts.delete(id);
      return;
    }
    this.receipts.delete(id);
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      // A newer confirmation of the same hash already wrote a fresh one.
      if (entry.expires > this.now() && !this.receipts.has(id)) this.store(id, entry);
    };
  }

  get receiptCount() { return this.receipts.size; }

  disputed(raw: string) {
    const key = nodeKey(raw);
    return !!key && (this.overflow.has(key) || (this.owners.get(key)?.size ?? 0) > 1);
  }

  disputedUrl(url: string) {
    const entry = this.byUrl.get(url);
    return this.mismatches.has(url) || (!!entry && this.disputed(entry.key));
  }

  forgetUrl(url: string) {
    this.mismatches.delete(url);
    const entry = this.byUrl.get(url);
    if (!entry) return;
    this.byUrl.delete(url);
    const owners = this.owners.get(entry.key)!;
    owners.delete(url);
    if (!owners.size) {
      this.owners.delete(entry.key);
      this.overflow.delete(entry.key);
    }
  }

  remember(raw: string, url: string, handshake = false) {
    const key = nodeKey(raw);
    if (!key) return false;
    const previous = this.byUrl.get(url);
    if ((this.expected.size && this.expected.get(url) !== key) ||
        (previous && previous.key !== key && !handshake)) {
      if (handshake) this.forgetUrl(url);
      if (this.expected.has(url)) this.mismatches.add(url);
      this.conflicts++;
      return false;
    }
    if (handshake) this.mismatches.delete(url);
    if (previous?.key === key) this.byUrl.delete(url); // refresh LRU, keep conflicts
    else if (previous) this.forgetUrl(url);
    if (this.byUrl.size >= this.limits.maxAffinities) {
      if (this.owners.has(key)) {
        this.overflow.add(key);
        this.conflicts++;
        return false;
      }
      // Evict the entire identity. Evicting just one claimant could silently
      // resolve a conflict in favour of the other endpoint.
      const oldest = this.byUrl.values().next().value!;
      for (const owner of this.owners.get(oldest.key)!) this.forgetUrl(owner);
    }
    const owners = this.owners.get(key) ?? new Set<string>();
    owners.add(url);
    this.owners.set(key, owners);
    this.byUrl.set(url, { key, expires: this.now() + this.limits.affinityTtlSec * 1000 });
    if (owners.size === 1 && !this.overflow.has(key)) return true;
    this.conflicts++;
    return false;
  }
}
