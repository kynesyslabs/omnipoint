import { Scheduler, MAX_BUFFERED, MATCHED_BROADCAST, type Block, type Scope, type Tag } from "./scheduler.js";
import { Replies, executeNetworkSlots, positions, walletSlots } from "./replies.js";
import { isIP } from "node:net";
import type { Limits } from "../types.js";

export function normalizeIp(raw: string): string | undefined {
  if (isIP(raw) === 4) return raw;
  if (isIP(raw) !== 6 || raw.includes("%")) return;
  const ip = new URL(`http://[${raw}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/.exec(ip);
  if (!mapped) return ip;
  return mapped.slice(1).flatMap(hex => {
    const word = parseInt(hex, 16);
    return [word >> 8, word & 255];
  }).join(".");
}

function forwardedIp(hop: string) {
  const match = /^(?:\[([a-fA-F0-9:.]+)\](?::(\d{1,5}))?|([0-9.]+):(\d{1,5}))$/.exec(hop);
  if (!match) return normalizeIp(hop);
  const address = match[1] ?? match[3]!;
  if (isIP(address) !== (match[1] ? 6 : 4) || Number(match[2] ?? match[4]) > 65535) return;
  return normalizeIp(address);
}

export function clientAddress(peer: string, xff: string | null, trusted: Set<string>) {
  let ip = normalizeIp(peer) ?? peer;
  if (xff && trusted.has(ip)) {
    for (const hop of xff.split(",").reverse()) {
      const next = forwardedIp(hop.trim());
      if (!next) break;
      ip = next;
      if (!trusted.has(ip)) break;
    }
  }
  return ip;
}

// Normalize only the limiter key. Proxy trust and transaction identity use the full IP.
export function clientKey(ip: string) {
  if (!ip.includes(":")) return ip;
  const [left, right] = ip.split("::");
  const prefix = left ? left.split(":") : [];
  const suffix = right ? right.split(":") : [];
  const zeros = Array(8 - prefix.length - suffix.length).fill("0");
  return [...prefix, ...zeros, ...suffix].slice(0, 4).join(":") + "::/64";
}

// One aggregate for all resources, including queue turns. The /48 ceiling
// also bounds every contained /56, without granting extra turns for siblings.
export function clientNetwork(ip: string) {
  if (!ip.includes(":")) return ip.split(".").slice(0, 3).join(".");
  const parts = clientKey(ip).split(":");
  return parts.slice(0, 3).join(":");
}

class Budget {
  private last = performance.now();

  constructor(private rps: number, private bps: number,
              private capacity = bps, private burst = rps, private requests = burst, private bytes = capacity) {}

  wait(size: number, now: number, requests = 1) {
    const seconds = (now - this.last) / 1000;
    this.last = now;
    this.requests = Math.min(this.burst, this.requests + seconds * this.rps);
    this.bytes = Math.min(this.capacity, this.bytes + seconds * this.bps);
    return Math.max(0, (requests - this.requests) / this.rps, (size - this.bytes) / this.bps);
  }

  debit(size: number, requests = 1) {
    this.requests -= requests;
    this.bytes -= size;
  }
}

function budgets(l: Limits, scope: "client" | "global") {
  return {

    refusedRead: new Budget(l[`${scope}ReadRps`], l[`${scope}ReadBps`]),
    refusedExecute: new Budget(l[`${scope}ExecuteRps`], l[`${scope}ExecuteBps`]),
    rejected: new Budget(l[`${scope}ReadRps`] + l[`${scope}ExecuteRps`],
                         l[`${scope}ReadBps`] + l[`${scope}ExecuteBps`]),
    read: new Budget(l[`${scope}ReadRps`], l[`${scope}ReadBps`]),
    execute: new Budget(l[`${scope}ExecuteRps`], l[`${scope}ExecuteBps`]),
    reply: {
      read: new Budget(1, l[`${scope}ReadReplyBps`]),
      execute: new Budget(1, 4 * l[`${scope}ExecuteBps`]),
    },
    parse: new Budget(1, l[`${scope}ExecuteBps`]),
    active: 0,
  };
}

function clientBudgets(l: Limits) {
  return {
    ...budgets(l, "client"),
    connect: new Budget(l.clientReadRps, 1),
    pending: 0,
    lastWallet: -Infinity, nextReadUntil: 0,
    forwarding: { read: 0, execute: 0 },
    // Classified executes from admission to release, queued or sent.
    executes: 0,
    executeTag: { finish: 0 } as Tag,
    ingress: new Budget(l.clientReadRps + l.clientExecuteRps, l.clientReadBps + l.clientExecuteBps),
  };
}

type Method = "read" | "execute";

function networkState(l: Limits) {
  // Allow one full body even when the network refill rate is smaller.
  const bucket = (rps: number, bps: number) => new Budget(
    Math.ceil(rps / 4), bps / 4, Math.min(bps, Math.max(l.maxBodyBytes, bps / 4)),
  );
  const buckets = () => ({
    read: bucket(l.globalReadRps, l.globalReadBps),
    execute: bucket(l.globalExecuteRps, l.globalExecuteBps),
  });
  return {
    connect: new Budget(Math.ceil(l.globalReadRps / 4), 1),
    ingress: buckets(), incomplete: buckets(), forward: buckets(), active: 0, pending: 0, finishing: 0,
    uploading: { read: 0, execute: 0 },
    parse: new Budget(1, l.globalExecuteBps / 4),
    reply: {
      read: new Budget(1, l.globalReadReplyBps / 8),
      execute: new Budget(1, l.globalExecuteBps / 2),
    },
    quietAfter: 0, activeReads: new Budget(10, 1),
    forwarding: { read: 0, execute: 0 },
    executeTag: { finish: 0 } as Tag, clientClock: { finish: 0 } as Tag,
  };
}

export class Limiter {
  private ingress: Record<Method, Budget>;
  private incomplete: Record<Method, Budget>;
  private uploading = { read: 0, execute: 0 };
  private forwarding = { read: 0, execute: 0 };
  private readonly overflow: Budget;
  private readonly returningReads: Budget;
  private buffered = 0;
  private readonly networkShares: Record<Method, number>;
  private queues = { read: new Scheduler(1500), execute: new Scheduler(4000, true) };
  private shares: Record<Method, number>;

  // Before the first body chunk there is no method to reserve against.
  private pending = 0;
  private readonly uploadsPerClass: number;
  private replies: Replies;
  private groups = new Map<string, ReturnType<typeof networkState>>();
  private idleGroups = new Set<string>();
  private networks = new Map<string, number>();
  private clients = new Map<string, ReturnType<typeof clientBudgets>>();
  // Only idle clients can be evicted. Map order tracks their last release.
  private idle = new Set<string>();
  private global: ReturnType<typeof budgets>;

  constructor(private limits: Limits, private management = false) {
    // Reserve up to 64 MiB for incomplete bodies, independent of forwarding.
    this.uploadsPerClass = Math.max(1, Math.min(1024, Math.floor(32 * 1024 ** 2 / limits.maxBodyBytes)));
    this.shares = management ? { read: limits.globalConcurrency, execute: 0 } : positions(limits);
    this.overflow = new Budget(limits.globalExecuteRps, 1, 1, Math.ceil(limits.globalExecuteRps / 4), 0);
    this.returningReads = new Budget(Math.max(1, Math.floor(limits.globalReadRps / 10)), 1);
    this.networkShares = {
      read: Math.max(1, Math.min(12, Math.floor(this.shares.read / 12))),
      execute: executeNetworkSlots(limits),
    };
    this.replies = new Replies(limits);
    const uploads = () => ({
      read: new Budget(limits.globalReadRps, limits.globalReadBps),
      execute: new Budget(limits.globalExecuteRps, limits.globalExecuteBps),
    });
    this.ingress = uploads();
    this.incomplete = uploads();
    this.global = budgets(limits, "global");
  }

  get active() { return this.global.active; }
  get tracked() { return this.clients.size; }
  // Broadcasts waiting in the broadcast lane, each holding one claimed receipt.
  get broadcastLane() { return this.queues.execute.priorityWaiting; }

  acquire(address: string, allowBuffered = false) {
    const ip = clientKey(address);
    const network = clientNetwork(ip);
    const count = this.networks.get(network) ?? 0;
    const networkAvailable = this.management || count < 8 * this.limits.clientConcurrency;

    let client = this.clients.get(ip);
    if (!client) {
      if (this.clients.size >= this.limits.maxClients) {
        const oldest = this.idle.values().next().value;
        if (!oldest) return;
        this.idle.delete(oldest);
        this.clients.delete(oldest);
      }
      client = clientBudgets(this.limits);
      this.clients.set(ip, client);
    }
    const concurrent = this.limits.clientConcurrency;
    // Executes stop at `concurrent + 56` once classified (admit below), so
    // the last 24 buffered places always remain for the same client's reads.
    if (client.active >= concurrent + (allowBuffered ? 64 + 24 : 0)) return;
    let group = this.groups.get(network);
    const pending = networkAvailable && this.pending < (group?.pending ? 448 : 512) &&
      client.pending < concurrent;
    if (!pending && !allowBuffered) {
      if (!client.active) this.idle.add(ip);
      return;
    }
    if (!group) {
      if (this.groups.size >= this.limits.maxClients) {
        const oldest = this.idleGroups.values().next().value;
        if (oldest === undefined) return;
        this.idleGroups.delete(oldest);
        this.groups.delete(oldest);
      }
      group = networkState(this.limits);
      this.groups.set(network, group);
    }
    group.active++;
    this.idleGroups.delete(network);
    this.idle.delete(ip);
    if (networkAvailable) this.networks.set(network, count + 1);
    if (pending) { this.pending++; client.pending++; group.pending++; }
    client.active++;
    this.global.active++;
    let released = false;
    type Kind = "read" | "execute" | "rejected" | "refusedRead" | "refusedExecute";
    const delay = (kind: Kind, size: number, requests = 1) => {
      const now = performance.now();
      return Math.ceil(Math.max(client[kind].wait(size, now, requests),
                                this.global[kind].wait(size, now, requests),
                                !this.management && (kind === "read" || kind === "execute")
                                  ? group.forward[kind].wait(size, now, requests) : 0));
    };
    const debit = (kind: Kind, size: number, requests = 1) => {
      client[kind].debit(size, requests);
      this.global[kind].debit(size, requests);
      if (!this.management && (kind === "read" || kind === "execute")) {
        group.forward[kind].debit(size, requests);
      }
    };
    let declared = 0;
    let observed = 0;
    let upload: Method | undefined;
    let upstream: Method | undefined;
    let waiting = pending;
    let finishingSmall = false;
    let transient = false;
    const bufferedTurn = () => {
      if (transient) return true;
      if (!allowBuffered || this.buffered >= 512) return false;
      this.buffered++;
      return transient = true;
    };
    let ownsUpload = true;
    let started = false;
    let clientPaid = false;
    let settled = false;
    // Small buffered bodies may wait for shared tokens in the fair queue.
    // All scopes are rechecked on the actual forwarding turn.
    // A synchronized NAT can finish 50 reads and 100 execute legs before
    // ingress refills. Bound the advance by one client burst. Every leg pays.
    const clientIngressWait = (bytes: number, now: number, execute: boolean) => {
      const bounded = declared > 0 && declared <= MAX_BUFFERED && bytes <= declared;
      const advance = execute && allowBuffered && bounded ? Math.min(64, this.limits.clientExecuteRps) : 0;
      return client.ingress.wait(bytes, now, 1 - advance);
    };
    const canDefer = (seconds: number, bytes: number) => !seconds ||
      (allowBuffered && bytes <= MAX_BUFFERED && seconds <= 0.1);
    const ingressDelay = (kind: Method, size: number, now: number) =>
      Math.max(this.ingress[kind].wait(size, now),
               this.management ? 0 : group.ingress[kind].wait(size, now));
    // Refusal pressure gates new uploads only. A body already in the
    // fair queue must be able to use the next admission token.
    const refusalDelay = (kind: Method, size: number, now: number) =>
      Math.max(this.incomplete[kind].wait(size, now),
        this.management ? 0 : group.incomplete[kind].wait(size, now));
    const select = (kind: Method) => {
      if (upload) return 0;
      const localUploads = group.uploading[kind];
      const pool = this.uploadsPerClass;
      const available = pending && localUploads < Math.max(1, Math.floor(pool / 8)) &&
        this.uploading[kind] < pool - (localUploads ? Math.floor(pool / 4) : 0);
      if (!available && !bufferedTurn()) return 1;
      const now = performance.now();
      const local = client[kind].wait(declared, now);
      const shared = Math.max(ingressDelay(kind, declared, now), refusalDelay(kind, declared, now));
      if (!canDefer(local, declared) || !canDefer(shared, declared)) return Math.ceil(Math.max(local, shared));
      // Once the first packet is present the overflow pool itself covers
      // the entire declared small body, even without a first-byte permit.
      finishingSmall = !available && declared > 0 && declared <= MAX_BUFFERED &&
        group.finishing < 64 && this.buffered <= 448;
      if (finishingSmall) group.finishing++;
      if (waiting) { this.pending--; client.pending--; group.pending--; }
      upload = kind;
      waiting = available;
      if (waiting) { this.uploading[kind]++; group.uploading[kind]++; }
      return 0;
    };
    // Incomplete uploads may have observed the same available tokens before
    // cancellation. Recheck both scopes so simultaneous releases cannot drive
    // the shared bucket into debt for many seconds. A single over-cap chunk
    // still incurs its full byte debt.
    const settleIncomplete = () => {
      if (!started || settled) return;
      settled = true;
      const now = performance.now();
      if (!clientPaid) {
        client.ingress.wait(observed, now);
        client.ingress.debit(observed);
      }
      if (!upload) return;
      const global = this.incomplete[upload];
      const local = group.incomplete[upload];
      const blocked = global.wait(observed, now);
      const localBlocked = !this.management && local.wait(observed, now);
      const capacity = upload === "read" ? this.limits.globalReadBps : this.limits.globalExecuteBps;
      if ((blocked || localBlocked) && observed <= capacity) return;
      if (!this.management) local.debit(observed);
      global.debit(observed);
    };
    const finishUpload = () => {
      if (!ownsUpload) return;
      ownsUpload = false;
      if (transient) this.buffered--;
      if (finishingSmall) group.finishing--;
      if (!networkAvailable) return;
      const remaining = this.networks.get(network)! - 1;
      if (remaining) this.networks.set(network, remaining);
      else this.networks.delete(network);
      if (!waiting) return;
      if (upload) { this.uploading[upload]--; group.uploading[upload]--; }
      else { this.pending--; client.pending--; group.pending--; }
    };
    let reply: ReturnType<Replies["reserve"]>;
    let quiet = false, sparse = false, wallet = false, bulk = false;
    const replyBudgets = [client.reply, group.reply, this.global.reply];
    const chargeReply = (kind: Method, bytes: number) => {
      if (!Number.isFinite(bytes) || bytes < 0) bytes = this.limits.maxReplyBytes;
      for (const scope of replyBudgets) {
        const budget = scope[kind];
        budget.wait(0, performance.now(), 0);
        budget.debit(Math.min(bytes, this.limits.maxReplyBytes), 0);
      }
    };
    const outputWait = (kind: Method, now: number) =>
      !wallet && !this.management
        ? Math.max(...replyBudgets.map(b => b[kind].wait(1, now, 0))) : 0;
    // Only a network idle for at least 200 ms can use the protected refill.
    // All turns still spend the ordinary global and network budgets.
    const wake = () => {
      // Client slots and reply bytes are shared across classes.
      this.queues.execute.release(network, ip);
      this.queues.read.release(network, ip);
    };
    // Execute positions and their full reply reservations move together.
    // Once handed to the stream, keep the same owners live through drain.
    let executing = false;
    const finish = () => {
      if (executing) client.executes--;
      if (upstream) {
        this.forwarding[upstream]--;
        group.forwarding[upstream]--;
        client.forwarding[upstream]--;
        wake();
      } else finishUpload();
      if (--group.active === 0) this.idleGroups.add(network);
      this.global.active--;
      if (--client.active === 0) this.idle.add(ip);
    };
    let drained = false;
    const executeDrained = () => {
      drained = true;
      if (released) finish();
    };
    const tryAdmit = (kind: Method, size: number): Block | undefined => {
      if (this.forwarding[kind] >= this.shares[kind] ||
          this.forwarding.read + this.forwarding.execute >= this.limits.globalConcurrency)
        return { scope: "global", wait: Infinity };
      const execute = kind === "execute";
      const slots = wallet || execute ? walletSlots(this.limits, !execute) : concurrent;
      const readLimit = wallet ? Math.max(concurrent, slots - 2) + Math.min(2, client.forwarding.execute) : concurrent;
      if (client.forwarding[kind] >= (execute ? slots : readLimit))
        return { scope: "client", wait: Infinity };
      // When several readers share a network, leave its last capped
      // position for a client returning after a pause.
      const keep = wallet && !sparse && group.forwarding.read > client.forwarding.read ? 1 : 0;
      const networkLimit = wallet ? Math.max(this.networkShares.read, slots - keep) : this.networkShares[kind];
      if (!this.management && group.forwarding[kind] >= networkLimit)
        return { scope: "network", wait: Infinity };
      if (execute && group.forwarding.execute && this.forwarding.execute >= Math.ceil(this.shares.execute * 0.75))
        return { scope: "repeat", wait: Infinity };

      const now = performance.now();
      const output = (scope: typeof client.reply) =>
        wallet || this.management ? 0 : scope[kind].wait(1, now, 0);
      const local = Math.max(client[kind].wait(size, now), output(client.reply));
      if (local) return { scope: "client", wait: local };
      const net = this.management ? 0 : Math.max(group.forward[kind].wait(size, now), output(group.reply),
        upload && !settled ? group.ingress[upload].wait(observed, now) : 0);
      if (net) return { scope: "network", wait: net };
      // Leave one immediately spendable turn for a quiet network when
      // wallet reads are backlogged. It still pays the same global rate.
      const need = kind === "read" && !quiet && this.limits.globalReadRps >= 10 &&
        this.queues.read.backlogged ? 2 : 1;
      const shared = Math.max(this.global[kind].wait(size, now, need), output(this.global.reply),
        upload && !settled ? this.ingress[upload].wait(observed, now) : 0);
      if (shared) return { scope: "global", wait: shared };
      if (!this.management) {
        let scope: Scope = "global";
        reply = this.replies.reserve(kind, ip, network, {
          wallet, bulk, blocked: reason => { scope = reason; },
          onRelease: execute ? executeDrained : wake,
          charge: wallet ? undefined : bytes => chargeReply(kind, bytes),
        });
        if (!reply) return { scope, wait: Infinity };
      }
      if (!settled && upload) {
        this.ingress[upload].debit(observed);
        if (!this.management) group.ingress[upload].debit(observed);
      }
      settled = true;
      client[kind].debit(size);
      this.global[kind].debit(size);
      if (!this.management) group.forward[kind].debit(size);
      finishUpload();
      upstream = kind;
      // A transition from either execute operation to a small read gets
      // one read turn. No execute decision depends on this state.
      if (execute) client.nextReadUntil = now + 10000;
      client.forwarding[kind]++;
      group.forwarding[kind]++;
      this.forwarding[kind]++;
    };

    const admit = (kind: Method, size: number, signal?: AbortSignal,
                   profile?: { wallet?: boolean; height?: boolean; bulk?: boolean; priority?: boolean }) => {
      if (upstream) {
        // Failover holds its original slot and reservation, but costs another attempt.
        const now = performance.now();
        const wait = Math.max(delay(kind, size), Math.ceil(outputWait(kind, now)));
        if (!wait) debit(kind, size);
        return wait;
      }
      const now = performance.now();
      const execute = kind === "execute";
      if (execute && !executing && !this.management) {
        // An execute backlog never takes the places kept for reads. A
        // broadcast holding its confirm's receipt is a place that confirm
        // already paid for: its own client's confirm backlog cannot refuse
        // it. Such broadcasts are bounded by the network's unspent
        // receipts, and all requests still by `acquire` (64 + 24 buffered).
        if (client.executes >= concurrent + 56 && !profile?.priority) return 1;
        executing = true;
        client.executes++;
      }
      const priority = execute && !!profile?.priority;
      wallet = !execute && !!(profile?.wallet || profile?.height);
      bulk = !execute && !!profile?.bulk;
      const local = client[kind].wait(size, now);
      const defer = signal && canDefer(local, size);
      const wait = Math.max(defer ? 0 : local, started ? clientIngressWait(observed, now, execute) : 0);
      if (wait) return Math.ceil(wait);
      // A completed body spends ingress even on a queue timeout. Spend
      // forwarding tokens on its turn so queued wallets can share refills.
      if (started) {
        client.ingress.debit(observed);
        clientPaid = true;
      }
      const run = () => tryAdmit(kind, size);
      if (!signal || this.management || (size > MAX_BUFFERED && !waiting)) {
        // A transient upload cannot wait with a large body. It also must
        // never take a queued network's turn through the direct path.
        if (execute && this.queues.execute.pending) return 1;
        const delay = run()?.wait ?? 0;
        return delay === Infinity ? 1 : Math.ceil(delay);
      }
      const queue = this.queues[kind];
      // A synchronized burst can queue more distinct turns than can
      // clear before the deadline. Above a quarter second of outstanding
      // turns, admit additional networks at the refill rate. Existing
      // waiters don't need a second entry and can't lock out newcomers.
      // Matched broadcasts are bounded by accepted confirmations instead:
      // each holds one claimed receipt from its own network's confirm.
      const turns = queue.waitingNetworks + 1 - Math.ceil(this.limits.globalExecuteRps / 4);
      if (execute && !priority && turns > 0 && !queue.hasNetwork(network) && this.global.execute.wait(size, now, turns)) {
        if (this.overflow.wait(0, now)) return 1;
        this.overflow.debit(0);
      }
      sparse = wallet && now - client.lastWallet >= 1500;
      const sequential = wallet && !profile?.height && !client.forwarding.read &&
        !queue.waiting(network, ip) && !group.activeReads.wait(0, now);
      const active = sequential && now < client.nextReadUntil;
      if (active) client.nextReadUntil = 0;
      const returning = sequential && !active && now - client.lastWallet < 2500 && !this.returningReads.wait(0, now);
      if (wallet) client.lastWallet = now;
      if (returning) this.returningReads.debit(0);
      if (active || returning) group.activeReads.debit(0);
      quiet = wallet && !profile?.height && (active || returning || now >= group.quietAfter);
      if (quiet) group.quietAfter = now + 10000;
      const held = {
        network: () => group.forwarding[kind], client: () => client.forwarding[kind],
      };
      // A matched broadcast holds its receipt either way. When the broadcast
      // lane (or its network's share of it) is full, it waits in the fair
      // lane instead of being refused after its confirm succeeded.
      const lane1 = priority && queue.priorityRoom(network, ip);
      return queue.admit(network, ip, signal, run, () => {
        if (size <= MAX_BUFFERED) finishUpload();
      }, execute ? (lane1 ? MATCHED_BROADCAST : 0) : active ? 4 : quiet ? 3 : wallet ? 0 : bulk ? 2 : 1,
      wallet ? held : undefined, size <= MAX_BUFFERED, execute ? {
        ...held, networkTag: group.executeTag, clientTag: client.executeTag, clock: group.clientClock,
      } : undefined);
    };
    return {
      connect: () => {
        const now = performance.now();
        const wait = Math.max(Math.ceil(client.connect.wait(0, now)), Math.ceil(client.ingress.wait(0, now, 0)),
          Math.ceil(group.connect.wait(0, now)));
        if (!wait) {
          client.connect.debit(0);
          group.connect.debit(0);
        }
        return wait;
      },
      get canWait() { return waiting; },
      uploadWait: () => waiting ? true : finishingSmall ? 150 : false,
      start: (size: number, known?: Method) => {
        if (!pending && !bufferedTurn()) return 1;
        declared = size;
        const check = (kind: Method) => {
          const now = performance.now();
          const local = allowBuffered ? client[kind].wait(size, now) : delay(kind, size);
          const wait = Math.max(local, refusalDelay(kind, size, now));
          return canDefer(wait, size) ? 0 : Math.ceil(wait);
        };
        const wait = check(known ?? "read");
        if (wait && (known || check("execute"))) return wait;
        const denied = Math.ceil(clientIngressWait(size, performance.now(), known !== "read"));
        if (denied) return denied;
        started = true;
        return known ? select(known) : 0;
      },
      select,
      provisional: (bytes: number) => {
        observed += bytes;
        return Math.ceil(clientIngressWait(observed, performance.now(), true));
      },
      receive: (bytes: number, hint: Method = "read") => {
        observed += bytes;
        const denied = select(hint);
        if (denied) return denied;
        const now = performance.now();
        if (finishingSmall && observed > MAX_BUFFERED) return 1;
        const shared = ingressDelay(upload!, observed, now);
        return Math.ceil(Math.max(clientIngressWait(observed, now, upload === "execute"),
                                  canDefer(shared, observed) ? 0 : shared));
      },
      parseDelay: () => {
        if (observed <= MAX_BUFFERED) return 0;
        // Ambiguous and malformed large bodies also pay before classification.
        const scopes = [client.parse, group.parse, this.global.parse];
        const now = performance.now();
        const wait = Math.max(...scopes.map(b => b.wait(observed, now, 0)));
        if (!wait) for (const b of scopes) b.debit(observed, 0);
        return Math.ceil(wait);
      },
      discard: (response: Response) => reply!.discard(response),
      refuseEnvelope: () => {
        settled = true;
        const kind = upload === "execute" ? "refusedExecute" : "refusedRead";
        const wait = delay(kind, observed);
        if (!wait) debit(kind, observed);
        return wait;
      },
      rejectBody: (size: number) => {
        started = true;
        observed = Math.min(size, this.limits.maxBodyBytes);
        settleIncomplete();
      },
      reject: () => {
        const wait = delay("rejected", observed);
        if (!wait) debit("rejected", observed);
        else if (observed) debit("rejected", observed, 0);
        return wait;
      },
      charge: (kind: Method, size: number) => {
        const result = admit(kind, size);
        if (typeof result !== "number") throw new Error("Synchronous charge cannot queue");
        return result;
      },
      admit,
      buffer: async (response: Response, signal: AbortSignal,
                     inspect: (bytes?: ArrayBuffer) => void, stalled: () => void) => {
        const result = await reply!.buffer(response, signal, inspect, stalled);
        reply = undefined; // The downstream stream owns the reservation now.
        return result;
      },
      release: () => {
        if (released) return;
        released = true;
        settleIncomplete();
        if (upstream === "execute" && !drained) {
          // A still-owned reservation calls finish synchronously. Otherwise
          // stream completion or cancellation is responsible for it.
          reply?.release();
          return;
        }
        reply?.release();
        finish();
      },
    };
  }
}
