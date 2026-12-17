import { expect, test } from "bun:test";
import { Web2Guard, privateAddress, web2Targets } from "./web2.js";
import { confirmation, transaction } from "../../test/wallet.js";

function web2(url: string) {
  const t = transaction("h") as any;
  t.content.type = "web2Request";
  t.content.data = ["web2Request", { message: { web2Request: { raw: { url }, result: { targetUrl: url } } } }];
  return t;
}

function work(...urls: string[]) {
  const t = transaction("w") as any;
  t.content.type = "demoswork";
  t.content.data = ["demoswork", { operationOrder: [], operations: {}, steps: Object.fromEntries(urls.map((url, i) => [
    "step_" + i, { context: "web2", content: { raw: { url, method: "GET" } }, critical: false, depends_on: [] },
  ])) }];
  return t;
}

test("private, loopback, link-local and embedded forms are recognised", () => {
  for (const ip of ["127.0.0.1", "10.2.3.4", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "ff02::1", "::ffff:10.0.0.1",
    "64:ff9b::a00:1", "2002:a00:1::1", "::7f00:1"]) {
    expect(privateAddress(ip)).toBe(true);
  }
  for (const ip of ["93.184.216.34", "203.0.113.10", "2606:4700::1111", "64:ff9b::5db8:d822"]) {
    expect(privateAddress(ip)).toBe(false);
  }
});

test("decodes only the SDK web2Request and DemosWork shapes, in confirms and broadcast proofs", () => {
  expect(web2Targets(web2("https://a.example/"))).toEqual(["https://a.example/", "https://a.example/"]);
  expect(web2Targets(work("http://b.example/", "http://c.example/"))).toEqual(["http://b.example/", "http://c.example/"]);
  const proof = confirmation("h", "aa") as any;
  proof.response.data.transaction = web2("http://d.example/");
  expect(web2Targets(proof)).toContain("http://d.example/");
  expect(web2Targets(proof.response)).toContain("http://d.example/");
  expect(web2Targets(transaction("native"))).toEqual([]);
  expect(web2Targets({ content: { data: ["web2Request", "opaque"] } })).toEqual([]);
});

test("validator addresses on any port, by address or by name, are refused", async () => {
  const lookups: string[] = [];
  const guard = new Web2Guard(() => ["http://203.0.113.10:53550", "https://node.example:443/"], "0.0.0.0", async host => {
    lookups.push(host);
    return ({
      "node.example": ["198.51.100.7"], "evil.example": ["203.0.113.10"], "alias.example": ["198.51.100.7"],
      "ok.example": ["93.184.216.34"], "mixed.example": ["93.184.216.34", "10.0.0.1"],
    } as Record<string, string[]>)[host] ?? Promise.reject(new Error("NXDOMAIN"));
  });
  expect(await guard.check(transaction("native"))).toBeUndefined();
  expect(lookups).toEqual([]);
  expect(await guard.check(web2("http://203.0.113.10:9999/x"))).toBe("blocked");
  expect(await guard.check(web2("https://evil.example/"))).toBe("blocked");
  expect(await guard.check(web2("https://alias.example/"))).toBe("blocked");
  expect(await guard.check(web2("https://NODE.example./"))).toBe("blocked");
  expect(await guard.check(web2("https://mixed.example/"))).toBe("blocked");
  expect(await guard.check(work("https://ok.example/", "http://[fe80::1]/"))).toBe("blocked");
  expect(await guard.check(web2("https://nowhere.example/"))).toBe("unresolved");
  expect(await guard.check(web2("https://ok.example/api"))).toBeUndefined();
  expect(await guard.check(work("https://ok.example/1", "https://ok.example/2"))).toBeUndefined();
  // Not an SDK URL: forwarded unchanged, the node applies its own rules.
  expect(await guard.check(web2("ftp://10.0.0.1/"))).toBeUndefined();
  // Answers are cached, and roster names resolve apart from client names.
  expect(lookups.filter(h => h === "ok.example")).toHaveLength(1);
  expect(lookups.filter(h => h === "node.example")).toHaveLength(1);
});

test("an instance address is refused and one client's lookups wait for its own places", async () => {
  let release!: () => void;
  const stalled = new Promise<string[]>(resolve => { release = () => resolve(["93.184.216.34"]); });
  const guard = new Web2Guard(() => [], "192.0.2.44", () => stalled, { own: ["198.51.100.99"] });
  expect(await guard.check(web2("http://192.0.2.44:8080/status"))).toBe("blocked");
  expect(await guard.check(web2("http://198.51.100.99/"))).toBe("blocked");
  // Two places per client, four waiting places per client: the seventh is refused at once.
  const pending = Array.from({ length: 6 }, (_, i) => guard.check(web2(`https://slow${i}.example/`), "c", "n"));
  await Bun.sleep(5);
  expect(guard.lookupsActive).toBe(2);
  expect(await guard.check(web2("https://slow99.example/"), "c", "n")).toBe("busy");
  release();
  expect(await Promise.all(pending)).toEqual(Array(6).fill(undefined));
});

test("too many hosts has its own verdict", async () => {
  const guard = new Web2Guard(() => [], "0.0.0.0", async () => ["93.184.216.34"]);
  const urls = Array.from({ length: 9 }, (_, i) => `https://h${i}.example/`);
  expect(await guard.check(work(...urls))).toBe("hosts");
  expect(await guard.check(work(...urls.slice(0, 8)))).toBeUndefined();
});

test("validator addresses inside NAT64, 6to4 and compatible forms are refused", async () => {
  // 203.0.113.10 is public, so only the forbidden set can catch these.
  const guard = new Web2Guard(() => ["http://203.0.113.10:53550", "https://node.example/"], "0.0.0.0", async host =>
    ({ "node.example": ["198.51.100.7"], "nat64.example": ["64:ff9b::c633:6407"], "sixto4.example": ["2002:c633:6407::1"] } as
      Record<string, string[]>)[host] ?? []);
  for (const url of ["http://[64:ff9b::cb00:710a]/", "http://[2002:cb00:710a::]/", "http://[::cb00:710a]/",
    "http://[::ffff:203.0.113.10]/", "https://nat64.example/", "https://sixto4.example/"]) {
    expect(await guard.check(web2(url))).toBe("blocked");
  }
  expect(await guard.check(web2("http://[64:ff9b::5db8:d822]/"))).toBeUndefined();
});

test("roster names keep their last good addresses and fail closed until first resolved", async () => {
  let rosterUp = true;
  let now = 0;
  const guard = new Web2Guard(() => ["https://node.example/", "https://never.example/"].slice(0, roster), "0.0.0.0",
    async host => {
      if (host === "node.example") return rosterUp ? ["198.51.100.7"] : Promise.reject(new Error("SERVFAIL"));
      if (host === "never.example") throw new Error("NXDOMAIN");
      return ["93.184.216.34"];
    }, { now: () => now });
  let roster = 1;
  expect(await guard.check(web2("http://198.51.100.7/"))).toBe("blocked");
  // The name stops resolving: its last good address stays forbidden.
  rosterUp = false;
  now += 60000;
  expect(await guard.check(web2("http://198.51.100.7/"))).toBe("blocked");
  expect(await guard.check(web2("https://public.example/"))).toBeUndefined();
  // A roster name that never resolved: nothing can be proven safe.
  roster = 2;
  now += 60000;
  expect(await guard.check(web2("https://public.example/"))).toBe("roster");
  expect(await guard.check(web2("http://93.184.216.34/"))).toBe("roster");
  expect(await guard.check(transaction("native"))).toBeUndefined();
});

test("interface enumeration failure keeps the configured and listen addresses", async () => {
  const warnings: string[] = [];
  const guard = new Web2Guard(() => [], "192.0.2.44", async () => ["93.184.216.34"], {
    own: ["198.51.100.99"], warn: m => warnings.push(m),
    interfaces: () => { throw Object.assign(new Error("getifaddrs failed"), { code: "ERR_SYSTEM_ERROR" }); },
  });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain("ERR_SYSTEM_ERROR");
  expect(guard.ownAddresses.sort()).toEqual(["192.0.2.44", "198.51.100.99"]);
  expect(await guard.check(web2("http://198.51.100.99:8080/"))).toBe("blocked");
  expect(await guard.check(web2("http://127.0.0.1/"))).toBe("blocked");
  expect(await guard.check(web2("https://public.example/"))).toBeUndefined();
});

test("one client with hanging names cannot refuse other networks' web2 lookups", async () => {
  const lookups = new Map<string, number>();
  const guard = new Web2Guard(() => [], "0.0.0.0", host => {
    lookups.set(host, (lookups.get(host) ?? 0) + 1);
    if (host.endsWith(".hang.example")) return new Promise(() => {});
    return Bun.sleep(20).then(() => ["93.184.216.34"]);
  });
  // The attacker keeps 40 fresh hanging names outstanding from one address.
  const attacker = Array.from({ length: 40 }, (_, i) => guard.check(web2(`https://r${i}.hang.example/`), "198.51.100.1", "198.51.100"));
  await Bun.sleep(5);
  expect(guard.lookupsActive).toBe(2);
  // 20 honest networks, each with its own uncached public host, all pass.
  const honest = await Promise.all(Array.from({ length: 20 }, (_, i) =>
    guard.check(web2(`https://api${i}.example/`), `203.0.${i}.1`, `203.0.${i}`)));
  expect(honest).toEqual(Array(20).fill(undefined));
  // This initiating check publishes the parent mark before it resolves.
  expect(await attacker[0]).toBe("unresolved");
  const verdicts = await Promise.all(attacker);
  // Its own places: 2 lookups and 4 waiting, the rest refused at once.
  expect(verdicts.filter(v => v === "busy").length).toBeGreaterThanOrEqual(34);
  expect(verdicts.every(v => v === "busy" || v === "unresolved")).toBe(true);
  // Slow answers mark the parent: later random labels share one place.
  const later = Array.from({ length: 4 }, (_, i) => guard.check(web2(`https://s${i}.hang.example/`), `192.0.${i}.1`, `192.0.${i}`));
  await Bun.sleep(5);
  expect(lookups.has("s0.hang.example")).toBe(true);
  expect(lookups.has("s1.hang.example")).toBe(false);
  expect(await Promise.all(later)).toEqual(["unresolved", "busy", "busy", "busy"]);
}, 15000);

test("the last quarter of lookups stays open to networks holding none", async () => {
  const gates = new Map<string, () => void>();
  const guard = new Web2Guard(() => [], "0.0.0.0", host =>
    new Promise(resolve => gates.set(host, () => resolve(["93.184.216.34"]))));
  const held: Promise<unknown>[] = [];
  // Twelve busy networks hold two places each: three quarters of the pool.
  for (let n = 0; n < 12; n++) for (let k = 0; k < 2; k++) {
    held.push(guard.check(web2(`https://n${n}k${k}.example/`), `10.${n}.0.1`, `10.${n}.0`));
  }
  await Bun.sleep(5);
  expect(guard.lookupsActive).toBe(24);
  // A busy network's second client must wait. Eight new networks still get a place each.
  const busy = guard.check(web2("https://busy.example/"), "10.0.0.9", "10.0.0");
  for (let n = 0; n < 8; n++) held.push(guard.check(web2(`https://fresh${n}.example/`), `172.20.${n}.1`, `172.20.${n}`));
  await Bun.sleep(5);
  expect(guard.lookupsActive).toBe(32);
  expect(gates.has("busy.example")).toBe(false);
  // A ninth new network waits, and takes the next free place ahead of the busy one.
  const late = guard.check(web2("https://late.example/"), "172.21.0.1", "172.21.0");
  await Bun.sleep(5);
  gates.get("n5k0.example")!();
  await Bun.sleep(5);
  expect(gates.has("late.example")).toBe(true);
  expect(gates.has("busy.example")).toBe(false);
  for (let round = 0; round < 3; round++) {
    for (const open of gates.values()) open();
    await Bun.sleep(5);
  }
  expect(await late).toBeUndefined();
  expect(await busy).toBeUndefined();
  await Promise.all(held);
});

test("recognised web2 URL fields require strings even alongside valid URLs", async () => {
  const guard = new Web2Guard(() => [], "0.0.0.0", async () => ["93.184.216.34"]);
  for (const value of [null, 1, {}, ["https://public.example/"]]) {
    const tx = web2("https://public.example/");
    const request = tx.content.data[1].message.web2Request;
    request.raw.url = value;
    expect(await guard.check(tx)).toBe("blocked");
    delete request.raw.url;
    request.result.targetUrl = value;
    expect(await guard.check(tx)).toBe("blocked");
    const steps = work("https://public.example/");
    steps.content.data[1].steps.step_0.content.raw.url = value;
    expect(await guard.check(steps)).toBe("blocked");
    steps.content.data[1].steps.step_0.content = { result: { targetUrl: value } };
    expect(await guard.check(steps)).toBe("blocked");
  }
});

test("retirement protects names, cached addresses and aliases until the longer grace period ends", async () => {
  for (const retirementSec of [360, 7200]) {
    let now = 0;
    const roster = ["https://node.example/"];
    const guard = new Web2Guard(() => roster, "0.0.0.0", async host =>
      [host === "public.example" ? "93.184.216.34" : "203.0.113.10"], { now: () => now, retirementSec });
    expect(await guard.check(web2("https://public.example/"))).toBeUndefined();
    guard.retire(roster.pop()!);
    now = Math.max(3600, retirementSec) * 1000 - 1;
    for (const host of ["node.example", "203.0.113.10", "alias.example", "[64:ff9b::cb00:710a]"]) {
      expect(await guard.check(web2(`https://${host}:8080/`))).toBe("blocked");
    }
    expect(await guard.check(web2("https://public.example/"))).toBeUndefined();
    now++;
    expect(await guard.check(web2("https://node.example/"))).toBeUndefined();
    expect(await guard.check(web2("https://203.0.113.10/"))).toBeUndefined();
  }
});

test("cold retirement resolves the missing address before allowing web2 targets", async () => {
  const guard = new Web2Guard(() => [], "0.0.0.0", async host =>
    host === "node.example" ? ["203.0.113.10", "2001:db8::1"] : ["203.0.113.10"]);
  guard.retire("https://node.example/");
  for (const host of ["203.0.113.10", "alias.example", "[::cb00:710a]", "[64:ff9b::cb00:710a]",
    "[2002:cb00:710a::1]", "[2001:db8::1]"]) {
    expect(await guard.check(web2(`https://${host}/`))).toBe("blocked");
  }
  expect(await guard.check(web2("https://93.184.216.34/"))).toBeUndefined();
});

test("unknown retired names fail closed through retries until resolved or expired", async () => {
  let now = 0;
  let calls = 0;
  const guard = new Web2Guard(() => [], "0.0.0.0", async host => {
    calls++;
    if (host === "gone.example") throw new Error("NXDOMAIN");
    return now >= 5000 ? ["203.0.113.10"] : [];
  }, { now: () => now });
  guard.retire("https://node.example/");
  expect(await guard.check(web2("https://203.0.113.10/"))).toBe("roster");
  expect(await guard.check(web2("https://alias.example/"))).toBe("roster");
  expect(await guard.check(transaction("native"))).toBeUndefined();
  expect(calls).toBe(1);
  now = 5000;
  expect(await guard.check(web2("https://203.0.113.10/"))).toBe("blocked");
  expect(await guard.check(web2("https://93.184.216.34/"))).toBeUndefined();
  guard.retire("https://gone.example/");
  expect(await guard.check(web2("https://93.184.216.34/"))).toBe("roster");
  now += 3600000;
  expect(await guard.check(web2("https://93.184.216.34/"))).toBeUndefined();
});

test("resolving one retired name cannot clear another or extend either retirement", async () => {
  let now = 0;
  const guard = new Web2Guard(() => [], "0.0.0.0", async host =>
    host === "older.example" ? [] : ["203.0.113.10"], { now: () => now });
  guard.retire("https://older.example/");
  now = 100;
  guard.retire("https://newer.example/");
  now = 1000;
  const publicTarget = web2("https://93.184.216.34/");
  expect(await guard.check(publicTarget)).toBe("roster");
  expect(await guard.check(publicTarget)).toBe("roster");
  now = 3600000;
  expect(await guard.check(publicTarget)).toBeUndefined();
  const literal = web2("https://203.0.113.10/");
  expect(await guard.check(literal)).toBe("blocked");
  now += 100;
  expect(await guard.check(literal)).toBeUndefined();
});

test("a removal during target DNS invalidates an earlier literal in the same check", async () => {
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string[]>();
  const guard = new Web2Guard(() => [], "0.0.0.0", () => {
    started.resolve();
    return answer.promise;
  });
  const check = guard.check(work("https://203.0.113.10/", "https://public.example/"));
  await started.promise;
  guard.retire("https://node.example/");
  answer.resolve(["93.184.216.34"]);
  expect(await check).toBe("roster");
});

test("an in-flight roster answer is still protected after removal", async () => {
  const answer = Promise.withResolvers<string[]>();
  const roster = ["https://retiring.example/"];
  const guard = new Web2Guard(() => roster, "0.0.0.0", () => answer.promise);
  const check = guard.check(web2("http://203.0.113.1/"));
  guard.retire(roster.pop()!);
  answer.resolve(["203.0.113.1"]);
  expect(await check).toBe("blocked");
  expect(await guard.check(web2("http://203.0.113.1/"))).toBe("blocked");
});

test("retirement overflow fails closed only through the displaced entry's expiry", async () => {
  let now = 0;
  const guard = new Web2Guard(() => [], "0.0.0.0", async () => [], { now: () => now });
  guard.retire("https://old.example/");
  now = 100;
  // Only the displaced name is unknown. All retained addresses are literals.
  for (let i = 0; i < 8192; i++) guard.retire(`https://[2001:db8::${i.toString(16)}]/`);
  expect(await guard.check(web2("http://203.0.113.1/"))).toBe("roster");
  expect(await guard.check(transaction("native"))).toBeUndefined();
  now = 3600000;
  expect(await guard.check(web2("http://203.0.113.1/"))).toBeUndefined();
  expect(await guard.check(web2("http://[2001:db8::1]/"))).toBe("blocked");
});
