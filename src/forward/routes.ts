// Node GET routes OmniPoint forwards. Gated validators answer them only for
// a gateway. Diagnostics, logs, rate-limit stats, MCP, SSE and peer routes
// stay unforwarded.

// `tlsn`: the SDK reads /publickey to choose the node it then asks for a
// TLSNotary relay, so that answer must come from a node that has one.
export type GetRoute = { path: string; bulk: boolean; tlsn?: boolean };

const TLSN_ROUTES: ReadonlySet<string> = new Set(["/publickey", "/tlsnotary/info", "/tlsnotary/health"]);

const MAX_PATH = 512;
const MAX_QUERY = 1024;
// One path segment: unreserved and sub-delims, or percent escapes other
// than an encoded dot, slash or backslash (URL parsing would turn them into
// other routes), and never "." or "..".
const SEGMENT = String.raw`(?!\.{1,2}(?:/|$))(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%(?!2[eEfF]|5[cC])[0-9A-Fa-f]{2})+`;
const QUERY = /^[A-Za-z0-9._~!$&'()*+,;=:@/?%-]*$/;

const EXACT: Record<string, boolean> = {
  "/info": false, "/version": false, "/ping": false, "/publickey": false,
  "/genesis": true, "/genesisBlock": true, "/identities": true,
  "/tlsnotary/info": false, "/tlsnotary/health": false, "/zk/merkle-root": false,
};

const PATTERNS: [RegExp, boolean][] = [
  [new RegExp(`^/storage-program/search(?:/${SEGMENT})?$`), true],
  [new RegExp(`^/storage-program/owner/${SEGMENT}$`), true],
  [new RegExp(`^/storage-program/${SEGMENT}/all$`), true],
  [new RegExp(`^/storage-program/${SEGMENT}(?:/(?:fields|has/${SEGMENT}|type/${SEGMENT}|field/${SEGMENT}(?:/item/${SEGMENT})?))?$`), false],
  [new RegExp(`^/zk/merkle/proof/${SEGMENT}$`), false],
  [new RegExp(`^/zk/nullifier/${SEGMENT}$`), false],
];

// `raw` is the request target as received: path and query, optionally under
// /rpc. Returns the target to request from the node, or undefined.
export function nodeGetRoute(raw: string): GetRoute | undefined {
  const at = raw.indexOf("?");
  let path = at < 0 ? raw : raw.slice(0, at);
  const query = at < 0 ? "" : raw.slice(at);
  if (path.length > MAX_PATH || query.length > MAX_QUERY || raw.includes("#") || !QUERY.test(query)) return;
  if (path.startsWith("/rpc/")) path = path.slice(4);
  const exact = Object.hasOwn(EXACT, path) ? EXACT[path] : undefined;
  if (exact !== undefined) return { path: path + query, bulk: exact, tlsn: TLSN_ROUTES.has(path) || undefined };
  for (const [pattern, bulk] of PATTERNS) if (pattern.test(path)) return { path: path + query, bulk };
}
