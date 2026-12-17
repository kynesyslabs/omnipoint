import { Ready } from "./ready.js";

export const MAX_BUFFERED = 16 * 1024;
// Execute rank for the broadcast of a confirmation this instance accepted.
// Every other execute rank, including the default, is an ordinary execute.
export const MATCHED_BROADCAST = -1;

// A release only changes the named client, its network and shared capacity.
// Finite waits are in seconds. Infinite waits need a matching release.
export type Scope = "client" | "network" | "global" | "repeat";
export type Block = { scope: Scope; wait: number };
type Attempt = () => Block | undefined;
type Ticket = { attempt: Attempt; finish: (delay: number) => void };

// Start-time fair queueing for executes. `finish` is the virtual time
// after an owner's last start. Tags live on the limiter's client and
// network records, not on queue entries, so emptying a queue, disconnecting
// or failing fast cannot move an owner ahead of owners that started less.
export type Tag = { finish: number };
export type Occupancy = { network: () => number; client: () => number };
export type Fair = Occupancy & { networkTag: Tag; clientTag: Tag; clock: Tag };

// A returning owner starts no earlier than the current virtual time and
// carries at most this many turns of earlier service (or a stale clock).
const CARRY = 64;
function clamp(tag: Tag, clock: Tag) {
  tag.finish = Math.min(Math.max(tag.finish, clock.finish), clock.finish + CARRY);
}
function charge(tag: Tag, clock: Tag, inOrder: boolean) {
  clamp(tag, clock);
  if (inOrder) clock.finish = Math.max(clock.finish, tag.finish);
  tag.finish++;
}

// Explicit links keep head lookup and arbitrary cancellation constant time
// even after many deletions. Each entry belongs to at most one ring.
class Link {
  next?: this;
  prev?: this;
}
class Ring<T extends Link> {
  head?: T;
  has(item: T) { return !!item.next; }
  add(item: T) {
    if (item.next) return;
    const first = this.head ??= item;
    const last = first.prev ?? first;
    item.next = first;
    item.prev = last;
    first.prev = last.next = item;
  }
  remove(item: T) {
    if (!item.next) return;
    if (item === this.head) this.head = item.next === item ? undefined : item.next as T;
    item.next.prev = item.prev;
    item.prev!.next = item.next;
    item.next = item.prev = undefined;
  }
  rotate(item: T) {
    this.remove(item);
    this.add(item);
  }
}

class Gate extends Link {
  blocked = false;
  timer?: ReturnType<typeof setTimeout>;
  park(wait: number, resume: () => void) {
    this.blocked = true;
    if (wait !== Infinity) {
      this.timer = setTimeout(() => {
        this.reset();
        resume();
      }, Math.max(1, Math.ceil(wait * 1000)));
    }
  }
  release() {
    if (!this.timer) this.blocked = false;
  }
  reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.blocked = false;
  }
}
const idle = () => 0;
// "tag": start-time fair (executes). "held": fewest live positions
// (wallet reads, whose upstream call ends with the client). "ring": rotation.
type Order = "tag" | "held" | "ring";

class Client extends Gate {
  constructor(readonly name: string, readonly held = idle, readonly tag: Tag = { finish: 0 }) { super(); }
  lastService = -Infinity;
  tickets = new Ring<Ticket & Link>();
}
class Network extends Gate {
  clients = new Map<string, Client>();
  ready: Ring<Client> | Ready<Client>;
  constructor(readonly name: string, readonly order: Order, readonly held = idle,
              readonly tag: Tag = { finish: 0 }, readonly clock: Tag = { finish: 0 }) {
    super();
    this.ready = order === "ring" ? new Ring() :
      new Ready<Client>(order === "tag" ? c => c.tag.finish : c => c.held());
  }
}
class Lane extends Gate {
  networks = new Map<string, Network>();
  ready: Ring<Network> | Ready<Network>;
  // Ready networks holding no open execute, in arrival order. Only these
  // may take the reserved final quarter of positions.
  fresh?: Ring<Network>;
  constructor(readonly order: Order = "ring", readonly clock: Tag = { finish: 0 }) {
    super();
    if (order === "tag") {
      this.ready = new Ready<Network>(n => n.tag.finish);
      this.fresh = new Ring();
    } else this.ready = new Ring();
  }
  reserve = new Gate();

  sync(line: Network, client: Client) {
    if (!client.tickets.head || client.blocked) line.ready.remove(client);
    else {
      if (line.order === "tag" && !line.ready.has(client)) clamp(client.tag, line.clock);
      line.ready.add(client);
    }
    this.place(line);
  }

  place(line: Network) {
    if (!line.ready.head || line.blocked) {
      this.ready.remove(line);
      this.fresh?.remove(line);
      return;
    }
    if (this.order === "tag" && !this.ready.has(line)) clamp(line.tag, this.clock);
    this.ready.add(line);
    if (this.fresh) {
      if (line.held()) this.fresh.remove(line);
      else this.fresh.add(line);
    }
  }

  released(network: string, ip: string) {
    super.release();
    this.reserve.release();
    const line = this.networks.get(network);
    if (!line) return;
    line.release();
    // A repeat holder may now qualify for the first-holder reserve.
    const client = line.clients.get(ip);
    client?.release();
    if (client) this.sync(line, client);
    else this.place(line);
  }

  candidate() {
    if (this.blocked) return;
    if (!this.reserve.blocked) return this.ready.head;
    if (this.fresh) {
      // A line that started through another lane since its last sync
      // leaves lazily. Each removal pays for the event that caused it.
      while (this.fresh.head?.held()) this.fresh.remove(this.fresh.head);
      return this.fresh.head;
    }
    const line = this.ready.head;
    return line && !line.held() ? line : undefined;
  }
}

type Book = { counts: Map<string, { clients: Map<string, number>; total: number }>; count: number };
// A queue's total, its distinct clients per network (128) and each
// network's repeat entries beyond one per client (`extra`).
function room(book: Book, network: string, ip: string, capacity: number, extra: number) {
  const counts = book.counts.get(network);
  if (book.count >= capacity) return false;
  if (!counts) return true;
  return counts.clients.has(ip) ? counts.total - counts.clients.size < extra : counts.clients.size < 128;
}

export class Scheduler {
  private lanes: Lane[];
  private book: Book = { counts: new Map(), count: 0 };
  // Matched broadcasts have their own places, so a full confirm queue
  // cannot refuse the second leg of a pair.
  private priority: Book = { counts: new Map(), count: 0 };
  private clock: Tag = { finish: 0 };
  private scheduled = false;
  private cursor = 0;
  private turns: number[];
  get pending() { return this.book.count + this.priority.count > 0; }
  get waitingNetworks() { return this.book.counts.size; }
  hasNetwork(network: string) { return this.book.counts.has(network); }
  get backlogged() { return this.book.count >= 64; }
  waiting(network: string, ip: string) { return this.book.counts.get(network)?.clients.has(ip); }
  // Whether a matched broadcast can take a broadcast-lane place now. When
  // it cannot, it waits in the ordinary lane instead of being refused.
  priorityRoom(network: string, ip: string) { return room(this.priority, network, ip, 512, 64); }
  get priorityWaiting() { return this.priority.count; }
  constructor(private timeout: number, private execute = false) {
    // Executes: lane 0 holds confirms and other executes in start-time fair
    // order. Lane 1 holds broadcasts of confirmations this instance
    // accepted, round-robin by network then client. When both wait they
    // alternate turns. Both spend the same tokens and positions, and both
    // advance the same per-network and per-client tags.
    this.lanes = execute ? [new Lane("tag", this.clock), new Lane("ring", this.clock)]
      : Array.from({ length: 5 }, () => new Lane());
    this.turns = execute ? [1, 0] : [4, 3, 0, 1, 4, 3, 0, 1, 2];
  }

  release(network: string, ip: string) {
    if (!this.pending) return;
    for (const lane of this.lanes) lane.released(network, ip);
    this.wake();
  }

  // A start changes one network's and one client's tag and live
  // positions. Re-place only those entries, in every lane holding them.
  private touch(network: string, ip: string, except?: Lane) {
    for (const lane of this.lanes) {
      if (lane === except) continue;
      const line = lane.networks.get(network);
      if (!line) continue;
      const client = line.clients.get(ip);
      if (client) lane.sync(line, client);
      else lane.place(line);
    }
  }

  private schedule() {
    if (this.scheduled || !this.lanes.some(l => l.candidate())) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.wake();
    });
  }

  // At most one head attempt per wake. A backlog continues in separate
  // turns. A shared blocker stops the lane, never a pass over its heads.
  private wake() {
    for (let i = 0; i < this.turns.length; i++) {
      const rank = this.turns[(this.cursor + i) % this.turns.length]!;
      const lane = this.lanes[rank]!;
      const line = lane.candidate();
      if (!line) continue;
      const client = line.ready.head!;
      const ticket = client.tickets.head!;
      // Only the fair lane's own head moves virtual time. Reserve and
      // broadcast turns still advance the owner's tags.
      const inOrder = lane.order === "tag" && line === lane.ready.head;
      const block = ticket.attempt();
      if (!block) {
        this.cursor = (this.cursor + i + 1) % this.turns.length;
        if (this.execute) {
          charge(line.tag, this.clock, inOrder);
          charge(client.tag, line.clock, line.order === "tag");
        }
        ticket.finish(0);
      } else {
        this.park(lane, line, client, block);
      }
      break;
    }
    this.schedule();
  }

  // Execute lanes wait for the same refills. When one timed gate opens,
  // open the same scope in the other lane too, so the turn order (not
  // timer creation order) decides who takes the refill.
  private unpark(scope: Scope, network: string, ip: string) {
    for (const lane of this.lanes) {
      if (scope === "global") {
        if (lane.timer) lane.reset();
        continue;
      }
      const line = lane.networks.get(network);
      if (!line) continue;
      if (scope === "network" && line.timer) line.reset();
      const client = line.clients.get(ip);
      if (scope === "client" && client?.timer) client.reset();
      if (client) lane.sync(line, client);
      else lane.place(line);
    }
  }

  private park(lane: Lane, line: Network, client: Client, block: Block) {
    const resume = () => {
      lane.sync(line, client);
      this.wake();
    };
    const opened = (next: () => void) => this.execute ? () => {
      this.unpark(block.scope, line.name, client.name);
      next();
    } : next;
    switch (block.scope) {
      case "client": client.park(block.wait, opened(resume)); break;
      case "network": line.park(block.wait, opened(resume)); break;
      case "global": lane.park(block.wait, opened(() => this.wake())); break;
      case "repeat":
        lane.reserve.park(block.wait, () => this.wake());
    }
    lane.sync(line, client);
  }

  admit(network: string, ip: string, signal: AbortSignal, attempt: Attempt,
        queued: () => void, rank = 1, held?: Occupancy, buffered = false, fair?: Fair) {
    // Lane 1 only for an explicit matched broadcast. Everything else is lane 0.
    if (this.execute) rank = rank === MATCHED_BROADCAST ? 1 : 0;
    if (signal.aborted) return 1;
    const lane = this.lanes[rank]!;
    const existing = lane.networks.get(network);
    // Never kick the scheduler on arrival. Use a free turn only if this
    // lane has no eligible predecessor. Do not bypass a local wait.
    const direct = !lane.blocked && !lane.candidate() && !existing;
    const block = direct ? attempt() : undefined;
    if (direct && !block) {
      if (fair) {
        // An uncontended confirm start is in order. It keeps virtual time
        // with a network served alone, so it carries no lead into contention.
        charge(fair.networkTag, this.clock, rank === 0);
        charge(fair.clientTag, fair.clock, rank === 0);
        this.touch(network, ip);
      }
      return 0;
    }
    const ordinary = !this.execute && (rank === 1 || rank === 2);
    if (ordinary && block && block.wait !== Infinity && block.wait > 0.1) return Math.ceil(block.wait);
    const book = this.execute && rank === 1 ? this.priority : this.book;
    const counts = book.counts.get(network) ?? { clients: new Map<string, number>(), total: 0 };
    const n = counts.clients.get(ip) ?? 0;
    const extra = this.execute || rank === 0 || rank >= 3 ? 64 : 56;
    const capacity = this.execute ? (rank === 1 ? 512 : 2048)
      : rank === 4 ? 2176 : rank === 3 ? 2112 : rank === 0 ? 2048 : 1984;
    if (!room(book, network, ip, capacity, extra)) return 1;

    queued();
    const order: Order = fair ? (rank === 0 ? "tag" : "ring") : held ? "held" : "ring";
    const line = existing ?? new Network(network, order, held?.network ?? fair?.network, fair?.networkTag, fair?.clock);
    const client = line.clients.get(ip) ?? new Client(ip, held?.client ?? fair?.client, fair?.clientTag);
    return new Promise<number>(resolve => {
      const finish = (result: number) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        book.count--;
        const left = counts.clients.get(ip)! - 1;
        if (left) counts.clients.set(ip, left);
        else counts.clients.delete(ip);
        if (!--counts.total) book.counts.delete(network);
        if (!result) client.lastService = performance.now();
        client.tickets.remove(ticket);
        if (!client.tickets.head) {
          client.reset();
          line.clients.delete(ip);
        }
        lane.sync(line, client);
        const ring = lane.ready;
        if (!line.clients.size) {
          line.reset();
          lane.networks.delete(network);
        } else if (!result) {
          if (client.tickets.head) line.ready.rotate(client);
          if (line.ready.head) ring.rotate(line);
        }
        if (!lane.networks.size) {
          lane.reset();
          lane.reserve.reset();
        }
        if (this.execute && !result) this.touch(network, ip, lane);
        resolve(result);
      };
      const ticket = Object.assign(new Link(), { attempt, finish });
      const cancel = () => finish(1);
      // A client with a deep FIFO may need several fair turns. Only its
      // own progress extends a buffered execute, with a hard wall deadline.
      const start = performance.now();
      const expire = () => {
        const now = performance.now();
        const remaining = Math.min(start + 24000, client.lastService + this.timeout) - now;
        if (this.execute && buffered && remaining > 0) timer = setTimeout(expire, Math.ceil(remaining));
        else cancel();
      };
      let timer = setTimeout(expire, this.timeout);
      signal.addEventListener("abort", cancel, { once: true });
      book.count++;
      counts.total++;
      counts.clients.set(ip, n + 1);
      book.counts.set(network, counts);
      client.tickets.add(ticket);
      line.clients.set(ip, client);
      lane.networks.set(network, line);
      if (block) this.park(lane, line, client, block);
      else {
        lane.sync(line, client);
        this.schedule();
      }
    });
  }
}


// Bun can dispatch thousands of fully buffered requests in a single turn.
// Yield before body work, without extending the wait for unbounded uploads.
// Only small, declared bodies can wait here, at most 32 MiB plus headroom.
export class Dispatch {
  private used = 0;
  private pending = 0;
  private networks = new Map<string, number>();
  private clients = new Map<string, number>();
  private queue = new Ring<Link & { resume: () => void }>();

  private drain = () => {
    this.used = 0;
    while (this.queue.head && this.used < 32) {
      const job = this.queue.head;
      this.queue.remove(job);
      this.used++;
      job.resume();
    }
    if (this.used) setTimeout(this.drain, 1);
  };

  enter(network: string, ip: string) {
    if (this.used < 32) {
      if (this.used++ === 0) setTimeout(this.drain, 1);
      return true;
    }
    const local = this.networks.get(network) ?? 0;
    const client = this.clients.get(ip) ?? 0;
    // Keep eight places inside each network for clients with no queued turn.
    if (this.pending >= (local ? 2048 : 2112) || local >= (client ? 184 : 192) || client >= 72) return false;
    this.pending++;
    this.networks.set(network, local + 1);
    this.clients.set(ip, client + 1);
    return new Promise<void>(resolve => {
      const drop = (map: Map<string, number>, key: string) => {
        const n = map.get(key)! - 1;
        if (n) map.set(key, n);
        else map.delete(key);
      };
      this.queue.add(Object.assign(new Link(), { resume: () => {
        this.pending--;
        drop(this.networks, network);
        drop(this.clients, ip);
        resolve();
      } }));
    });
  }
}
