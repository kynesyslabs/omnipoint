import { readBody } from "../forward/proxy.js";
import { nodeKey } from "../forward/rpc.js";
import { nodeFetch, nodeURL } from "../forward/gateway.js";
import type { HandshakeResult, FailureCategory, NetworkInfo } from "../types.js";

function buildBody(message: string, data: Record<string, unknown> = {}) {
  return {
    method: "nodeCall",
    params: [
      {
        type: "nodeCall",
        message,
        sender: null,
        receiver: null,
        timestamp: null,
        data,
        extra: "",
      },
    ],
  };
}

class ProbeError extends Error {
  constructor(
    public category: FailureCategory,
    message: string,
    public latencyMs: number
  ) {
    super(message);
    this.name = "ProbeError";
  }
}

async function fetchPeerIdentity(
  url: string,
  signal: AbortSignal
): Promise<{ identity: string; latencyMs: number }> {
  const start = Date.now();
  // Nodes have no getPeerIdentity nodeCall; identity is served by GET /info.
  const res = await nodeFetch(url, nodeURL(url, "/info"), { signal, redirect: "error" });
  const latencyMs = Date.now() - start;

  if (!res.ok) {
    throw new ProbeError("http_error", `HTTP ${res.status}`, latencyMs);
  }

  let data: any;
  try {
    data = JSON.parse(new TextDecoder().decode(await readBody(res, 65536)));
  } catch {
    throw new ProbeError("protocol_error", "Invalid JSON", latencyMs);
  }

  if (typeof data?.identity !== "string" || !data.identity) {
    throw new ProbeError("protocol_error", "No identity in /info", latencyMs);
  }

  return { identity: nodeKey(data.identity) ?? data.identity, latencyMs };
}

async function fetchBlockNumber(
  url: string,
  signal: AbortSignal
): Promise<{ blockNumber: number | null; latencyMs: number }> {
  const start = Date.now();
  const res = await nodeFetch(url, new URL(url), {
    redirect: "error", method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildBody("getLastBlockNumber")),
    signal,
  });
  const latencyMs = Date.now() - start;

  if (!res.ok) {
    throw new ProbeError("http_error", `HTTP ${res.status}`, latencyMs);
  }

  let data: any;
  try {
    data = JSON.parse(new TextDecoder().decode(await readBody(res, 65536)));
  } catch {
    throw new ProbeError("protocol_error", "Invalid JSON", latencyMs);
  }

  if (data.result !== 200) {
    throw new ProbeError("protocol_error", `result=${data.result}`, latencyMs);
  }

  return { blockNumber: typeof data.response === "number" ? data.response : null, latencyMs };
}

// Optional, independently metered nodeCall. Older validators can still
// pass the identity and block checks without reporting their fork state.
async function fetchNetworkInfo(url: string, signal: AbortSignal): Promise<NetworkInfo | undefined> {
  try {
    const res = await nodeFetch(url, new URL(url), {
      method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildBody("getNetworkInfo")),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return;
    }
    const rpc = JSON.parse(new TextDecoder().decode(await readBody(res, 65536)));
    if (rpc?.result !== 200 || rpc.error) return;
    const { chainId, forks } = rpc.response;
    const signatureDomain = forks?.signatureDomain?.activated;
    const nonceEnforcement = forks?.nonceEnforcement?.activated;
    if (typeof signatureDomain !== "boolean" || typeof nonceEnforcement !== "boolean" ||
        (chainId !== null && (!Number.isSafeInteger(chainId) || chainId < 0))) return;
    return { chainId, signatureDomain, nonceEnforcement };
  } catch {
    return;
  }
}

// Optional like getNetworkInfo: no answer leaves the subnet out of the result.
async function fetchSubnets(
  url: string, subnets: readonly string[], signal: AbortSignal, permit: () => boolean,
): Promise<Record<string, boolean>> {
  const found: Record<string, boolean> = {};
  for (const l2psUid of subnets) {
    if (!permit()) break;
    try {
      const res = await nodeFetch(url, new URL(url), {
        method: "POST", redirect: "error", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildBody("getL2PSParticipationById", { l2psUid })),
      });
      if (!res.ok) {
        await res.body?.cancel();
        continue;
      }
      const rpc = JSON.parse(new TextDecoder().decode(await readBody(res, 65536)));
      const answer = rpc?.result === 200 ? rpc.response?.participating : undefined;
      if (typeof answer === "boolean") found[l2psUid] = answer;
    } catch {
      continue;
    }
  }
  return found;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFailureResult(
  err: any,
  timeoutMs: number,
  elapsed: number
): HandshakeResult {
  if (err.name === "AbortError") {
    return {
      kind: "handshake",
      timestamp: Date.now(),
      success: false,
      peerIdentity: null,
      blockNumber: null,
      latencyMs: timeoutMs,
      failure: "timeout",
      error: "Request aborted",
    };
  }

  if (err instanceof ProbeError) {
    return {
      kind: "handshake",
      timestamp: Date.now(),
      success: false,
      peerIdentity: null,
      blockNumber: null,
      latencyMs: err.latencyMs ?? elapsed,
      failure: err.category,
      error: err.message,
    };
  }

  return {
    kind: "handshake",
    timestamp: Date.now(),
    success: false,
    peerIdentity: null,
    blockNumber: null,
    latencyMs: timeoutMs,
    failure: "network_error",
    error: err.message ?? String(err),
  };
}

async function tryHandshake(
  url: string,
  timeoutMs: number, permit: () => boolean, l2ps: readonly string[]
): Promise<{ success: true; networkInfo?: NetworkInfo; subnets: Record<string, boolean>; identity: string; blockNumber: number | null; latencyMs: number } | { success: false; err: any; elapsed: number }> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const { identity } = await fetchPeerIdentity(url, controller.signal);
    if (!permit()) throw new Error("Local probe quota");
    const { blockNumber } = await fetchBlockNumber(url, controller.signal);
    const latencyMs = Date.now() - start;
    const networkInfo = permit() ? await fetchNetworkInfo(url, controller.signal) : undefined;
    const subnets = await fetchSubnets(url, l2ps, controller.signal, permit);
    clearTimeout(timer);
    return { success: true, identity, blockNumber, latencyMs, networkInfo, subnets };
  } catch (err: any) {
    clearTimeout(timer);
    return { success: false, err, elapsed: Date.now() - start };
  }
}

export async function handshakeEndpoint(url: string, timeoutMs: number, permit = () => true,
  l2ps: readonly string[] = []): Promise<HandshakeResult> {
  const first = await tryHandshake(url, timeoutMs, permit, l2ps);

  if (first.success) {
    return {
      kind: "handshake",
      timestamp: Date.now(),
      success: true,
      peerIdentity: first.identity,
      networkInfo: first.networkInfo,
      subnets: first.subnets,
      blockNumber: first.blockNumber,
      latencyMs: first.latencyMs,
      failure: "ok",
    };
  }

  // Retry after 3 seconds
  await sleep(3000);
  const second = await tryHandshake(url, timeoutMs, permit, l2ps);

  if (second.success) {
    return {
      kind: "handshake",
      timestamp: Date.now(),
      success: true,
      peerIdentity: second.identity,
      networkInfo: second.networkInfo,
      subnets: second.subnets,
      blockNumber: second.blockNumber,
      latencyMs: first.elapsed + 3000 + (second as any).latencyMs,
      failure: "ok",
    };
  }

  return makeFailureResult(second.err, timeoutMs, second.elapsed);
}
