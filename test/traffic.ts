// Loopback only. Generate the synchronized three-second waves separately
// from the SDK and health sampler, with the supplied logical network IDs.
const [url, scenario] = process.argv.slice(2) as [string, string];
if (new URL(url).hostname !== "127.0.0.1") throw new Error("Loopback fixture only");
const mixed = scenario === "mixed";
const paced = mixed || scenario === "paced" || scenario === "returning";
const period = mixed ? 8000 : scenario === "returning" ? 2000 : paced ? 3200 : 3000;
const count = scenario === "paced" ? 4096 : scenario === "execute" ? 1024 : 2048;
const body = scenario === "execute"
  ? JSON.stringify({ method: "execute", params: [{ extra: "confirmTx", data: { hash: "load" } }] })
  : JSON.stringify({ method: "nodeCall", params: [{ message: paced ? "getAddressNonce" : "getLastBlockNumber" }] });
const confirm = JSON.stringify({ method: "execute", params: [{ extra: "confirmTx", data: { hash: "load" } }] });
const headers = Array.from({ length: count }, (_, i) => ({
  "x-forwarded-for": scenario === "ipv6" ? `2001:db8:${(i % 16).toString(16)}:${(i >> 4).toString(16)}::1`
    : `10.${i >> 8}.${i % 256}.1`,
}));
let sent = 0, completed = 0, refused = 0;
async function wave(start: number) {
  for (const [i, h] of headers.entries()) {
    if (paced && (mixed || i % 16 === 0)) await Bun.sleep(Math.max(0, start + i * period / count - performance.now()));
    sent++;
    fetch(url, { method: "POST", headers: h, body }).then(async r => {
      await r.arrayBuffer();
      if (mixed && r.ok) {
        const response = await fetch(url, { method: "POST", headers: h, body: confirm });
        await response.arrayBuffer();
        if (response.ok) completed++;
        else if (response.status === 429) refused++;
      } else if (r.ok) completed++;
      else if (r.status === 429) refused++;
    }).catch(() => {});
  }
}
process.on("message", () => process.send!({ sent, completed, refused }));
const start = performance.now();
const waves = mixed ? 4 : scenario === "returning" ? 15 : 10;
for (let i = 0; i < waves; i++) {
  await Bun.sleep(Math.max(0, start + period * i - performance.now()));
  await wave(start + period * i);
}
