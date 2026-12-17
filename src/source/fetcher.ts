import type { RPCEndpoint } from "../types.js";

function normalizeEndpoint(entry: unknown): RPCEndpoint {
  if (typeof entry === "string") {
    return { url: entry, name: new URL(entry).hostname, weight: 1, tags: [] };
  }
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    const url = String(obj.url ?? "");
    if (!url) throw new Error("Missing url in endpoint object");
    return {
      url,
      name: typeof obj.name === "string" ? obj.name : new URL(url).hostname,
      weight: typeof obj.weight === "number" ? obj.weight : 1,
      tags: Array.isArray(obj.tags) ? obj.tags.map(String) : [],
    };
  }
  throw new Error("Invalid endpoint entry");
}

export function parseRPList(raw: unknown): RPCEndpoint[] {
  if (!Array.isArray(raw)) throw new Error("RPC list must be a JSON array");
  if (raw.length === 0) return [];
  return raw.map(normalizeEndpoint).map(ep => {
    const url = new URL(ep.url);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
        !Number.isFinite(ep.weight) || ep.weight <= 0 || ep.weight > 1000) throw new Error("Invalid endpoint");
    return { ...ep, url: url.href.replace(/\/$/, "") };
  });
}

export type Source = { bootstrap: RPCEndpoint[]; extra: RPCEndpoint[]; exclude: Set<string> };
export const cap = 256;

export function parseSource(value: any): Source {
  const bootstrap = parseRPList(Array.isArray(value) ? value : value?.bootstrap);
  const extra = parseRPList(value?.extra ?? []);
  const exclude = new Set(parseRPList(value?.exclude ?? []).map(ep => ep.url));
  if (bootstrap.length + extra.length > cap) throw new Error("Too many configured endpoints");
  return { bootstrap: bootstrap.filter(ep => !exclude.has(ep.url)), extra, exclude };
}

async function fetchGist(url: string): Promise<Source> {
  // Try raw gist URL first
  const rawMatch = url.match(
    /^https:\/\/gist\.githubusercontent\.com\/[^/]+\/([a-f0-9]+)\/raw\//i
  );
  if (rawMatch) {
    const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Gist raw fetch failed: ${res.status}`);
    return parseSource(await res.json());
  }

  // Gist API URL
  const apiMatch = url.match(
    /^https:\/\/api\.github\.com\/gists\/([a-f0-9]+)$/i
  );
  if (apiMatch) {
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`Gist API fetch failed: ${res.status}`);
    const data = (await res.json()) as { files: Record<string, { raw_url: string }> };
    const files = Object.values(data.files);
    if (files.length === 0) throw new Error("Gist has no files");
    const firstFile = files[0]!;
    const raw = new URL(firstFile.raw_url);
    const [, owner, id, type] = raw.pathname.split("/");
    if (raw.origin !== "https://gist.githubusercontent.com" || raw.username || raw.password ||
        !owner || id?.toLowerCase() !== apiMatch[1]!.toLowerCase() || type !== "raw") {
      throw new Error("Invalid Gist file URL");
    }
    const rawRes = await fetch(raw, { redirect: "error", signal: AbortSignal.timeout(10000) });
    if (!rawRes.ok) throw new Error(`Gist file fetch failed: ${rawRes.status}`);
    return parseSource(await rawRes.json());
  }

  throw new Error("Unrecognized Gist URL format");
}

export async function fetchConfigSource(url: string): Promise<Source> {
  if (url.startsWith("file://") || url.startsWith("/") || url.startsWith("./") || url.startsWith("../")) {
    const path = url.replace(/^file:\/\//, "");
    const { readFileSync } = await import("fs");
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    return parseSource(raw);
  }

  if (url.includes("gist.github") || url.includes("api.github.com/gists")) {
    return fetchGist(url);
  }

  // Plain HTTPS JSON
  const res = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Source fetch failed: ${res.status}`);
  return parseSource(await res.json());
}

export async function fetchSource(url: string): Promise<RPCEndpoint[]> {
  const source = await fetchConfigSource(url);
  return [...source.bootstrap, ...source.extra].filter(ep => !source.exclude.has(ep.url));
}
