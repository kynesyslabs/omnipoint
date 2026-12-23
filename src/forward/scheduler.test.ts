import { expect, test } from "bun:test";
import { Dispatch, Scheduler, MATCHED_BROADCAST, type Fair, type Tag } from "./scheduler.js";
import { loadConfig } from "../config.js";
import { Limiter } from "./client.js";

test("a full queue does no admission work on refusal and one attempt per release", async () => {
  const scheduler = new Scheduler(4000);
  let attempts = 0;
  const controller = new AbortController();
  const submit = (i: number) => scheduler.admit(String(i), "ip", controller.signal, () => {
    attempts++;
    return { scope: "global", wait: Infinity };
  }, () => {}, 0);
  const queued = Array.from({ length: 2048 }, (_, i) => submit(i));
  expect(attempts).toBe(1);
  for (let i = 2048; i < 4096; i++) expect(submit(i)).toBe(1);
  expect(attempts).toBe(1);
  scheduler.release("other", "other");
  expect(attempts).toBe(2);
  controller.abort();
  expect((await Promise.all(queued)).every(n => n === 1)).toBe(true);
});

test("a network parked for slots stays off unrelated releases", async () => {
  const scheduler = new Scheduler(4000);
  let attempts = 0;
  const blocked = scheduler.admit("net", "ip", new AbortController().signal, () => {
    if (++attempts === 1) return { scope: "network", wait: Infinity };
  }, () => {});
  for (let i = 0; i < 2048; i++) scheduler.release(String(i), "ip");
  expect(attempts).toBe(1);
  scheduler.release("net", "another");
  expect(await blocked).toBe(0);
  expect(attempts).toBe(2);
});

test("last 64 first-byte permits take one holder each and are reusable", () => {
  const l = new Limiter(loadConfig([]).limits);
  const slots = Array.from({ length: 448 }, (_, i) => l.acquire(`10.0.${i >> 6}.${i % 64}`)!);
  expect(slots.every(s => s.canWait)).toBe(true);
  for (let i = 0; i < 64; i++) {
    slots.push(l.acquire(`10.1.${i}.1`)!);
    expect(l.acquire(`10.1.${i}.2`)).toBeUndefined();
  }
  expect(l.acquire("192.0.2.1")).toBeUndefined();
  for (const slot of slots) slot.release();
  expect(l.active).toBe(0);
  const again = l.acquire("192.0.2.1")!;
  expect(again.canWait).toBe(true);
  again.release();
});

test("quiet wallet turns survive a backlog of two wallet reads in each of 512 networks", async () => {
  const limiter = new Limiter(loadConfig([]).limits);
  const control = new AbortController();
  const read = async (ip: string) => {
    const slot = limiter.acquire(ip, true)!;
    try {
      return await slot.admit("read", 200, control.signal, { wallet: true });
    } finally { slot.release(); }
  };
  const clients = Array.from({ length: 512 }, (_, i) => "10." + (i >> 8) + "." + (i % 256) + ".1");
  const rounds = clients.flatMap(ip => [0, 1].map(async () => {
    while (!control.signal.aborted) {
      await read(ip);
      await Bun.sleep(5);
    }
  }));
  try {
    await Bun.sleep(1000);
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      expect(await read("192.0.2.1")).toBe(0);
      expect(performance.now() - start).toBeLessThan(1000);
      await Bun.sleep(100);
    }
  } finally {
    control.abort();
    await Promise.all(rounds);
  }
}, 15000);

// Limiter-owned records: tags outlive queue entries, positions are live.
function owners() {
  const networks = new Map<string, { held: number; tag: Tag; clock: Tag }>();
  const clients = new Map<string, { held: number; tag: Tag }>();
  return (net: string, ip: string): Fair => {
    const n = networks.get(net) ?? { held: 0, tag: { finish: 0 }, clock: { finish: 0 } };
    const c = clients.get(ip) ?? { held: 0, tag: { finish: 0 } };
    networks.set(net, n);
    clients.set(ip, c);
    return { network: () => n.held, client: () => c.held, networkTag: n.tag, clientTag: c.tag, clock: n.clock };
  };
}

// One token per `grant()`. A started call may be held (open at the
// validator) or released at once (a disconnect or a fast failure).
function harness(hold: (net: string) => boolean) {
  const scheduler = new Scheduler(4000, true);
  const fair = owners();
  const order: string[] = [];
  let tokens = 0;
  const held = new Map<string, number>();
  const submit = (net: string, ip: string, priority = false, signal = new AbortController().signal) => {
    const owner = fair(net, ip);
    return scheduler.admit(net, ip, signal, () => {
      if (!tokens) return { scope: "global", wait: Infinity };
      tokens--;
      order.push(`${net}/${ip}${priority ? "!" : ""}`);
      if (hold(net)) held.set(net, (held.get(net) ?? 0) + 1);
    }, () => {}, priority ? MATCHED_BROADCAST : 0, undefined, true, {
      ...owner, network: () => held.get(net) ?? 0,
    });
  };
  const grant = (n = 1) => {
    for (let i = 0; i < n; i++) {
      tokens++;
      scheduler.release("tick", "tick");
    }
  };
  return { scheduler, submit, grant, order, held };
}

test("execute turns follow starts, so releasing at once never moves a network ahead", async () => {
  // "fast" disconnects or fails immediately and holds nothing. Under the
  // old live-occupancy key it would have taken every token.
  const h = harness(net => net !== "fast");
  const jobs = [] as (number | Promise<number>)[];
  for (let i = 0; i < 6; i++) jobs.push(h.submit("fast", "f"), h.submit("nat", "n"), h.submit("app", "a"));
  h.grant(9);
  const counts = (net: string) => h.order.filter(o => o.startsWith(net + "/")).length;
  expect([counts("fast"), counts("nat"), counts("app")]).toEqual([3, 3, 3]);
  h.grant(9);
  expect(await Promise.all(jobs)).toEqual(Array(18).fill(0));
});

test("emptying the queue keeps a network's tag, and clients share their network by starts", async () => {
  const h = harness(() => false);
  // Served alone (direct starts), "busy" keeps virtual time. It carries
  // no lead into contention, and gets no second turn before a newcomer.
  h.grant(5);
  for (let i = 0; i < 5; i++) expect(h.submit("busy", "x")).toBe(0);
  const jobs = [h.submit("busy", "x"), h.submit("busy", "x"), h.submit("new", "y"), h.submit("new", "y")];
  h.grant(4);
  expect(h.order.slice(5)).toEqual(["new/y", "busy/x", "new/y", "busy/x"]);
  // Inside one network, a client that started twice waits for its neighbour.
  const inner = [h.submit("shared", "p"), h.submit("shared", "p"), h.submit("shared", "p"), h.submit("shared", "q")];
  h.grant(2 + 4);
  const shared = h.order.filter(o => o.startsWith("shared/"));
  expect(shared.slice(0, 3)).toContain("shared/q");
  expect(await Promise.all([...jobs, ...inner])).toEqual(Array(8).fill(0));
});

test("a matched broadcast passes its client's own queued confirms and alternates with confirms", async () => {
  const h = harness(() => false);
  const confirms = Array.from({ length: 4 }, () => h.submit("nat", "n"));
  const others = Array.from({ length: 4 }, () => h.submit("other", "o"));
  const broadcasts = [h.submit("nat", "n", true), h.submit("far", "w", true)];
  h.grant(4);
  // Broadcast lane first, then confirm lane, alternating while both wait.
  expect(h.order[0]).toBe("nat/n!");
  expect(h.order[2]).toBe("far/w!");
  expect(h.order.filter(o => o.endsWith("!"))).toHaveLength(2);
  h.grant(6);
  expect(await Promise.all([...confirms, ...others, ...broadcasts])).toEqual(Array(10).fill(0));
});

test("the reserve reaches a network holding nothing even when its tag is behind", async () => {
  const scheduler = new Scheduler(4000, true);
  const fair = owners();
  const held = new Map<string, number>();
  let mode: "closed" | "repeat" | "open" = "closed";
  const order: string[] = [];
  const submit = (net: string) => scheduler.admit(net, net, new AbortController().signal, () => {
    if (mode === "closed") return { scope: "global", wait: Infinity };
    // Only networks holding nothing may take the reserved quarter.
    if (mode === "repeat" && held.get(net)) return { scope: "repeat", wait: Infinity };
    order.push(net);
    held.set(net, (held.get(net) ?? 0) + 1);
  }, () => {}, 0, undefined, true, { ...fair(net, net), network: () => held.get(net) ?? 0 });
  held.set("busy1", 3);
  held.set("busy2", 3);
  // The busy networks have the lowest tags, the newcomer the highest.
  fair("late", "late").networkTag.finish = 50;
  const jobs = [submit("busy1"), submit("busy2"), submit("late")];
  mode = "repeat";
  scheduler.release("tick", "tick");
  await Bun.sleep(5);
  expect(order).toEqual(["late"]);
  mode = "open";
  scheduler.release("tick", "tick");
  await Bun.sleep(5);
  expect(await Promise.all(jobs)).toEqual([0, 0, 0]);
  expect(order.slice(1).sort()).toEqual(["busy1", "busy2"]);
});

test("2048-way execute rotation serves a busy waiter once per round with no work on overflow", async () => {
  const scheduler = new Scheduler(4000, true);
  const abort = new AbortController();
  const order: number[] = [];
  let attempts = 0, blocked = true;
  const jobs = Array.from({ length: 2048 }, (_, i) => scheduler.admit(String(i), "ip", abort.signal, () => {
    attempts++;
    if (blocked) return { scope: "global", wait: Infinity };
    order.push(i);
  }, () => {}));
  expect(scheduler.admit("new", "ip", abort.signal, () => { attempts++; return undefined; }, () => {})).toBe(1);
  expect(attempts).toBe(1);
  blocked = false;
  scheduler.release("0", "ip");
  const next = scheduler.admit("0", "ip", abort.signal, () => { order.push(0); return undefined; }, () => {});
  expect(await next).toBe(0);
  expect(order).toEqual([...Array.from({ length: 2048 }, (_, i) => i), 0]);
  expect((await Promise.all(jobs)).every(n => n === 0)).toBe(true);
});

test("only service of the same buffered execute FIFO extends its progress timeout", async () => {
  const scheduler = new Scheduler(150, true);
  let permits = 0;
  const submit = (ip: string, buffered: boolean) => scheduler.admit("net", ip, new AbortController().signal,
    () => {
      if (!permits) return { scope: "global", wait: Infinity };
      permits--;
    }, () => {}, 0, undefined, buffered);
  const first = submit("a", true);
  const buffered = submit("a", true);
  const other = submit("b", true);
  const large = submit("a", false);
  await Bun.sleep(85);
  permits++;
  scheduler.release("net", "a");
  expect(await first).toBe(0);
  expect(await other).toBe(1);
  expect(await large).toBe(1);
  permits++;
  scheduler.release("net", "a");
  expect(await buffered).toBe(0);
});

test("dispatch keeps the last eight network places for clients without a turn", async () => {
  const dispatch = new Dispatch();
  for (let i = 0; i < 32; i++) expect(dispatch.enter("net", "first")).toBe(true);
  const turns = Array.from({ length: 184 }, (_, i) => dispatch.enter("net", String(i % 4)));
  expect(turns.every(Boolean)).toBe(true);
  expect(dispatch.enter("net", "0")).toBe(false);
  for (let i = 0; i < 8; i++) expect(dispatch.enter("net", "new" + i)).toBeTruthy();
  expect(dispatch.enter("net", "another")).toBe(false);
  await Promise.all(turns);
});
