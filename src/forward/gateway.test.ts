import { afterEach, expect, test } from "bun:test";
import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { GATE_HEADERS, GatewaySigner, SELF_CLIENT, nodeFetch, nodeURL, setGatewaySigner } from "./gateway.js";

const GENESIS = "9a".repeat(32);
const NODE = "5c".repeat(32);
const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function signer(now = () => 1_700_000_000_000, resolve = async () => ({ key: NODE, genesis: GENESIS })) {
  const { privateKey } = generateKeyPairSync("ed25519");
  return new GatewaySigner(privateKey, resolve, now);
}

function verifies(s: GatewaySigner, h: Record<string, string>, client: string) {
  const message = sha256(`DEMOS_HTTP_AUTH_V2:${GENESIS}:gateway:${s.publicKey}:${client}:` +
    `${h[GATE_HEADERS.timestamp]}:${h[GATE_HEADERS.bodyHash]}:${NODE}`);
  const der = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(s.publicKey, "hex")]);
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  return verify(null, Buffer.from(message), key, Buffer.from(h[GATE_HEADERS.signature]!, "hex"));
}

afterEach(() => setGatewaySigner(undefined));

test("signs a POST over the raw body for the target node and client", async () => {
  const s = signer();
  const body = new TextEncoder().encode('{"method":"execute"}').buffer;
  const h = await s.headers("https://node.example", "POST", new URL("https://node.example/"), body, "203.0.113.5");
  expect(h[GATE_HEADERS.id]).toBe(s.publicKey);
  expect(h[GATE_HEADERS.client]).toBe("203.0.113.5");
  expect(h[GATE_HEADERS.bodyHash]).toBe(sha256('{"method":"execute"}'));
  expect(verifies(s, h, "203.0.113.5")).toBe(true);
  expect(verifies(s, h, "203.0.113.6")).toBe(false);
});

test("signs a GET over its method, path and query, relative to the endpoint path", async () => {
  const s = signer();
  const h = await s.headers("https://node.example/rpc/", "GET", new URL("https://node.example/rpc/info?x=1"), undefined, SELF_CLIENT);
  expect(h[GATE_HEADERS.bodyHash]).toBe(sha256("GET /info?x=1"));
  expect(verifies(s, h, SELF_CLIENT)).toBe(true);
});

test("never repeats a timestamp, so identical requests are not replays", async () => {
  const s = signer(() => 5);
  const a = await s.headers("https://n", "POST", new URL("https://n/"), "{}", "203.0.113.5");
  const b = await s.headers("https://n", "POST", new URL("https://n/"), "{}", "203.0.113.5");
  expect(Number(b[GATE_HEADERS.timestamp])).toBeGreaterThan(Number(a[GATE_HEADERS.timestamp]));
});

test("derives the public key from a hex seed and refuses anything else", () => {
  const s = GatewaySigner.fromSeed("01".repeat(32));
  expect(s.publicKey).toMatch(/^[0-9a-f]{64}$/);
  expect(GatewaySigner.fromSeed("01".repeat(32)).publicKey).toBe(s.publicKey);
  expect(() => GatewaySigner.fromSeed("xyz")).toThrow();
});

test("resolves a node identity once and again after a refusal or a failed lookup", async () => {
  let lookups = 0;
  let fail = true;
  const s = signer(() => 1, async () => {
    lookups++;
    if (fail) throw new Error("down");
    return { key: NODE, genesis: GENESIS };
  });
  await expect(s.headers("https://n", "GET", new URL("https://n/info"), undefined, SELF_CLIENT)).rejects.toThrow("down");
  fail = false;
  await Promise.resolve();
  await s.headers("https://n", "GET", new URL("https://n/info"), undefined, SELF_CLIENT);
  await s.headers("https://n", "GET", new URL("https://n/info"), undefined, SELF_CLIENT);
  expect(lookups).toBe(2);
  s.forget("https://n");
  await s.headers("https://n", "GET", new URL("https://n/info"), undefined, SELF_CLIENT);
  expect(lookups).toBe(3);
});

test("nodeFetch adds the gateway headers only when a signer is set", async () => {
  const seen: Headers[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    seen.push(new Headers(init?.headers));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  try {
    await nodeFetch("https://n", nodeURL("https://n/", "/info"), { headers: { accept: "x" } });
    setGatewaySigner(signer());
    await nodeFetch("https://n", nodeURL("https://n/", "/info"), { headers: { accept: "x" } }, "198.51.100.1");
  } finally {
    globalThis.fetch = original;
  }
  expect(seen[0]!.has(GATE_HEADERS.signature)).toBe(false);
  expect(seen[1]!.get(GATE_HEADERS.client)).toBe("198.51.100.1");
  expect(seen[1]!.get("accept")).toBe("x");
});

test("nodeURL joins a node route onto the endpoint path", () => {
  expect(nodeURL("https://n/", "/info").href).toBe("https://n/info");
  expect(nodeURL("https://n/rpc/", "/publickey").href).toBe("https://n/rpc/publickey");
});
