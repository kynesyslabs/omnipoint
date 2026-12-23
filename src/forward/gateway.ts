import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { readBody } from "./proxy.js";
import { nodeKey } from "./rpc.js";

// Validators on gated networks serve user calls only when a gateway they
// list signed the request for them. The message is the node's
// httpAuthMessage with identity "gateway:<key>:<client>" and the target
// node's key as audience (node docs/design/omnipoint-gateway-gate.md).
export const GATE_HEADERS = {
  id: "gateid",
  signature: "gatesig",
  timestamp: "gatetime",
  bodyHash: "gatebody",
  client: "gatefor",
} as const;

const HTTP_AUTH_DOMAIN = "DEMOS_HTTP_AUTH_V2";
// Signed as the client of OmniPoint's own probes and discovery reads.
export const SELF_CLIENT = "0.0.0.0";
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const IDENTITY_TTL_MS = 10 * 60 * 1000;

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

export type NodeIdentity = { key: string; genesis: string };
export type ResolveIdentity = (base: string) => Promise<NodeIdentity>;

export class GatewaySigner {
  readonly publicKey: string;
  private identities = new Map<string, { at: number; value: Promise<NodeIdentity> }>();
  private lastTimestamp = 0;

  constructor(private privateKey: KeyObject, private resolve: ResolveIdentity = fetchNodeIdentity,
              private now = () => Date.now()) {
    const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
    this.publicKey = spki.subarray(-32).toString("hex");
  }

  static fromSeed(seedHex: string, resolve?: ResolveIdentity) {
    if (!/^[0-9a-f]{64}$/i.test(seedHex)) throw new Error("Gateway key must be a 32-byte hex seed");
    const der = Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seedHex, "hex")]);
    return new GatewaySigner(createPrivateKey({ key: der, format: "der", type: "pkcs8" }), resolve);
  }

  // Headers for one request to the node at `base`. `target` is the full
  // upstream URL; a request without a body signs "<METHOD> <path><query>",
  // the path taken relative to `base` as the node receives it.
  async headers(base: string, method: string, target: URL, body: ArrayBuffer | Uint8Array | string | undefined,
                client: string): Promise<Record<string, string>> {
    const { key, genesis } = await this.identity(base);
    const upper = method.toUpperCase();
    const bodyHash = upper === "POST"
      ? sha256(typeof body === "string" ? body : new Uint8Array(body ?? new ArrayBuffer(0)))
      : sha256(`${upper} ${relativePath(base, target)}${target.search}`);
    // Strictly increasing, so two identical requests in one millisecond
    // are not refused as replays.
    const timestamp = String(this.lastTimestamp = Math.max(this.now(), this.lastTimestamp + 1));
    const message = sha256(
      `${HTTP_AUTH_DOMAIN}:${genesis}:gateway:${this.publicKey}:${client}:${timestamp}:${bodyHash}:${key}`);
    return {
      [GATE_HEADERS.id]: this.publicKey,
      [GATE_HEADERS.signature]: sign(null, Buffer.from(message), this.privateKey).toString("hex"),
      [GATE_HEADERS.timestamp]: timestamp,
      [GATE_HEADERS.bodyHash]: bodyHash,
      [GATE_HEADERS.client]: client,
    };
  }

  // A refused signature can mean the node changed key or network.
  forget(base: string) {
    this.identities.delete(base);
  }

  private identity(base: string) {
    const cached = this.identities.get(base);
    if (cached && this.now() - cached.at < IDENTITY_TTL_MS) return cached.value;
    const value = this.resolve(base);
    this.identities.set(base, { at: this.now(), value });
    value.catch(() => { if (this.identities.get(base)?.value === value) this.identities.delete(base); });
    return value;
  }
}

function relativePath(base: string, target: URL) {
  const prefix = new URL(base).pathname.replace(/\/+$/, "");
  const path = prefix && target.pathname.startsWith(prefix + "/") ? target.pathname.slice(prefix.length) : target.pathname;
  return path || "/";
}

export function nodeURL(base: string, path: string) {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  url.search = url.hash = "";
  return url;
}

// Both routes stay open on gated nodes, so a gateway can sign for them.
export async function fetchNodeIdentity(base: string): Promise<NodeIdentity> {
  const read = async (path: string, limit: number) => {
    const res = await fetch(nodeURL(base, path), {
      redirect: "error", signal: AbortSignal.timeout(5000), headers: { "accept-encoding": "identity" },
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`${path} HTTP ${res.status}`);
    }
    return JSON.parse(new TextDecoder().decode(await readBody(res, limit, undefined, 5000)));
  };
  const raw = await read("/publickey", 4096);
  const key = typeof raw === "string" && raw.length <= 66 ? nodeKey(raw) : undefined;
  if (!key || key.length !== 64) throw new Error("Node served no public key");
  const block = await read("/genesisBlock", 16 * 1024 ** 2);
  if (typeof block?.hash !== "string" || !/^[0-9a-f]{64}$/i.test(block.hash)) {
    throw new Error("Node served no genesis hash");
  }
  return { key, genesis: block.hash };
}

let signer: GatewaySigner | undefined;

export function setGatewaySigner(value: GatewaySigner | undefined) {
  signer = value;
}

export function gatewaySigner() {
  return signer;
}

// fetch() to a node, signed when a gateway key is configured.
export async function nodeFetch(base: string, target: URL, init: RequestInit & { method?: string },
                                client = SELF_CLIENT): Promise<Response> {
  if (!signer) return fetch(target, init);
  const body = init.body as ArrayBuffer | Uint8Array | string | undefined;
  const gate = await signer.headers(base, init.method ?? "GET", target, body ?? undefined, client);
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(gate)) headers.set(name, value);
  const res = await fetch(target, { ...init, headers });
  if (res.status === 401) signer.forget(base);
  return res;
}
