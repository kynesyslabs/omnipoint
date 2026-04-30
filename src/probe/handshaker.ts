import type { HandshakeResult, FailureCategory } from "../types.js";

function buildBody(message: string) {
  return {
    method: "nodeCall",
    params: [
      {
        type: "nodeCall",
        message,
        sender: null,
        receiver: null,
        timestamp: null,
        data: {},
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
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildBody("getPeerIdentity")),
    signal,
  });
  const latencyMs = Date.now() - start;

  if (!res.ok) {
    throw new ProbeError("http_error", `HTTP ${res.status}`, latencyMs);
  }

  let data: any;
  try {
    data = await res.json();
  } catch {
    throw new ProbeError("protocol_error", "Invalid JSON", latencyMs);
  }

  if (data.result !== 200) {
    throw new ProbeError("protocol_error", `result=${data.result}`, latencyMs);
  }

  return { identity: String(data.response ?? ""), latencyMs };
}

async function fetchBlockNumber(
  url: string,
  signal: AbortSignal
): Promise<{ blockNumber: number | null; latencyMs: number }> {
  const start = Date.now();
  const res = await fetch(url, {
    method: "POST",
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
    data = await res.json();
  } catch {
    throw new ProbeError("protocol_error", "Invalid JSON", latencyMs);
  }

  if (data.result !== 200) {
    throw new ProbeError("protocol_error", `result=${data.result}`, latencyMs);
  }

  return { blockNumber: typeof data.response === "number" ? data.response : null, latencyMs };
}

export async function handshakeEndpoint(url: string, timeoutMs: number): Promise<HandshakeResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const { identity } = await fetchPeerIdentity(url, controller.signal);
    const { blockNumber } = await fetchBlockNumber(url, controller.signal);
    clearTimeout(timer);
    const latencyMs = Date.now() - start;

    return {
      kind: "handshake",
      timestamp: Date.now(),
      success: true,
      peerIdentity: identity,
      blockNumber,
      latencyMs,
      failure: "ok",
    };
  } catch (err: any) {
    clearTimeout(timer);
    const elapsed = Date.now() - start;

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
}
