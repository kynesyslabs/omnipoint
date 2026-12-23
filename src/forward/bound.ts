import { createHash } from "node:crypto";
import { nodeKey } from "./rpc.js";

// A body-bound client call (SDK bodyBoundNodeCall, storage reader proofs)
// is signed over its body for one node, named in the `audience` header.
// Only that node can accept it, and it verifies the signature itself. Here:
// the headers are well formed and `body-hash` is this body's hash, so a
// call is never pinned to a node by headers copied from another request.
// Returns the audience key, or null when the credentials cannot be valid.
export function boundAudience(headers: Headers, body: ArrayBuffer | undefined): string | null {
  const audience = nodeKey(headers.get("audience"));
  const bodyHash = headers.get("body-hash")?.toLowerCase();
  if (!audience || audience.length !== 64 || !bodyHash || !/^[0-9a-f]{64}$/.test(bodyHash)) return null;
  if (!headers.get("identity") || !headers.get("signature") || !headers.get("timestamp")) return null;
  const actual = createHash("sha256").update(new Uint8Array(body ?? new ArrayBuffer(0))).digest("hex");
  return actual === bodyHash ? audience : null;
}
