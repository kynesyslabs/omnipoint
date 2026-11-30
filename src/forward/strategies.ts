import type { EndpointState, RPCEndpoint, ForwardStrategy } from "../types.js";

export type StrategyFn = (
  endpoints: EndpointState[],
  allowStale: boolean,
  attempt: number
) => RPCEndpoint | null;

let rrIndex = 0;

function getHealthyPool(endpoints: EndpointState[], allowStale: boolean): EndpointState[] {
  const nonStale = endpoints.filter((e) => e.healthy && !e.stale);
  if (nonStale.length > 0) return nonStale;
  if (allowStale) {
    return endpoints.filter((e) => e.healthy && e.stale);
  }
  return [];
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

export function roundRobinStrategy(
  endpoints: EndpointState[],
  allowStale: boolean
): RPCEndpoint | null {
  const pool = getHealthyPool(endpoints, allowStale);
  if (pool.length === 0) return null;

  const totalWeight = pool.reduce((sum, e) => sum + e.endpoint.weight, 0);
  if (totalWeight <= 0) return null;

  let pick = rrIndex % totalWeight;
  rrIndex++;

  for (const state of pool) {
    pick -= state.endpoint.weight;
    if (pick < 0) {
      return state.endpoint;
    }
  }

  // Fallback (should not reach here)
  return pool[pool.length - 1]!.endpoint;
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

export function getStrategy(name: ForwardStrategy): StrategyFn {
  switch (name) {
    case "best":
      return (eps, allowStale) => bestStrategy(eps, allowStale);
    case "round_robin":
      return (eps, allowStale) => roundRobinStrategy(eps, allowStale);
    case "failover":
      return (eps, allowStale, attempt) => failoverStrategy(eps, attempt, allowStale);
    default:
      return (eps, allowStale) => bestStrategy(eps, allowStale);
  }
}
