// Keep the SDK adapters and their socket queues out of the measuring process.
import type { RPCResponseWithValidityData } from "@kynesyslabs/demosdk/types";
import { sdk, transaction } from "./wallet.js";

const [url, ip, variant] = process.argv.slice(2) as [string, string, string];
if (new URL(url).hostname !== "127.0.0.1") throw new Error("Loopback fixture only");
// "abort" variants hang up 100 ms after sending each signed confirmation
// and never read the reply.
const abort = variant.startsWith("abort");
// "cloner" (Opus F1 at a857c72): confirm one transaction at a time through
// the SDK, then replay its exact broadcast body, with validity data the
// node rejects, from four addresses in the same /24 as fast as possible.
// "cloner" paces each address at 25 copies/s, "cloner100" at 100/s.
const cloner = variant.startsWith("cloner");
const cloneRate = variant === "cloner100" ? 100 : 25;
let captured: { headers: Headers; body: ArrayBuffer } | undefined;
let copies = 0, open = 0;
const sends: Promise<void>[] = [];
const base = ip.split(".").slice(0, 3).join(".");
// One copy of the latest broadcast from one of four addresses in the /24,
// without waiting for the reply (at most 512 open per process).
const send = (n: number) => {
  if (!captured || open >= 512) return;
  const headers = new Headers(captured.headers);
  headers.set("x-forwarded-for", `${base}.${1 + n % 4}`);
  copies++;
  open++;
  sends.push(fetch(url, { method: "POST", headers, body: captured.body }).then(r => r.arrayBuffer())
    .then(() => {}, () => {}).finally(() => { open--; }));
};
const adapter = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const headers = new Headers(req.headers);
    headers.set("x-forwarded-for", ip);
    const body = await req.arrayBuffer();
    if (cloner && Buffer.from(body).includes("broadcastTx")) {
      captured = { headers, body };
      // 64 copies at once while the receipt is fresh, then the paced flood.
      for (let k = 0; k < 64; k++) send(k);
    }
    if (abort && Buffer.from(body).includes("confirmTx")) {
      return fetch(url, { method: req.method, headers, body, signal: AbortSignal.timeout(100) })
        .catch(() => new Response(null, { status: 599 }));
    }
    return fetch(url, { method: req.method, headers, body });
  },
});
await sdk(adapter.url);
process.send!("ready");
process.once("message", async (seconds: number) => {
  let attempts = 0, confirmed = 0;
  const start = performance.now();
  const flow = async () => {
    const client = await sdk(adapter.url);
    if (await client.getAddressNonce("aa") !== 7) return Bun.sleep(20);
    const tx = transaction("competing-" + attempts++);
    const reply = await (client.call("execute", "", tx, "confirmTx") as Promise<RPCResponseWithValidityData>)
      .catch(() => undefined);
    if (reply?.result !== 200) return;
    confirmed++;
    if (variant === "rejected") {
      reply.response.data.valid = false;
      // The mock counts actual HTTP 400s, independently of SDK error handling.
      await client.call("execute", "", reply, "broadcastTx").catch(() => {});
    }
  };
  if (variant === "unpaced") {
    const end = start + seconds * 1000;
    await Promise.all(Array.from({ length: 128 }, async (_, i) => {
      const headers = { "x-forwarded-for": `${base}.${1 + i % 4}` };
      while (performance.now() < end) {
        const data = { hash: String(attempts++), content: { to: "competing-load" } };
        const body = JSON.stringify({ method: "execute", params: [{ extra: "confirmTx", data }] });
        const reply = await fetch(url, { method: "POST", headers, body });
        await reply.arrayBuffer();
        if (reply.ok) confirmed++;
      }
    }));
  } else if (cloner) {
    const end = start + seconds * 1000;
    const mint = async () => {
      while (performance.now() < end) {
        const client = await sdk(adapter.url);
        const reply = await (client.call("execute", "", transaction("competing-" + attempts++), "confirmTx") as
          Promise<RPCResponseWithValidityData>).catch(() => undefined);
        if (reply?.result !== 200) continue;
        confirmed++;
        reply.response.data.valid = false;
        // Its body becomes the copies' body while this send is forwarded.
        await client.call("execute", "", reply, "broadcastTx").catch(() => {});
      }
    };
    // Paced per address. An unpaced flood on the test host saturates every
    // core, so it measures the host rather than the instance.
    const flood = async () => {
      for (let n = 0; performance.now() < end; n++) {
        await Bun.sleep(Math.max(0, start + n * 1000 / (4 * cloneRate) - performance.now()));
        send(n);
      }
    };
    await Promise.all([mint(), flood()]);
    await Promise.all(sends);
    // Copies are this variant's offered load.
    attempts = copies;
  } else if (variant === "neighbour") {
    await Promise.all(Array.from({ length: seconds * 2 }, async (_, i) => {
      await Bun.sleep(Math.max(0, start + i * 500 - performance.now()));
      await flow();
    }));
  } else {
    await Promise.all(Array.from({ length: variant === "eightLoops" || abort ? 8 : 48 }, async () => {
      while (performance.now() < start + seconds * 1000) await flow();
    }));
  }
  process.send!({ attempts, confirmed });
});
