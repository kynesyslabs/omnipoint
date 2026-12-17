import type { Scope } from "./scheduler.js";
import type { Limits } from "../types.js";
import { readBody, OverBudget } from "./proxy.js";

type Method = "read" | "execute";

// Keep the original quarter for smaller configurations. Beyond the
// original read budget, grow executes until the pools reach parity.
function executeShare(total: number, readBase: number) {
  return Math.max(Math.ceil(total / 4), Math.min(total - readBase, Math.floor(total / 2)));
}

export function positions(limits: Limits) {
  const total = limits.globalConcurrency;
  const execute = executeShare(total, 144);
  return { read: total === 1 ? 1 : total - execute, execute };
}

export function walletSlots(limits: Limits, read: boolean) {
  const pool = positions(limits);
  return Math.max(limits.clientConcurrency, Math.min(3 * limits.clientConcurrency,
    read ? Math.floor(pool.read / 6) : Math.min(21, Math.floor(pool.execute * 7 / 16))));
}

export function executeNetworkSlots(limits: Limits) {
  return Math.min(2 * walletSlots(limits, false), Math.max(1, Math.floor(positions(limits).execute / 6)));
}

// Count one debt per interrupted large response, independent of host
// socket activity. Hold it for the cooldown even after JS releases the
// stream. Separate debt by actual size so overruns from already admitted
// multi-MiB streams cannot consume the smaller pages' reservation.
export class DrainGuard {
  private stalled = new Map<string, number>();
  private large = 0;
  private medium = 0;
  private pages = 0;
  constructor(private budget: number) {}

  stall(network: string, bytes: number) {
    const count = this.stalled.get(network) ?? 0;
    this.stalled.set(network, count + 1);
    const bucket = bytes > 4 * 1024 ** 2 ? "large" : bytes > 1024 ** 2 ? "medium" : "pages";
    this[bucket] += bytes;
    setTimeout(() => {
      this[bucket] -= bytes;
      const left = this.stalled.get(network)! - 1;
      if (left) this.stalled.set(network, left);
      else this.stalled.delete(network);
    }, 60000).unref();
  }

  blocked(network: string, bytes: number): Scope | undefined {
    if (this.stalled.has(network)) return "network";
    // A chunked response crosses the page tier before its final size is
    // known. Large transfers must also fit the remaining total allowance.
    const total = this.large + this.medium + this.pages;
    if (bytes <= 1024 ** 2) {
      if (this.pages && this.pages + bytes > this.budget / 4) return "global";
    } else if (bytes <= 4 * 1024 ** 2) {
      if (this.medium && this.medium + bytes > this.budget / 6) return "global";
    } else if (total && (this.large + bytes > this.budget * 7 / 12 || total + bytes > this.budget)) {
      return "global";
    }
  }
}

export class Replies {
  private drain: DrainGuard;
  private readCount = 0;
  private reserved: number;
  private used = { read: 0, execute: 0 };
  private clients = new Map<string, number>();
  private counts = new Map<string, number>();
  private networks = new Map<string, { bytes: number; count: number; large: boolean }>();

  constructor(private limits: Limits) {
    const execute = Math.min(limits.maxReplyBytes, limits.maxExecuteReplyBytes);
    const total = limits.globalReplyBytes;
    this.reserved = Math.max(execute, Math.floor(total / 4), total - 144 * 1024 ** 2);
    this.drain = new DrainGuard(Math.floor((total - this.reserved) * 2 / 3));
  }

  reserve(kind: Method, client: string, network: string, options: {
    blocked?: (scope: Scope) => void;
    onRelease?: () => void;
    wallet?: boolean;
    bulk?: boolean;
    charge?: (bytes: number) => void;
  } = {}) {
    const { wallet, bulk, charge, onRelease } = options;
    const { globalReplyBytes, clientReplyBytes, maxReplyBytes, maxExecuteReplyBytes } = this.limits;
    const execute = Math.min(maxReplyBytes, maxExecuteReplyBytes);
    const reserved = this.reserved;
    const read = kind === "read";
    const pool = read ? globalReplyBytes - reserved : reserved;
    const limit = read ? Math.min(maxReplyBytes, wallet ? 16384 : Infinity) : execute;
    const initial = read ? Math.min(limit, 128 * 1024) : execute;
    const key = kind + ":" + network;
    const owner = kind + ":" + client;
    const held = this.networks.get(key) ?? { bytes: 0, count: 0, large: false };
    const count = this.counts.get(owner) ?? 0;
    let scope: Scope = "global";
    const deny = (reason: Scope) => { options.blocked?.(reason); return undefined; };
    // Include replies already handed to the socket in every occupancy test.
    // Leave room for wallet reads even when every ordinary reader stalls.
    if (read && this.readCount >= (wallet ? Math.max(192, positions(this.limits).read) : 144)) return deny("global");
    const slots = wallet || !read ? walletSlots(this.limits, read) : this.limits.clientConcurrency;
    if (count >= slots) return deny("client");
    const holders = read ? (wallet ? Math.max(12, slots) : 8) : executeNetworkSlots(this.limits);
    if (held.count >= holders) return deny("network");
    if (read && !wallet && held.large) return deny("network");
    if (!read && held.count && this.used.execute / execute >= Math.ceil(Math.floor(pool / execute) * 0.75))
      return deny("repeat");
    const headroom = Math.min(Math.floor(pool / 8), Math.max(0, pool - maxReplyBytes));
    const local = maxReplyBytes + Math.min(headroom, 12 * 128 * 1024);
    let size = 0;
    let large = false;
    const grow = (next: number) => {
      if (next <= size) return true;
      const delta = next - size;
      const used = this.clients.get(client) ?? 0;
      const growing = next > initial;
      if (growing && held.large && !large) return false;
      const keep = read && !wallet ? headroom : 0;
      if (used + delta > clientReplyBytes) scope = "client";
      else if (read && held.bytes + delta > local) scope = "network";
      else if (this.used[kind] + delta > pool - keep) scope = "global";
      else {
        this.used[kind] += delta;
        this.clients.set(client, used + delta);
        held.bytes += delta;
        if (growing) large = held.large = true;
        size = next;
        return true;
      }
      return false;
    };
    // Known variable-size calls reserve before contacting the validator.
    if (!grow(bulk ? limit : initial)) return deny(scope);
    if (read) this.readCount++;
    this.counts.set(owner, count + 1);
    held.count++;
    this.networks.set(key, held);

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.used[kind] -= size;
      const remaining = this.clients.get(client)! - size;
      if (remaining) this.clients.set(client, remaining);
      else this.clients.delete(client);
      held.bytes -= size;
      if (large) held.large = false;
      if (read) this.readCount--;
      held.count--;
      const left = this.counts.get(owner)! - 1;
      if (left) this.counts.set(owner, left);
      else this.counts.delete(owner);
      if (!held.bytes) this.networks.delete(key);
      onRelease?.();
    };

    const discard = (response: Response) => {
      const length = response.headers.get("content-length");
      charge?.(length === null ? limit : Number(length) || 0);
      response.body?.cancel().catch(() => {});
    };
    const drain = this.drain;
    return {
      release, discard,
      async buffer(upstream: Response, signal: AbortSignal,
                   inspect?: (bytes: ArrayBuffer | undefined) => void, stalled?: () => void) {
        const declared = Number(upstream.headers.get("content-length"));
        // Bulk methods reserve their worst case but often return a tiny page.
        // Apply socket pressure to actual bytes, including chunked replies.
        const permit = (length: number) => {
          if (length <= initial) return true;
          if (read && drain.blocked(network, length)) return false;
          return grow(length);
        };
        if (declared <= limit && !permit(declared)) {
          discard(upstream);
          throw new OverBudget(1);
        }
        let received = 0;
        let bytes;
        try {
          bytes = await readBody(upstream, limit, chunk => {
            received += chunk.byteLength;
            return received > limit || permit(received) ? 0 : 1;
          }, 30000);
        } catch (error) {
          // A cancelled chunked reply may already have been produced in full.
          charge?.(Math.max(received, declared || limit));
          throw error;
        }
        charge?.(Math.max(received, declared));
        inspect?.(bytes);
        if (!bytes?.byteLength || signal.aborted) {
          release();
          return new Response(null, upstream);
        }

        const body = new ReadableStream(replySource(bytes, signal, release, () => {
          if (read && received > initial) drain.stall(network, received);
          stalled?.();
        }));
        return new Response(body, upstream);
      },
    };
  }
}

// Allow slow starts, then require 256 KiB/s overall even with regular progress.
export function replySource(bytes: ArrayBuffer, signal: AbortSignal, release: () => void,
                            stalled?: () => void) {
  type Sink = Pick<ReadableStreamDirectController, "write" | "flush" | "close">;
  let sink: Sink | undefined;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearTimeout(deadline);
    signal.removeEventListener("abort", abort);
    release();
  };
  const abort = () => {
    finish();
    sink?.close(new Error("Downstream reply interrupted"));
  };
  const timeout = () => {
    stalled?.();
    abort();
  };
  const timer = setTimeout(timeout, 2000);
  const deadline = setTimeout(timeout, Math.max(12000, bytes.byteLength / 256));
  signal.addEventListener("abort", abort, { once: true });
  return {
    type: "direct" as const,
    async pull(controller: Sink) {
      sink = controller;
      try {
        for (let offset = 0; !finished && offset < bytes.byteLength; offset += 65536) {
          const chunk = new Uint8Array(bytes, offset, Math.min(65536, bytes.byteLength - offset));
          if (!await controller.write(chunk) || finished) break;
          timer.refresh();
        }
        if (!finished) await controller.flush(true);
      } finally {
        finish();
      }
    },
    cancel: finish,
  };
}
