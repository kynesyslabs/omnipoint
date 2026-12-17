import { createHash, createPublicKey, verify } from "node:crypto";
import type { EndpointState, NetworkInfo } from "../types.js";

// Per validator, independent of the short-lived admission LRU. A token bucket
// permits at most burst + rate * duration in ANY window of that duration.
// Both use 1,000 units per POST, draining 2 and 24 units/ms respectively.
const POST = 1000;
const DAY_RATE = 2;
const DAY_BURST = 190_680 - 86_400 * DAY_RATE;
const MINUTE_BURST = 1_920 - 24 * 60;
const BROADCAST = 64;
const NONCE = 16;
const CONTROL = 8;
type Debt = { day: number; minute: number };
type Operation = "control" | "nonce" | "read" | "confirm" | "broadcast";
type Counts = Map<string, { count: number; last: number }>;

class Blocks {
  private height = -1;
  private previous: Counts = new Map();
  private current: Counts = new Map();
  private pending = new Map<string, number>();
  private overlapping: Counts = new Map();
  private cutoff = -Infinity;
  private started = -Infinity;
  private finished = -Infinity;

  constructor(private now: () => number) {}

  // An attempt after the last sample might already belong to the newly
  // observed block. Keep it through the next observed transition. In-flight
  // calls stay pending across arbitrarily many transitions.
  observe(height: number, started: number) {
    if (!Number.isSafeInteger(height) || height <= this.height || started < this.finished) return;
    this.height = height;
    // A reply completing while the ping was in flight may have been
    // processed *after* its height sample. Carry that key one more round.
    this.overlapping = this.previous;
    this.cutoff = this.started;
    this.started = started;
    this.finished = this.now();
    this.previous = this.current;
    this.current = new Map();
  }

  available(key: string, limit: number) {
    const overlap = this.overlapping.get(key);
    const count = (overlap && overlap.last > this.cutoff ? overlap.count : 0) +
      (this.previous.get(key)?.count ?? 0) + (this.current.get(key)?.count ?? 0) +
      (this.pending.get(key) ?? 0);
    return count < limit && (this.current.has(key) || this.current.size + this.pending.size < 65536);
  }

  begin(keys: string[]) {
    for (const key of keys) this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    return () => {
      for (const key of keys) {
        const left = this.pending.get(key)! - 1;
        if (left) this.pending.set(key, left);
        else this.pending.delete(key);
        const value = this.current.get(key) ?? { count: 0, last: 0 };
        value.count++;
        value.last = this.now();
        this.current.set(key, value);
      }
    };
  }
}

// Require a strict majority of the healthy, current roster on the whole
// tuple. Missing answers count towards the quorum, never as inactive forks.
export function agreedNetworkInfo(states: EndpointState[], override?: number): NetworkInfo | undefined {
  let healthy = 0;
  const votes = new Map<string, number>();
  let best = 0;
  let agreed: NetworkInfo | undefined;
  for (const state of states) {
    if (!state.healthy || state.stale) continue;
    healthy++;
    const info = state.lastHandshake?.networkInfo;
    if (!info || !state.lastHandshake?.success) continue;
    const chainId = override ?? info.chainId;
    const key = `${chainId}:${info.signatureDomain}:${info.nonceEnforcement}`;
    const count = (votes.get(key) ?? 0) + 1;
    votes.set(key, count);
    if (count > best) {
      best = count;
      agreed = { ...info, chainId };
    }
  }
  return best > healthy / 2 ? agreed : undefined;
}

// A verified key only subdivides the originating address's allowance.
// Authentication and replay protection stay with the node.
type SignedTransaction = {
  hash?: string;
  signature?: { type?: string; data?: string };
  content?: { from_ed25519_address?: string };
};

export function verifiedSigner(headers: Headers, info?: NetworkInfo, transaction?: SignedTransaction) {
  const identity = /^ed25519:((?:0x)?([a-f0-9]{64}))$/i.exec(headers.get("identity") ?? "");
  const signature = /^(?:0x)?([a-f0-9]{128})$/i.exec(headers.get("signature") ?? "");
  if (!identity || !signature) return;
  const timestamp = headers.get("timestamp");
  let message = identity[1]!;
  if (timestamp !== null) {
    if (!/^[0-9]{1,16}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 300_000) return;
    message = createHash("sha256").update(identity[0] + ":" + timestamp).digest("hex");
  } else if (info?.nonceEnforcement !== false) return;
  const key = identity[2]!.toLowerCase();
  const publicKey = createPublicKey({
    format: "der", type: "spki",
    key: Buffer.from("302a300506032b6570032100" + key, "hex"),
  });
  if (!verify(null, Buffer.from(message), publicKey, Buffer.from(signature[1]!, "hex"))) return;
  if (!transaction) return key;
  if (info?.chainId == null) return;
  const { signature: proof, hash, content } = transaction;
  if (typeof content?.from_ed25519_address !== "string" ||
      content.from_ed25519_address.toLowerCase().replace(/^0x/, "") !== key ||
      proof?.type !== "ed25519" || typeof proof.data !== "string" ||
      typeof hash !== "string" || hash.length !== 64) return;
  const bytes = /^(?:0x)?([a-f0-9]{128})$/i.exec(proof.data);
  if (!bytes || createHash("sha256").update(JSON.stringify(content)).digest("hex") !== hash) return;
  const preimage = info.signatureDomain ? `demos-tx:v1:${info.chainId}:${hash}` : hash;
  if (verify(null, Buffer.from(preimage), publicKey, Buffer.from(bytes[1]!, "hex"))) return key;
}

export class ValidatorLimits {
  private blocks = new Map<string, Blocks>();
  // Set for deployments where the node charges one address to the whole gateway.
  sharedAddress = false;
  sharedUrls = new Set<string>();
  shared(url: string) { return this.sharedAddress || this.sharedUrls.has(url); }
  control(url: string) {
    return !!this.take(url, "@instance", "control");
  }
  // Gateway-only fairness subdivision, separate from node block limits.
  // Three timestamps per key. Evict one expired oldest record on insertion.
  private signers = new Map<string, number[]>();
  private allowSigner(key: string, now: number, blockAvailable: boolean) {
    const cutoff = now - 8000;
    const recent = this.signers.get(key)?.filter(t => t > cutoff) ?? [];
    if (recent.length >= 3) {
      if (!blockAvailable) return false;
      recent.shift();
    }
    this.signers.delete(key);
    if (this.signers.size >= 65536) {
      const [oldest, times] = this.signers.entries().next().value!;
      if (times.at(-1)! > cutoff) return false;
      this.signers.delete(oldest);
    }
    recent.push(now);
    this.signers.set(key, recent);
    return true;
  }
  private debts = new Map<string, Debt>();

  constructor(private now = () => performance.now()) {}

  // A roster gap must not renew block allowances. Keep up to one retired
  // roster off the routing path. A reappearing URL still needs fresh probes.
  private retired = new Map<string, ReturnType<typeof setTimeout>>();
  restore(url: string) {
    const timer = this.retired.get(url);
    if (!timer) return;
    clearTimeout(timer);
    this.retired.delete(url);
  }
  remove(url: string, ttlSec: number) {
    if (!this.blocks.has(url) || this.retired.has(url)) return;
    if (this.retired.size >= 256) {
      const oldest = this.retired.keys().next().value!;
      this.restore(oldest);
      this.blocks.delete(oldest);
    }
    const timer = setTimeout(() => {
      this.retired.delete(url);
      this.blocks.delete(url);
    }, Math.min(2147483647, ttlSec * 1000));
    timer.unref();
    this.retired.set(url, timer);
  }
  observe(url: string, height: number, started = this.now()) {
    this.blocks.get(url)?.observe(height, started);
  }

  // Check and charge synchronously, immediately before the physical attempt.
  // Return a completion hook even for reads. Failure never refunds a POST.
  take(url: string, address: string, op: Operation, verified?: string, identity = false) {
    const now = Math.floor(this.now());
    const shared = this.shared(url);
    const owner = shared ? "@instance" : address;
    const id = owner + " " + url;
    const existing = this.debts.get(id);
    if (!existing && this.debts.size >= (op === "control" ? 65536 : 65536 - 256)) return;
    const debt = existing ?? { day: 0, minute: 0 };
    const broadcast = op === "broadcast";
    // Reserve inside both physical limits, even against broadcasts.
    const reserve = op === "control" ? 0 : (shared ? CONTROL : 0) +
      (broadcast ? 0 : op === "nonce" ? BROADCAST : BROADCAST + NONCE);
    const day = Math.max(now * DAY_RATE, debt.day) + POST;
    const minute = Math.max(now * 24, debt.minute) + POST;
    if (day > now * DAY_RATE + (DAY_BURST - reserve) * POST ||
        minute > now * 24 + (MINUTE_BURST - reserve) * POST) return;

    let done = () => {};
    if (op === "confirm" || op === "broadcast") {
      let blocks = this.blocks.get(url);
      if (!blocks) {
        if (this.blocks.size >= 1024) return;
        this.blocks.set(url, blocks = new Blocks(this.now));
      }
      const keys = [op + ":" + owner];
      if (!blocks.available(keys[0]!, broadcast ? 192 : 128)) return;
      if (op === "confirm" && identity) {
        const identityKey = "identity:" + owner;
        if (!blocks.available(identityKey, 3)) return;
        keys.push(identityKey);
      }
      if (op === "confirm" && verified) {
        const signer = keys[0] + " " + verified;
        // Preserve faster chain progress. Only this gateway subdivision
        // can also refill on time, never address or identity-type counts.
        if (!blocks.available(signer, 128) ||
            !this.allowSigner(id + " " + verified, now, blocks.available(signer, 3))) return;
        keys.push(signer);
      }
      done = blocks.begin(keys);
    }

    debt.day = day;
    debt.minute = minute;
    if (!existing) {
      this.debts.set(id, debt);
      const expire = () => {
        const remaining = Math.max(debt.day / DAY_RATE, debt.minute / 24) - this.now();
        if (remaining > 0) setTimeout(expire, Math.ceil(remaining)).unref();
        else this.debts.delete(id);
      };
      setTimeout(expire, 1000).unref();
    }
    return done;
  }
}
