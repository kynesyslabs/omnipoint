import type { EndpointStore } from "../store/endpointStore.js";

export interface ForwardMetrics {
  rate_limited: number;
  request_too_large: number;
  reply_too_large: number;
  affinity_misses: number;
  total: Map<string, number>;
  latency: Map<string, number[]>;
  errors: Map<string, number>;
}

const START_TIME = Date.now();

export function formatMetrics(store: EndpointStore, forwardMetrics?: ForwardMetrics): string {
  const lines: string[] = [];
  const endpoints = store.getAll();

  // Uptime
  lines.push("# HELP omnipoint_uptime_seconds Service uptime in seconds");
  lines.push("# TYPE omnipoint_uptime_seconds counter");
  lines.push(`omnipoint_uptime_seconds ${Math.floor((Date.now() - START_TIME) / 1000)}`);

  // Source info
  lines.push("# HELP omnipoint_source_last_fetch_timestamp Unix timestamp of last successful source fetch");
  lines.push("# TYPE omnipoint_source_last_fetch_timestamp gauge");
  lines.push(`omnipoint_source_last_fetch_timestamp ${store.getFetchedAt()}`);

  lines.push("# HELP omnipoint_source_error Whether the last source fetch failed (1=error, 0=ok)");
  lines.push("# TYPE omnipoint_source_error gauge");
  lines.push(`omnipoint_source_error ${store.getSourceError() ? 1 : 0}`);

  // Endpoint counts
  const healthyCount = endpoints.filter((e) => e.healthy).length;
  const staleCount = endpoints.filter((e) => e.stale).length;
  lines.push("# HELP omnipoint_endpoints_total Total number of configured endpoints");
  lines.push("# TYPE omnipoint_endpoints_total gauge");
  lines.push(`omnipoint_endpoints_total ${endpoints.length}`);

  lines.push("# HELP omnipoint_endpoints_healthy Number of healthy endpoints");
  lines.push("# TYPE omnipoint_endpoints_healthy gauge");
  lines.push(`omnipoint_endpoints_healthy ${healthyCount}`);

  lines.push("# HELP omnipoint_endpoints_stale Number of stale endpoints");
  lines.push("# TYPE omnipoint_endpoints_stale gauge");
  lines.push(`omnipoint_endpoints_stale ${staleCount}`);

  // Probe latency histogram (last N per endpoint)
  lines.push("# HELP omnipoint_probe_latency_ms Probe latency in milliseconds");
  lines.push("# TYPE omnipoint_probe_latency_ms histogram");
  for (const state of endpoints) {
    for (const p of state.window.pings) {
      lines.push(`omnipoint_probe_latency_ms{endpoint="${state.endpoint.name}",kind="ping"} ${p.latencyMs}`);
    }
    for (const h of state.window.handshakes) {
      lines.push(`omnipoint_probe_latency_ms{endpoint="${state.endpoint.name}",kind="handshake"} ${h.latencyMs}`);
    }
  }

  // Probe success counters
  lines.push("# HELP omnipoint_probe_success_total Total successful probes");
  lines.push("# TYPE omnipoint_probe_success_total counter");
  for (const state of endpoints) {
    const pingOk = state.window.pings.filter((p) => p.reachable).length;
    const hsOk = state.window.handshakes.filter((h) => h.success).length;
    lines.push(`omnipoint_probe_success_total{endpoint="${state.endpoint.name}",kind="ping"} ${pingOk}`);
    lines.push(`omnipoint_probe_success_total{endpoint="${state.endpoint.name}",kind="handshake"} ${hsOk}`);
  }

  // Probe failure counters with reasons
  lines.push("# HELP omnipoint_probe_failure_total Total failed probes");
  lines.push("# TYPE omnipoint_probe_failure_total counter");
  for (const state of endpoints) {
    const pingFails = state.window.pings.filter((p) => !p.reachable);
    const hsFails = state.window.handshakes.filter((h) => !h.success);
    const reasons = new Map<string, number>();
    for (const p of pingFails) {
      reasons.set(p.failure, (reasons.get(p.failure) ?? 0) + 1);
    }
    for (const h of hsFails) {
      reasons.set(h.failure, (reasons.get(h.failure) ?? 0) + 1);
    }
    for (const [reason, count] of reasons) {
      lines.push(`omnipoint_probe_failure_total{endpoint="${state.endpoint.name}",kind="probe",reason="${reason}"} ${count}`);
    }
  }

  // Endpoint health gauge
  lines.push("# HELP omnipoint_endpoint_healthy Whether endpoint is healthy (1=healthy, 0=unhealthy)");
  lines.push("# TYPE omnipoint_endpoint_healthy gauge");
  for (const state of endpoints) {
    lines.push(`omnipoint_endpoint_healthy{endpoint="${state.endpoint.name}"} ${state.healthy ? 1 : 0}`);
  }

  // Block height drift
  lines.push("# HELP omnipoint_endpoint_block_height Latest known block height per endpoint");
  lines.push("# TYPE omnipoint_endpoint_block_height gauge");
  for (const state of endpoints) {
    const block = state.lastPing?.blockNumber ?? state.lastHandshake?.blockNumber ?? 0;
    lines.push(`omnipoint_endpoint_block_height{endpoint="${state.endpoint.name}"} ${block}`);
  }

  lines.push("# HELP omnipoint_affinity_conflicts_total Conflicting upstream identity claims");
  lines.push("# TYPE omnipoint_affinity_conflicts_total counter");
  lines.push(`omnipoint_affinity_conflicts_total ${store.affinity.conflicts}`);

  // Forward metrics
  if (forwardMetrics) {
    const help = {
      rate_limited: "Requests refused by admission limits",
      request_too_large: "Request bodies exceeding the size limit",
      reply_too_large: "Upstream replies exceeding the size limit",
      affinity_misses: "Broadcasts missing an available confirmation target",
    };
    for (const key of Object.keys(help) as (keyof typeof help)[]) {
      lines.push(`# HELP omnipoint_${key}_total ${help[key]}`);
      lines.push(`# TYPE omnipoint_${key}_total counter`);
      lines.push(`omnipoint_${key}_total ${forwardMetrics[key]}`);
    }
    lines.push("# HELP omnipoint_forward_requests_total Total forwarded requests");
    lines.push("# TYPE omnipoint_forward_requests_total counter");
    for (const [endpoint, count] of forwardMetrics.total) {
      lines.push(`omnipoint_forward_requests_total{endpoint="${endpoint}",result="ok"} ${count}`);
    }

    lines.push("# HELP omnipoint_forward_errors_total Total forward errors");
    lines.push("# TYPE omnipoint_forward_errors_total counter");
    for (const [endpoint, count] of forwardMetrics.errors) {
      lines.push(`omnipoint_forward_errors_total{endpoint="${endpoint}"} ${count}`);
    }

    lines.push("# HELP omnipoint_forward_latency_ms Forward latency in milliseconds");
    lines.push("# TYPE omnipoint_forward_latency_ms histogram");
    for (const [endpoint, latencies] of forwardMetrics.latency) {
      for (const lat of latencies.slice(-50)) {
        lines.push(`omnipoint_forward_latency_ms{endpoint="${endpoint}"} ${lat}`);
      }
    }
  }

  return lines.join("\n") + "\n";
}
