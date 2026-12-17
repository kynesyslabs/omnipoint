import type { EndpointState, RPCEndpoint, ForwardStrategy } from "../types.js";

export type StrategyFn = (
  endpoints: EndpointState[],
  allowStale: boolean,
  attempt: number,
  client?: string
) => RPCEndpoint | null;



export function getHealthyPool(endpoints: EndpointState[], allowStale: boolean): EndpointState[] {
  const nonStale = endpoints.filter((e) => e.healthy && !e.stale);
  if (nonStale.length > 0) return nonStale;
  if (allowStale) {
    return endpoints.filter((e) => e.healthy && e.stale);
  }
  return [];
}

// Apply the latency preference after pool, pin and freshness filtering.
// Preserve all healthy destinations for a pinned broadcast, and fall back
// to the fastest target-size group when the absolute ceiling is too low.
export function preferredPool(endpoints: EndpointState[], allowStale: boolean, ceiling: number, target: number) {
  const pool = getHealthyPool(endpoints, allowStale);
  if (pool.length <= target) return pool;
  const fast = pool.filter(e => e.emaLatencyMs <= ceiling);
  if (fast.length >= target) return fast;
  const times = pool.map(e => e.emaLatencyMs).sort((a, b) => a - b);
  const relative = Math.max(times[target - 1]!, times[0]! * 1.5);
  return pool.filter(e => e.emaLatencyMs <= relative);
}

export function bestStrategy(endpoints: EndpointState[], allowStale: boolean): RPCEndpoint | null {
  const pool = getHealthyPool(endpoints, allowStale);
  if (pool.length === 0) return null;

  let best = pool[0]!;
  for (let i = 1; i < pool.length; i++) {
    const ep = pool[i]!;
    if (ep.score > best.score) {
      best = ep;
    }
  }
  return best.endpoint;
}

// Smooth weighted round robin. Each class gets a separate cursor for
// each resolved address. Stagger the first turn for short-lived clients.
export function roundRobinStrategy(maxClients: number): StrategyFn {
  const cursors = new Map<string, { credits: Float64Array; offset: number }>();
  let next = 0;
  return (endpoints, allowStale, _attempt, client = "") => {
    const pool = getHealthyPool(endpoints, allowStale);
    if (!pool.length) return null;
    let cursor = cursors.get(client);
    const first = !cursor;
    if (cursor) cursors.delete(client);
    else if (cursors.size >= maxClients) cursors.delete(cursors.keys().next().value!);
    if (!cursor || cursor.credits.length !== pool.length) {
      cursor = { credits: new Float64Array(pool.length), offset: next++ % pool.length };
    }
    cursors.set(client, cursor);
    const { credits, offset } = cursor;
    let total = 0, pick = offset;
    for (let j = 0; j < pool.length; j++) {
      const i = (j + offset) % pool.length;
      const state = pool[i]!;
      const weight = state.endpoint.weight * Math.max(0.1, state.score);
      total += weight;
      credits[i] = credits[i]! + weight;
      if (!first && credits[i]! > credits[pick]!) pick = i;
    }
    credits[pick] = credits[pick]! - total;
    return pool[pick]!.endpoint;
  };
}

export function failoverStrategy(
  endpoints: EndpointState[],
  attempt: number,
  allowStale: boolean
): RPCEndpoint | null {
  const pool = getHealthyPool(endpoints, allowStale);
  if (pool.length === 0) return null;

  const sorted = pool.slice().sort((a, b) => b.score - a.score);
  return sorted[attempt]?.endpoint ?? null;
}

export function getStrategy(name: ForwardStrategy, maxClients = 10000): StrategyFn {
  switch (name) {
    case "best":
      return (eps, allowStale) => bestStrategy(eps, allowStale);
    case "round_robin":
      return roundRobinStrategy(maxClients);
    case "failover":
      return (eps, allowStale, attempt) => failoverStrategy(eps, attempt, allowStale);
    default:
      return (eps, allowStale) => bestStrategy(eps, allowStale);
  }
}
