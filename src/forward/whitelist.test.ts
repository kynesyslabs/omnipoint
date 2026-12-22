import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { nodeGetRoute } from "./routes.js";
import { boundAudience } from "./bound.js";
import { upstreamURL } from "./proxy.js";
import { classify } from "./rpc.js";

const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;

test("node GET routes keep their query and drop any /rpc prefix", () => {
  expect(nodeGetRoute("/rpc/info")).toEqual({ path: "/info", bulk: false });
  expect(nodeGetRoute("/storage-program/search?q=a&limit=5")).toEqual({ path: "/storage-program/search?q=a&limit=5", bulk: true });
  expect(nodeGetRoute("/storage-program/x/field/f/item/3")?.bulk).toBe(false);
  expect(nodeGetRoute("/zk/merkle/proof/0xabc")?.path).toBe("/zk/merkle/proof/0xabc");
});

test("node GET routes refuse unlisted routes and targets URL parsing would move", () => {
  for (const raw of ["/diagnostics", "/health", "/", "/info/", "/storage-program/../info", "/storage-program/%2E%2E/all",
    "/storage-program/a%2Fb", "/storage-program/a%5cb", "/zk/nullifier/", "/info?x=<y>", "/info#x",
    "/storage-program/" + "a".repeat(600), "/info?" + "a".repeat(2000)]) {
    expect(nodeGetRoute(raw)).toBeUndefined();
  }
});

test("upstream URLs are the RPC route or a listed GET route under the endpoint path", () => {
  expect(upstreamURL("https://v.example/api", "/info?x=1").href).toBe("https://v.example/api/info?x=1");
  expect(upstreamURL("https://v.example/api/", "/").href).toBe("https://v.example/api/");
  expect(() => upstreamURL("https://v.example/", "/rpc/info")).toThrow();
  expect(() => upstreamURL("https://v.example/", "/diagnostics")).toThrow();
});

test("classify routes gcr_routine, bridge and web2 proxy reads and nothing peer-only", () => {
  expect(classify(json({ method: "gcr_routine", params: [{ method: "getPoints", params: ["a"] }] }))).toEqual({ kind: "read", bulk: false });
  expect(classify(json({ method: "gcr_routine", params: [{ method: "getTopAccountsByPoints" }] }))).toEqual({ kind: "read", bulk: true });
  expect(classify(json({ method: "gcr_routine", params: [{ method: "updateSyncData", params: [] }] })).forbidden).toBe(true);
  expect(classify(json({ method: "gcr_routine", params: [{ method: "getPoints" }, {}] })).forbidden).toBe(true);
  expect(classify(json({ method: "web2ProxyRequest", params: [{ type: "execute", message: {} }] })).forbidden).toBe(true);
  expect(classify(json({ method: "web2ProxyRequest", params: [{ message: { web2Request: {} } }] })).web2).toBeDefined();
  expect(classify(json({ method: "nodeCall", params: [{ message: "getStorageProgramAll", data: {} }] }))).toMatchObject({ kind: "read", bulk: true });
  expect(classify(json({ method: "nodeCall", params: [{ message: "getAddressInfo", data: {} }] }))).toMatchObject({ wallet: true, bulk: false });
  for (const method of ["hello_peer", "mempool", "consensus_routine", "auth", "peerlist", "verifyProof", "rate-limit/unblock"]) {
    expect(classify(json({ method, params: [{}] })).forbidden).toBe(true);
  }
  expect(classify(undefined, undefined, { path: "/info", bulk: false })).toEqual({ kind: "read", bulk: false });
});

test("body-bound credentials must hash this body and name a node", () => {
  const body = json({ method: "nodeCall", params: [{ message: "requestTLSNproxy", data: {} }] });
  const hash = createHash("sha256").update(new Uint8Array(body)).digest("hex");
  const key = "AB".repeat(32);
  const headers = (extra: Record<string, string>) => new Headers({ identity: "ed25519:x", signature: "s", timestamp: "1", ...extra });
  expect(boundAudience(headers({ "body-hash": hash.toUpperCase(), audience: "0x" + key }), body)).toBe(key.toLowerCase());
  expect(boundAudience(headers({ "body-hash": createHash("sha256").update("").digest("hex"), audience: key }), undefined)).toBe(key.toLowerCase());
  expect(boundAudience(headers({ "body-hash": "00".repeat(32), audience: key }), body)).toBeNull();
  expect(boundAudience(headers({ "body-hash": hash, audience: "ab" }), body)).toBeNull();
  expect(boundAudience(new Headers({ "body-hash": hash, audience: key }), body)).toBeNull();
});
