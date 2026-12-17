import { connect } from "node:net";
import { once } from "node:events";
import { transaction } from "./wallet.js";

const [url, scenario] = process.argv.slice(2) as [string, string];
const port = Number(new URL(url).port);
if (new URL(url).hostname !== "127.0.0.1") throw new Error("Loopback fixture only");
let sent = 0, completed = 0, refused = 0;
process.on("message", () => process.send!({ sent, completed, refused }));

const read = JSON.stringify({ method: "nodeCall", params: [{ message: "getLastBlockHash" }] });
const confirm = (hash: string) => JSON.stringify({
  method: "execute", params: [{ extra: "confirmTx", data: transaction(hash) }],
});
async function post(ip: string, body: string) {
  sent++;
  const r = await fetch(url, { method: "POST", headers: { "x-forwarded-for": ip }, body });
  const reply = await r.text();
  if (r.ok) return reply;
  refused++;
}

async function hold(ip: string, body: string, length: number, pause: boolean) {
  const socket = connect({ host: "127.0.0.1", port });
  socket.on("error", () => {});
  if (pause) socket.pause();
  else socket.resume();
  socket.write(`POST / HTTP/1.1\r\nHost: localhost\r\nX-Forwarded-For: ${ip}\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n${body}`);
  sent++;
  const timeout = setTimeout(() => socket.destroy(), pause ? 3000 : 2400);
  await once(socket, "close").catch(() => {});
  clearTimeout(timeout);
}

const start = performance.now();
async function worker(i: number) {
  if (scenario.startsWith("drip")) {
    // Four addresses per /24 across eight networks. Reconnect on close.
    const ip = `10.0.${i % 8}.${1 + (Math.floor(i / 8) % 4)}`;
    const body = confirm("drip").padEnd(16000);
    while (true) await hold(ip, body, 16384, false);
  }
  if (scenario.startsWith("read-")) {
    const networks = Number(scenario.slice(5));
    const ip = `10.0.${i % networks}.${networks === 8 ? Math.floor(i / networks) + 1 : 1}`;
    const body = JSON.stringify({ method: "nodeCall", params: [{ message: "getAddressNonce" }] });
    while (performance.now() < start + 40000) {
      if (await post(ip, body)) completed++;
    }
    return;
  }
  if (scenario === "pausedExec") {
    // Two clients in each of eight /24s, eight loops each, send valid
    // confirmations whose replies are about 900 KiB, then stop reading.
    const ip = `10.0.${i % 8}.${1 + (Math.floor(i / 8) % 2)}`;
    for (let n = 0; ; n++) {
      const rpc = JSON.stringify({ ...JSON.parse(confirm(`paused-${i}-${n}`)), bytes: 921600 });
      await hold(ip, rpc, rpc.length, true);
    }
  }
  const prefix = scenario === "multi" || scenario === "slow" || scenario === "headers"
    ? i % 8 : scenario === "largeReplies" ? i : 0;
  const ip = scenario === "slowPairs" ? `10.0.${i % 8}.${1 + Math.floor(i / 16)}` : scenario === "v6" ? `2001:db8:0:${i.toString(16)}::1` : `10.0.${prefix}.${Math.floor(i / (scenario === "headers" ? 8 : 1)) + 1}`;
  if (scenario === "nat4" || scenario === "nat50" || scenario === "app") {
    const count = scenario === "nat4" ? 4 : scenario === "nat50" ? 50 : 25;
    for (let cycle = 0; cycle < 2; cycle++) {
      await Bun.sleep(Math.max(0, start + cycle * 5000 + i * 5000 / count - performance.now()));
      const address = "10.0.0.1";
      const r = await post(address, '{"method":"nodeCall","params":[{"message":"getAddressNonce"}]}');
      if (!r || JSON.parse(r).response.response !== 7 || !await post(address, read)) continue;
      const proof = await post(address, confirm(`nat-${cycle}-${i}`));
      if (proof && await post(address, JSON.stringify({
        method: "execute", params: [{ extra: "broadcastTx", data: JSON.parse(proof) }],
      }))) completed++;
    }
    return;
  }
  let body = read;
  if (scenario === "refused") body = read.padEnd(16384);
  if (scenario === "duplicate") body = '{"method":"execute","method":"nodeCall"}';

  if (scenario === "slow" || scenario === "slowPairs") body = confirm("slow");
  if (scenario === "multi" || scenario === "v6") body = confirm("busy");
  if (scenario === "cpu") {
    const raw = JSON.stringify({ ...JSON.parse(confirm("cpu")), value: "" });
    body = raw.slice(0, -2) + "x".repeat(1048576 - raw.length) + '"}';
  }
  for (;;) {
    if (scenario === "headers") await hold(ip, "", 500, false);
    else if (scenario === "uploads") await hold(ip, '{"method":"execute","data":"', 1048576, false);
    else if (scenario === "smallReplies" || scenario === "largeReplies") {
      const rpc = JSON.stringify({ ...JSON.parse(read), bytes: scenario === "smallReplies" ? 102400 : 8388608 });
      await hold(ip, rpc, rpc.length, true);
    } else {
      if (await post(scenario === "one" ? "10.0.0.1" : scenario === "refused" ? `10.0.0.${1 + i % 4}` : ip, body)) completed++;
    }
    await Bun.sleep(scenario === "cpu" ? 1100 : scenario.startsWith("slow") ? 12 : scenario === "headers" ? 100 :
      scenario === "refused" || scenario === "duplicate" ? 5 : 20);
  }
}

const size: Record<string, number> = {
  one: 8, v4x16: 16, v4x64: 64, v6: 32, multi: 64, slow: 32, slowPairs: 64, headers: 512,
  uploads: 32, smallReplies: 8, largeReplies: 12, refused: 256, duplicate: 8,
  "read-6": 6 * 26, "read-8": 8 * 24, "read-12": 12 * 26,
  cpu: 4, nat4: 4, nat50: 50, app: 25, latency: 1, slowPool: 1, rotation: 1, pausedExec: 128,
};
const length = scenario.startsWith("drip") ? Number(scenario.slice(4)) : size[scenario]!;
await Promise.all(Array.from({ length }, (_, i) => worker(i)));
