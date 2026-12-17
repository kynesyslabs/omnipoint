import { request } from "node:http";
import { expect, test } from "bun:test";
import type { RPCResponseWithValidityData } from "@kynesyslabs/demosdk/types";
import { confirmation, sdk, transaction } from "./wallet.js";

const hostname = "127.0.0.1";
const p95 = (values: number[]) => values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1]!;
const until = (time: number) => Bun.sleep(Math.max(0, time - performance.now()));

// Use the loopback peer itself as one NAT address. Keep the offered rate
// independent of service time, including in the overloaded one-second case.
async function walletLoad(url: URL, seconds: number, app = false, burst = false, think = 0) {
  const rate = app ? 5 : 10;
  const wallets = await Promise.all(Array.from({ length: app ? 10 : 50 }, () => sdk(url)));
  const start = performance.now();
  const latencies: number[] = [], pairTimes: number[] = [];
  let nonces = 0, invalid = 0, confirms = 0, completed = 0;
  const pair = async (n: number) => {
    const client = wallets[n % wallets.length]!;
    await until(start + (burst ? n - n % 5 : n) * 1000 / rate);
    const t = performance.now();
    const nonce = await client.getAddressNonce("aa");
    latencies.push(performance.now() - t);
    if (nonce !== 7) return;
    nonces++;
    if (typeof await client.nodeCall("getLastBlockNumber") !== "number") return;
    const tx = transaction((app ? "app-" : "nat-") + n);
    const proof = await client.call("execute", "", tx, "confirmTx") as RPCResponseWithValidityData;
    if (proof.result !== 200 || proof.response.data.transaction.hash !== tx.hash) return;
    if (!proof.response.data.valid) { invalid++; return; }
    confirms++;
    if (think) await Bun.sleep(think);
    if ((await client.call("execute", "", proof, "broadcastTx")).result === 200) {
      completed++;
      pairTimes.push(performance.now() - t);
    }
  };
  const sent = rate * seconds;
  await Promise.all(Array.from({ length: sent }, (_, i) => pair(i)));
  return { sent, nonces, invalid, nonce95: p95(latencies), confirms, completed, pair95: p95(pairTimes) };
}

async function run(scenario: string, competitors = 0, variant = "signed", invalidPercent = 0, think = 0) {
  const pulse = ["ipv4", "ipv6", "execute", "paced", "returning", "mixed"].includes(scenario);
  const poolDelay = scenario === "nat600" ? 600 : scenario === "nat1000" ? 1000 : 0;
  const nat = ["nat4", "nat50", "app"].includes(scenario);
  const burst = scenario === "natBurst" || scenario === "fastBurst";
  const seconds = scenario === "fastNat" ? 40 : burst ? 10 : scenario === "sustain" ? 240 : scenario === "slowNat" || poolDelay ? 40 : 0;
  const interval = variant === "pacedWallet" ? 2000 : seconds ? seconds * 50 : scenario === "paced" || scenario === "mixed" ? 1600 : pulse ? 1500 :
    scenario.startsWith("slow") ? 650 : nat ? 550 : 300;
  const cleanup: (() => void)[] = [];
  let rotateNext = false, rotated = -1, rechecked = false;
  let wrongKey = 0, sizedReplies = 0, rejected = 0;
  // Executes open at the validators, and competitor confirms that reached them.
  let executing = 0, peakExecuting = 0, attackerConfirms = 0;
  let windowEnd = 0, executeStarts = 0;
  const epoch = performance.now();
  const drips = variant.startsWith("drip") ? Number(variant.slice(4)) : 0;
  const background = variant.startsWith("read-") || variant === "pausedExec" || drips > 0;
  const validators = competitors || invalidPercent || think || background ? 20 : Number(process.env.CAPACITY_VALIDATORS ?? 15);
  const nodes = Array.from({ length: validators }, (_, i) => Bun.serve({
    hostname, port: 0,
    async fetch(req) {
      const key = () => i === rotated ? "0xbb" : "0x" + (256 + i).toString(16);
      if (req.method === "GET") {
        if (i === rotated) rechecked = true;
        return Response.json({ identity: key() });
      }
      const rpc = await req.json() as any;
      const p = rpc.params?.[0];
      if (rpc.method !== "execute") return answer(i, key, rpc, p);
      if (performance.now() < windowEnd) executeStarts++;
      executing++;
      peakExecuting = Math.max(peakExecuting, executing);
      if (String(p?.data?.content?.to).startsWith("competing-")) attackerConfirms++;
      try { return await answer(i, key, rpc, p); } finally { executing--; }
    },
  }));
  async function answer(i: number, key: () => string, rpc: any, p: any) {
    {
      if (rotateNext && p?.extra === "confirmTx") {
        rotateNext = false;
        rotated = i;
      }
      const signer = key();
      if (rpc.bytes) {
        if (rpc.method === "execute") await Bun.sleep(1000);
        if (p?.message !== "getTransactions") sizedReplies++;
        return new Response(new Uint8Array(rpc.bytes));
      }
      if (scenario === "slowPool") await Bun.sleep(600);
      if (poolDelay) await Bun.sleep(poolDelay);
      else if (seconds) {
        const executeDelay = scenario === "slowNat" || scenario === "natBurst" ? 1000 : 300;
        await Bun.sleep(rpc.method === "execute" ? executeDelay : 20);
      }
      if (p?.message === "getNetworkInfo") {
        return Response.json({ result: 200, response: { chainId: 1, forks: {
          signatureDomain: { activated: false }, nonceEnforcement: { activated: false },
        } } });
      }
      if (p?.message === "getLastBlockNumber") {
        return Response.json({ result: 200, response: Math.floor((performance.now() - epoch) / 3000) });
      }
      if ((scenario === "latency" || nat) && rpc.method === "execute") await Bun.sleep(300);
      if (p?.message === "getAddressNonce") return Response.json({ result: 200, response: { response: 7 } });
      if (p?.extra === "confirmTx") {
        if (p.data.hash === "slow") await Bun.sleep(5500);
        const proof = confirmation(p.data.hash, signer);
        const label = p.data.content?.to;
        if (invalidPercent && typeof label === "string" && label.startsWith("nat-") &&
            Number(label.slice(4)) % (100 / invalidPercent) === 0) proof.response.data.valid = false;
        return Response.json(proof);
      }
      if (p?.extra === "broadcastTx" && p.data.response?.rpc_public_key?.data !== signer) {
        wrongKey++;
        return new Response(null, { status: 400 });
      }
      if (p?.extra === "broadcastTx" && p.data.response?.data?.valid === false) {
        rejected++;
        return Response.json({ result: 400, response: {} }, { status: 400 });
      }
      return Response.json({ result: 200, response: {} });
    }
  }
  for (const node of nodes) cleanup.push(() => node.stop(true));
  try {
    const ready = Promise.withResolvers<string>();
    const stats = Promise.withResolvers<{ lag: number; rss: number; orphans: number; lane1: number }>();
    const proxy = Bun.spawn([process.execPath, "test/instance.ts", ...nodes.map(node => node.url.origin)], {
      env: { ...process.env, BUN_CONFIG_MAX_HTTP_REQUESTS: "1024" },
      ipc(msg) { if (typeof msg === "string") ready.resolve(msg); else stats.resolve(msg); },
    });
    cleanup.push(() => proxy.kill());
    const url = await ready.promise;
    const neighbour = variant === "neighbour" ? "192.0.2.250" : variant === "abort6" ? "2001:db8:100:fe::2" : seconds && !competitors && !background ? "127.0.0.2" : scenario === "ipv6" || scenario === "v6" ? "2001:db8:0:fe::2" : "10.0.0.250";
    const adapterFor = (ip: string) => {
      // Supply proxy metadata without modifying the SDK's generated RPC.
      const adapter = Bun.serve({
        hostname, port: 0,
        async fetch(req) {
          const headers = new Headers(req.headers);
          headers.set("x-forwarded-for", ip);
          const body = Buffer.from(await req.arrayBuffer());
          if (scenario === "headers" && body.includes("confirmTx")) {
            return new Promise<Response>((resolve, reject) => {
              headers.set("content-length", String(body.length));
              const split = request(url, { method: "POST", headers: Object.fromEntries(headers) }, res => {
                const chunks: Buffer[] = [];
                res.on("data", chunk => chunks.push(chunk));
                res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode })));
              });
              split.on("error", reject);
              split.write(body.subarray(0, -8));
              setTimeout(() => split.end(body.subarray(-8)), 30);
            });
          }
          return fetch(url, { method: req.method, headers, body });
        },
      });
      cleanup.push(() => adapter.stop(true));
      return adapter.url;
    };
    const clients = await Promise.all(["198.51.100.1", neighbour].map(ip => sdk(adapterFor(ip))));
    const counts = Promise.withResolvers<{ sent: number; completed: number; refused: number }>();
    const load = seconds && !background ? undefined : Bun.spawn([process.execPath, pulse ? "test/traffic.ts" : "test/workloads.ts", url, background ? variant : scenario], {
      env: { ...process.env, BUN_CONFIG_MAX_HTTP_REQUESTS: "2048" },
      ipc(msg) { counts.resolve(msg); },
    });
    if (load) cleanup.push(() => load.kill());
    const workers = Array.from({ length: competitors }, (_, i) => {
      const ip = variant === "neighbour" ? "192.0.2.77" :
        variant === "abort6" ? `2001:db8:${(256 + i).toString(16)}::1` : `10.0.${i}.1`;
      const ready = Promise.withResolvers<void>();
      const done = Promise.withResolvers<{ attempts: number; confirmed: number }>();
      const child = Bun.spawn([process.execPath, "test/competitor.ts", url, ip, variant], {
        ipc(msg) { if (msg === "ready") ready.resolve(); else done.resolve(msg); },
      });
      cleanup.push(() => child.kill());
      return { child, ready: ready.promise, done: done.promise };
    });
    await Promise.all(workers.map(w => w.ready));
    windowEnd = performance.now() + seconds * 1000;
    for (const w of workers) w.child.send(seconds);
    const wallets = seconds ? walletLoad(new URL(url), seconds, false, burst, think) : undefined;
    const exchange = scenario === "sustain" || competitors || invalidPercent || think || background
      ? walletLoad(adapterFor("192.0.2.1"), seconds, true) : undefined;
    const start = performance.now();
    if (scenario === "rotation") {
      const rotate = setTimeout(() => {
        rotateNext = true;
      }, 3250);
      cleanup.push(() => clearTimeout(rotate));
    }
    const health: number[] = [];
    let stopped = false;
    const monitor = setInterval(async () => {
      const t = performance.now();
      try {
        const r = await fetch(url + "/health");
        await r.arrayBuffer();
        health.push(r.ok ? performance.now() - t : Infinity);
      } catch { if (!stopped) health.push(Infinity); }
    }, 200);
    cleanup.push(() => { stopped = true; clearInterval(monitor); });

    const pages = scenario === "largeReplies" ? (async () => {
      await until(start + 3500);
      for (const bytes of [256 * 1024, 1024 * 1024, 4 * 1024 ** 2]) {
        const response = await fetch(url, {
          method: "POST", headers: { "x-forwarded-for": "203.0.113.1" },
          body: JSON.stringify({ method: "nodeCall", params: [{ message: "getTransactions" }], bytes }),
        });
        expect(response.status).toBe(200);
        expect((await response.arrayBuffer()).byteLength).toBe(bytes);
      }
    })() : undefined;
    const results = await Promise.all(clients.map(async (client, side) => {
      let nonce = 0, pairs = 0, confirms = 0;
      const latency: number[] = [], elapsed: number[] = [];
      await Promise.all(Array.from({ length: 20 }, async (_, i) => {
        await until(start + (pulse ? 150 : 400) + interval * i);
        const t = performance.now();
        const value = await client.getAddressNonce("aa");
        latency.push(performance.now() - t);
        if (value !== 7) return;
        nonce++;
        const tx = transaction(`wallet-${side}-${i}`);
        const proof = await client.call("execute", "", tx, "confirmTx") as RPCResponseWithValidityData;
        if (proof.result !== 200 || proof.response.data.transaction.hash !== tx.hash) return;
        confirms++;
        const r = await client.call("execute", "", proof, "broadcastTx");
        if (r.result === 200) pairs++;
        elapsed.push(performance.now() - t);
      }));
      return { nonce, p95: p95(latency), confirms, pairs, pair95: p95(elapsed) };
    }));
    await until(start + 20 * interval + (pulse && scenario !== "mixed" && scenario !== "paced" && scenario !== "returning" ? 0 : 500));
    const [sustained, app] = await Promise.all([wallets, exchange]);
    await pages;
    const competing = await Promise.all(workers.map(w => w.done));
    proxy.send("stats");
    load?.send("counts");
    const { lag, rss, orphans, lane1 } = await stats.promise;
    const generated = load ? await counts.promise : undefined;
    const traffic = sustained ?? generated!;
    console.log(JSON.stringify({ scenario, variant, invalidPercent, think, rejected, competing, generated, validators, lag, rss, orphans, health: p95(health), results, wrongKey, traffic, app, peakExecuting, attackerConfirms, lane1, executeStarts }));
    if (variant.startsWith("cloner")) {
      // Copies reached the validators (and were rejected there), but each
      // receipt bought one broadcast-lane place: one live claim per cloner
      // process plus honest broadcasts, never the lane's 512.
      expect(rejected).toBeGreaterThan(competitors);
      expect(lane1).toBeLessThanOrEqual(64);
    }
    const aborting = variant.startsWith("abort");
    // Above eight saturating networks the NAT's equal share of 200 starts/s
    // is below its offered 20/s (see README). Measure that share instead.
    const overloaded = competitors > 8 && variant === "signed";
    for (const other of competing) {
      expect(other.attempts).toBeGreaterThan(variant === "neighbour" ? 75 : 100);
      if (!aborting) expect(other.confirmed).toBeGreaterThan(0);
    }
    if (variant === "unpaced") expect(executeStarts / seconds).toBeGreaterThanOrEqual(150);
    if (aborting) expect(attackerConfirms).toBeGreaterThan(100 * competitors);
    // Positions are physical: the validators never see more executes than
    // the instance's 320 execute positions.
    expect(peakExecuting).toBeLessThanOrEqual(320);
    if (variant === "rejected") expect(rejected).toBeGreaterThan(100 * competitors);
    if (invalidPercent || think) {
      expect(sustained!.invalid).toBe(4 * invalidPercent);
      expect(sustained!.completed + sustained!.invalid).toBe(400);
    }
    expect(health.length).toBeGreaterThan(10);
    expect(p95(health)).toBeLessThan(pulse ? 100 : 1000);
    expect(wrongKey).toBe(0);
    if (drips) {
      // Direct exposure, without the deployment proxy. Measure both wallets
      // and the app, but the neighbour shares a saturated upload network.
      expect(generated!.sent).toBeGreaterThanOrEqual(drips);
      expect(lag).toBeLessThan(1000);
      expect(sustained!.sent).toBe(400);
      expect(sustained!.completed).toBeGreaterThanOrEqual(380);
      expect(results[0]!.pairs).toBeGreaterThanOrEqual(19);
      return;
    }
    if (variant.startsWith("read-")) expect(generated!.completed).toBeGreaterThan(4000);
    if (variant === "pausedExec") expect(sizedReplies).toBeGreaterThan(50);
    if (competitors || invalidPercent || think || background) {
      expect(app!.completed).toBe(200);
      for (const side of results) expect(side.pairs).toBe(20);
    }
    expect(traffic.sent).toBeGreaterThan(0);
    for (const result of [sustained, app]) {
      if (!result) continue;
      expect(result.nonces).toBe(result.sent);
      expect(result.nonce95).toBeLessThan(poolDelay === 1000 ? 1150 : 1000);
      // The app takes 10 starts/s, the rest is shared by competitors + NAT.
      const share = Math.floor(0.85 * seconds * (200 - 10) / (competitors + 1) / 2);
      expect(result.completed).toBeGreaterThanOrEqual(overloaded && result === sustained
        ? share : 0.95 * (result.sent - result.invalid));
      // Every accepted confirmation completes its broadcast.
      expect(result.completed).toBe(result.confirms);
    }
    if (pulse) {
      expect(traffic.sent).toBe(scenario === "mixed" ? 8192 : scenario === "execute" ? 10240 : scenario === "paced" ? 40960 : scenario === "returning" ? 30720 : 20480);
      expect(traffic.completed).toBeGreaterThan(1000);
    }
    if (pulse || scenario === "cpu") expect(lag).toBeLessThan(100);
    if (nat) expect(traffic.completed).toBe(scenario === "nat4" ? 8 : scenario === "app" ? 50 : 100);
    if (scenario === "refused" || scenario === "duplicate") expect("refused" in traffic && traffic.refused).toBeGreaterThan(100);
    if (scenario === "refused") {
      expect(results[1]!.nonce).toBe(20);
      expect(results[1]!.pairs).toBe(20);
    }
    if (scenario === "rotation") expect(rechecked).toBe(true);
    if (scenario === "smallReplies" || scenario === "largeReplies") {
      expect(sizedReplies).toBeGreaterThanOrEqual(scenario === "smallReplies" ? 8 : 12);
    }
    for (const r of results) {
      expect(r.nonce).toBe(20);
      expect(r.p95).toBeLessThan(poolDelay === 1000 ? 1150 : 1000);
      if (scenario === "mixed") {
        // Saturated offer (256/s). One equal share is 3.125 starts
        // in 32 s. Count both legs actually served, and require a pair.
        expect(r.confirms + r.pairs).toBeGreaterThanOrEqual(Math.floor(32 * 200 / 2048));
        expect(r.pairs).toBeGreaterThan(0);
        continue;
      }
      expect(r.pairs).toBeGreaterThanOrEqual(pulse && scenario !== "execute" ? 20 : 19);
      if (pulse && scenario !== "execute") expect(r.pair95).toBeLessThan(1000);
      expect(r.pairs).toBe(r.confirms);
    }
  } finally {
    for (const stop of cleanup.reverse()) stop();
  }
}

for (const scenario of ["ipv4", "ipv6", "execute"]) {
  test(`sustained three-second pulses across ${scenario} networks`, () => run(scenario), 45000);
}

for (const scenario of ["slow", "slowPairs", "headers", "one", "v4x16", "v4x64", "v6", "multi",
  "uploads", "smallReplies", "largeReplies", "refused", "duplicate", "cpu",
  "nat4", "nat50", "natBurst", "fastBurst", "app", "latency", "slowPool", "rotation"]) {
  test(`SDK outside and neighbour under ${scenario} load`, () => run(scenario), 40000);
}

test("50 SDK wallets and a five-pair/s app for four minutes on the configured validators", () => run("sustain"), 270000);
for (const sockets of [4000, 8000]) {
  test(`${sockets} incomplete 16 KiB uploads with slowNat and app`,
    () => run("slowNat", 0, "drip" + sockets), 75000);
}

test("one-second executes leave nonce capacity for 50 SDK wallets", () => run("slowNat"), 65000);

test("4096 wallet networks with reads spaced 3.2 seconds apart", () => run("paced"), 45000);


for (const delay of [600, 1000]) {
  test(`50 SDK wallets with every RPC delayed ${delay} ms`, () => run("nat" + delay), 65000);
}
test("2048 wallet networks with reads spaced two seconds apart", () => run("returning"), 45000);

for (const networks of [1, 2, 4, 8]) {
  for (const scenario of ["slowNat", "nat1000"]) {
    test(`signed competition from ${networks} /24s with ${scenario} and app`,
      () => run(scenario, networks), 65000);
  }
}

// Opus F1: disconnecting senders hold their positions until the validator
// answers, and rank by starts, so they cannot take the NAT's or app's share.
for (const variant of ["abort", "abort6"]) {
  for (const networks of [2, 4, 8]) {
    for (const scenario of ["fastNat", "slowNat"]) {
      test(`${networks} disconnecting ${variant === "abort6" ? "/48s" : "/24s"} with ${scenario} and app`,
        () => run(scenario, networks, variant), 75000);
    }
  }
}
// Opus F2: beyond eight saturating networks the NAT gets its equal share,
// keeps every nonce read and completes every accepted pair.
for (const networks of [12, 16]) {
  test(`signed competition from ${networks} saturating /24s with slowNat and app`,
    () => run("slowNat", networks), 80000);
}

for (const scenario of ["slowNat", "nat1000"]) {
  for (const networks of [1, 4, 8]) {
    test(`rejected broadcasts from ${networks} networks with ${scenario}`,
      () => run(scenario, networks, "rejected"), 75000);
    test(`invalid NAT confirms against ${networks} networks with ${scenario}`,
      () => run(scenario, networks, "signed", 20), 75000);
  }
  test(`16 competing networks with eight loops and ${scenario}`,
    () => run(scenario, 16, "eightLoops"), 80000);
}
for (const scenario of ["fastNat", "slowNat", "nat1000"]) {
  for (const percent of [10, 20]) {
    test(`invalid ${percent}% of NAT confirms with ${scenario}`,
      () => run(scenario, 0, "invalid", percent), 65000);
  }
  test(`app beside two confirms per second with ${scenario}`,
    () => run(scenario, 1, "neighbour"), 65000);
  for (const delay of [2000, 5000]) {
    test(`wallet waits ${delay} ms before broadcast with ${scenario}`,
      () => run(scenario, 0, "think", 0, delay), 70000);
  }
}

for (const networks of [6, 8, 12]) {
  test(`busy readers in ${networks} networks with one-second RPCs`,
    () => run("nat1000", 0, "read-" + networks), 65000);
}
// Daybreak F2: valid confirms with ~900 KiB replies, never read, from
// eight /24s, against 1 s validators, the NAT, the app and both wallets.
for (const scenario of ["slowNat", "nat1000"]) {
  test(`paused 900 KiB execute replies from eight /24s with ${scenario} and app`,
    () => run(scenario, 0, "pausedExec"), 75000);
}
test("2048 networks with one nonce and confirm every eight seconds", () => run("mixed"), 50000);

// Opus F1 / Daybreak F1 at a857c72: 32 addresses in eight /24s replay copies
// of each accepted confirmation's broadcast. Each receipt buys one place, so
// the NAT, the app and both wallets still complete every accepted pair.
for (const [variant, rate] of [["cloner", 25], ["cloner100", 100]] as const) {
  for (const scenario of ["fastNat", "slowNat"]) {
    test(`copies of one receipt at ${rate}/s from each of 32 addresses in eight /24s with ${scenario} and app`,
      () => run(scenario, 8, variant), 75000);
  }
}

for (const scenario of ["multi", "v6"]) {
  test(`one paired wallet every two seconds under ${scenario} load`,
    () => run(scenario, 0, "pacedWallet"), 55000);
}

test("unpaced execute requests from 32 clients in eight /24s alongside the NAT and app",
  () => run("fastNat", 8, "unpaced"), 75000);
