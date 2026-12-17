import { expect, test } from "bun:test";
import { ValidatorLimits } from "./validator.js";

test("the address minute and day windows include reads, confirms and broadcasts", () => {
  let now = 0;
  const limits = new ValidatorLimits(() => now);
  const a = "192.0.2.1";
  let posts = 0;
  const fill = () => {
    let count = 0;
    while (count < 2000) {
      const done = limits.take("a", a, "read");
      if (!done) break;
      done();
      count++;
    }
    posts += count;
    return count;
  };
  expect(fill()).toBe(400);
  for (let i = 0; i < 16; i++) limits.take("a", a, "nonce")!();
  expect(limits.take("a", a, "nonce")).toBeUndefined();
  posts += 16;
  expect(limits.take("a", a, "confirm", "alice")).toBeUndefined();
  for (let i = 0; i < 64; i++) limits.take("a", a, "broadcast")!();
  posts += 64;
  expect(limits.take("b", a, "read")).toBeDefined();
  expect(limits.take("a", "192.0.2.2", "read")).toBeDefined();
  for (let second = 1; second < 60; second++) {
    now = second * 1000;
    fill();
  }
  expect(posts).toBeLessThanOrEqual(1920);
  for (let minute = 1; minute < 1440; minute++) {
    now = minute * 60000;
    fill();
  }
  expect(posts).toBeGreaterThan(180000);
  expect(posts).toBeLessThanOrEqual(190680);
});

test("per-block address ceilings leave space for broadcasts, independent of signer count", () => {
  const limits = new ValidatorLimits();
  for (const op of ["confirm", "broadcast"] as const) {
    for (let i = 0; i < 128; i++) limits.take("a", "ip", op, String(i))!();
    if (op === "confirm") expect(limits.take("a", "ip", op, "new")).toBeUndefined();
  }
  for (let i = 0; i < 64; i++) limits.take("a", "ip", "broadcast")!();
  expect(limits.take("a", "ip", "broadcast")).toBeUndefined();
  expect(limits.take("a", "ip", "read")).toBeDefined();
});

test("only advancing validator observations release identity debt, including outstanding requests", () => {
  let now = 0;
  const limits = new ValidatorLimits(() => now);
  const identity = "verified";
  const call = (ip: string) => limits.take("a", ip, "confirm", identity, true);
  const pending = call("one")!;
  call("one")!();
  call("one")!();
  expect(call("one")).toBeUndefined();
  call("two")!();
  now += 86_400_000;
  for (const height of [10, 10, 9, NaN]) limits.observe("a", height);
  expect(call("one")).toBeUndefined();
  limits.observe("a", 11);
  call("one")!();
  call("one")!();
  expect(call("one")).toBeUndefined();
  pending();
  expect(call("one")).toBeUndefined();
  expect(limits.take("b", "one", "confirm", identity)).toBeDefined();
});

test("fifteen minutes of single-address pairs with two reads and observed three-second blocks", () => {
  for (const [wallets, pairs, validators] of [[1, 5, 15], [50, 10, 20], [50, 10, 3], [10, 5, 3]] as const) {
    let now = 0;
    const limits = new ValidatorLimits(() => now);
    const pool = Array.from({ length: validators }, (_, i) => String(i));
    const send = (op: "read" | "confirm", signer: string) => {
      for (const node of pool) {
        const finish = limits.take(node, "ip", op, signer);
        if (!finish) continue;
        finish();
        return node;
      }
      throw new Error("No eligible validator at " + now);
    };
    for (let i = 0; i < pairs * 900; i++) {
      now = i * 1000 / pairs;
      if (now % 2000 === 0) for (const node of pool) limits.observe(node, Math.floor(now / 3000));
      const key = String(i % wallets);
      send("read", key);
      send("read", key);
      const validator = send("confirm", key);
      limits.take(validator, "ip", "broadcast", key)!();
    }
  }
});

test("a ping started before confirmation completion cannot clear the new block", () => {
  let time = 10;
  const limits = new ValidatorLimits(() => time);
  const confirm = () => limits.take("a", "ip", "confirm", undefined, true);
  for (let i = 0; i < 3; i++) confirm()!();
  time = 20;
  limits.observe("a", 9, 5);
  time = 30;
  limits.observe("a", 10, 25);
  expect(confirm()).toBeUndefined();
  time = 40;
  limits.observe("a", 11, 35);
  expect(confirm()).toBeDefined();
});

test("a shared-address validator charges probes and clients to one physical budget", () => {
  const limits = new ValidatorLimits(() => 0);
  limits.sharedAddress = true;
  expect(limits.control("url")).toBe(true);
  for (let i = 0; i < 391; i++) limits.take("url", String(i), "read")!();
  expect(limits.take("url", "another", "read")).toBeUndefined();
  for (let i = 0; i < 16; i++) limits.take("url", "ip", "nonce")!();
  for (let i = 0; i < 64; i++) limits.take("url", "ip", "broadcast")!();
  expect(limits.take("url", "ip", "broadcast")).toBeUndefined();
  for (let i = 0; i < 8; i++) expect(limits.control("url")).toBe(true);
  expect(limits.control("url")).toBe(false);
  expect(limits.control("other")).toBe(true);
});

test("after a day a continuously busy destination refills at two POSTs/s and never exceeds 190680", () => {
  let now = 0, used = 0;
  const limits = new ValidatorLimits(() => now);
  for (; now < 86400000; now += 60000) {
    for (let n = 0; n < 400; n++) {
      const finish = limits.take("url", "nat", "read");
      if (!finish) break;
      finish();
      used++;
    }
  }
  expect(used).toBeGreaterThan(190000);
  expect(used).toBeLessThanOrEqual(190680);
  for (let i = 0; i < 120; i++) limits.take("url", "nat", "read")!();
  expect(limits.take("url", "nat", "read")).toBeUndefined();
});

test("an app sustains five pairs/s on 94-second blocks without renewing identity-type credit", () => {
  let now = 0;
  const limits = new ValidatorLimits(() => now);
  const pool = Array.from({ length: 20 }, (_, i) => String(i));
  for (let i = 0; i < 3000; i++) {
    now = i * 200;
    if (i % 10 === 0) for (const url of pool) limits.observe(url, Math.floor(now / 94000));
    const url = pool[i % pool.length]!;
    const signer = String(i % 10);
    limits.take(url, "app", "read")!();
    limits.take(url, "app", "nonce")!();
    limits.take(url, "app", "confirm", signer)!();
    limits.take(url, "app", "broadcast", signer)!();
  }
  for (let i = 0; i < 3; i++) limits.take("node", "ip", "confirm", "a", true)!();
  expect(limits.take("node", "ip", "confirm", "a")).toBeUndefined();
  now += 8000;
  expect(limits.take("node", "ip", "confirm", "a", true)).toBeUndefined();
  expect(limits.take("node", "ip", "confirm", "a")).toBeDefined();
});

test("shared control pings retain credit through both rate windows", () => {
  let now = 0;
  const limits = new ValidatorLimits(() => now);
  limits.sharedUrls.add("shared");
  for (; now < 1200000; now += 20) {
    limits.take("shared", "ip", "read");
    if (now % 2000 === 0) expect(limits.control("shared")).toBe(true);
  }
  limits.take("shared", "ip", "read");
  expect(limits.take("shared", "other", "read")).toBeUndefined();
  expect(limits.take("trusted", "other", "read")).toBeDefined();
});
