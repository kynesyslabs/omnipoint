import { readBody } from "../forward/proxy.js";
import { nodeFetch } from "../forward/gateway.js";
import type { PingResult } from "../types.js";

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

export async function pingEndpoint(url: string, timeoutMs: number): Promise<PingResult> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await nodeFetch(url, new URL(url), {
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(buildBody("getLastBlockNumber")),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - start;

    if (!res.ok) {
      await res.body?.cancel();
      return {
        kind: "ping",
        timestamp: Date.now(),
        reachable: false,
        latencyMs,
        blockNumber: null,
        failure: "http_error",
        error: `HTTP ${res.status}`,
      };
    }

    let data: any;
    try {
      data = JSON.parse(new TextDecoder().decode(await readBody(res, 65536, undefined, timeoutMs)));
    } catch {
      return {
        kind: "ping",
        timestamp: Date.now(),
        reachable: false,
        latencyMs,
        blockNumber: null,
        failure: "protocol_error",
        error: "Invalid JSON",
      };
    }

    if (data.result !== 200) {
      return {
        kind: "ping",
        timestamp: Date.now(),
        reachable: false,
        latencyMs,
        blockNumber: null,
        failure: "protocol_error",
        error: `result=${data.result}`,
      };
    }

    const blockNumber = typeof data.response === "number" ? data.response : null;

    return {
      kind: "ping",
      timestamp: Date.now(),
      reachable: true,
      latencyMs,
      blockNumber,
      failure: "ok",
    };
  } catch (err: any) {
    if (err.name === "AbortError") {
      return {
        kind: "ping",
        timestamp: Date.now(),
        reachable: false,
        latencyMs: timeoutMs,
        blockNumber: null,
        failure: "timeout",
        error: "Request aborted",
      };
    }
    return {
      kind: "ping",
      timestamp: Date.now(),
      reachable: false,
      latencyMs: timeoutMs,
      blockNumber: null,
      failure: "network_error",
      error: err.message ?? String(err),
    };
  } finally { clearTimeout(timer); }
}
