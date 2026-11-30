import type { RPCEndpoint } from "../types.js";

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

export function stripRpcPrefix(pathname: string): string {
  return pathname.replace(/^\/rpc/, "") || "/";
}

export async function forwardRequest(
  req: Request,
  endpoint: RPCEndpoint,
  path: string,
  body: ArrayBuffer | undefined // pre-read by the caller so retries can resend it
): Promise<Response> {
  const url = endpoint.url + path;

  const headers = new Headers();
  for (const [key, value] of req.headers.entries()) {
    const lower = key.toLowerCase();
    if (!HOP_BY_HOP.has(lower)) {
      headers.set(key, value);
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    const upstream = await fetch(url, {
      method: req.method,
      headers,
      body,
      signal: controller.signal,
      redirect: "follow",
    });

    const responseHeaders = new Headers();
    for (const [key, value] of upstream.headers.entries()) {
      const lower = key.toLowerCase();
      if (!HOP_BY_HOP.has(lower)) {
        responseHeaders.set(key, value);
      }
    }

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    });
  } finally {
    clearTimeout(timeout);
  }
}
