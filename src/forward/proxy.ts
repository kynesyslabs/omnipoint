import { MAX_BUFFERED } from "./scheduler.js";
import type { RPCEndpoint } from "../types.js";
import { nodeFetch } from "./gateway.js";
import { nodeGetRoute } from "./routes.js";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
]);

export function stripRpcPrefix(path: string) {
  return path === "/" || path === "/rpc" || path === "/rpc/" ? "/" : undefined;
}

// `path` is "/" (the RPC route) or a GET route from nodeGetRoute, with its
// query, placed under the endpoint's own path.
export function upstreamURL(base: string, path: string) {
  if (path !== "/" && nodeGetRoute(path)?.path !== path) throw new TypeError("Invalid upstream path");
  const target = new URL(base);
  target.hash = "";
  if (path === "/") {
    if (!target.pathname.endsWith("/")) target.pathname += "/";
    target.search = "";
    return target;
  }
  const at = path.indexOf("?");
  target.pathname = target.pathname.replace(/\/+$/, "") + (at < 0 ? path : path.slice(0, at));
  target.search = at < 0 ? "" : path.slice(at);
  return target;
}

export class TooLarge extends Error {}

export class UploadTimeout extends Error {}
export class OverBudget extends Error {
  // `drained`: the rest of a small declared body was read and discarded,
  // so the connection can carry the next request.
  constructor(readonly wait: number, readonly drained = false) { super("Upload budget exceeded"); }
}

export function supportedEncoding(headers: Headers) {
  const coding = headers.get("content-encoding");
  if (coding !== null && coding.trim().toLowerCase() !== "identity") return false;
  return (headers.get("content-type") ?? "").split(";").every(part =>
    !/^\s*charset\b/i.test(part) || /^\s*charset\s*=\s*(?:"utf-?8"|utf-?8)\s*$/i.test(part));
}

// Keep small, fully drained requests reusable without retaining a second
// copy of the body. Both early refusal and mid-upload refusal share this cap.
const REFUSAL_MS = 1000;
const CLIENT_CREDENTIALS = ["accept", "identity", "signature", "timestamp", "body-hash", "audience"];
export class RefusalDrains {
  private active = 0;
  private clients = new Map<string, number>();

  async discard(req: Request, client: string,
    reader?: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">, size = 0) {
    const length = Number(req.headers.get("content-length"));
    if (!(length > 0 && length <= MAX_BUFFERED) || req.headers.has("transfer-encoding")) return false;
    if (size === length) return true;
    const held = this.clients.get(client) ?? 0;
    if (this.active >= 1024 || held >= 64) {
      // Closing immediately drives reconnect loops that starve Bun's timers.
      // Hold the refusal without acquiring another reader or buffering chunks.
      await Bun.sleep(REFUSAL_MS);
      return false;
    }
    reader ??= req.body?.getReader();
    if (!reader) return false;
    this.active++;
    this.clients.set(client, held + 1);
    const timer = setTimeout(() => reader.cancel().catch(() => {}), REFUSAL_MS);
    try {
      while (size < length) {
        const chunk = await reader.read();
        if (chunk.done) return false;
        size += chunk.value.byteLength;
      }
      return size === length;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      this.active--;
      const left = this.clients.get(client)! - 1;
      if (left) this.clients.set(client, left);
      else this.clients.delete(client);
    }
  }
}

export async function readBody(req: Request | Response, limit: number,
                               receive?: (chunk: Uint8Array) => number, timeout = 5000,
                               canWait?: () => boolean | number,
                               refusal?: { drains: RefusalDrains; client: string }) {
  if (Number(req.headers.get("content-length")) > limit) {
    req.body?.cancel().catch(() => {});
    throw new TooLarge();
  }
  if (!req.body) return;
  const reader = req.body.getReader();
  const sink = new Bun.ArrayBufferSink();
  sink.start();
  let size = 0;
  let yieldAt = 512 * 1024;
  let expired = false;
  // Without a full upload permit, allow only the bounded small-body grace
  // or the current turn. Exhaustion is a limit error, not a client timeout.
  let bufferedOnly = false;
  const deadline = (ms: number) => {
    const permit = canWait?.() ?? true;
    bufferedOnly = permit !== true;
    return setTimeout(expire, permit === true ? ms : Number(permit));
  };
  const expire = () => {
    expired = true;
    reader.cancel().catch(() => {});
  };
  let timer = deadline(timeout);
  let first = true;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (expired && bufferedOnly) throw new OverBudget(1);
      if (expired) throw new UploadTimeout();
      if (done) return sink.end() as ArrayBuffer;
      size += value.byteLength;
      const denied = receive?.(value);
      if (size > limit) throw new TooLarge();
      if (denied) {
        // A refused small declared body (at most 16 KiB, usually already
        // buffered) is read to its end within the same deadline, never stored.
        const drained = refusal && req instanceof Request &&
          await refusal.drains.discard(req, refusal.client, reader, size);
        throw new OverBudget(denied, drained && !expired);
      }
      if (canWait && size > 0 && (first || (!bufferedOnly && canWait() !== true))) {
        first = false;
        clearTimeout(timer);
        timer = deadline(2000);
      }
      sink.write(value);
      // A set of already buffered large upstream replies can otherwise
      // occupy an entire turn copying into sinks.
      if (req instanceof Response && size >= yieldAt) {
        yieldAt = size + 512 * 1024;
        await Bun.sleep(1);
      }
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function forwardRequest(
  req: Request,
  endpoint: RPCEndpoint,
  path: string,
  clientIp: string,
  body: ArrayBuffer | undefined,
  credentials = false,
  // A validator cannot un-receive an execute. Keep it (and the caller's
  // position and reservation) until it settles or reaches the deadline.
  detached = false,
): Promise<Response> {
  const url = upstreamURL(endpoint.url, path);

  const get = req.method === "GET";
  const headers = new Headers();
  if (!get) headers.set("content-type", "application/json");
  // The node checks client credentials; body-bound ones name it as audience.
  for (const name of credentials ? CLIENT_CREDENTIALS : ["accept"]) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  headers.set("X-Forwarded-For", clientIp);
  headers.set("accept-encoding", "identity");

  const upstream = await nodeFetch(endpoint.url, url, {
    method: get ? "GET" : "POST",
    headers,
    body: get ? undefined : body,
    signal: detached ? AbortSignal.timeout(30000) : AbortSignal.any([req.signal, AbortSignal.timeout(30000)]),
    redirect: "manual",
    decompress: false,
  } as RequestInit, clientIp);
  const responseHeaders = new Headers(upstream.headers);
  for (const key of HOP_BY_HOP) responseHeaders.delete(key);
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  });
}
