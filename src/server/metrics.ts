import type { EndpointStore } from "../store/endpointStore.js";

export function formatMetrics(store: EndpointStore): string {
  const lines: string[] = [];
  const endpoints = store.getAll();

  lines.push("# HELP metarpc_probe_latency_ms Probe latency in milliseconds");
  lines.push("# TYPE metarpc_probe_latency_ms histogram");
  for (const state of endpoints) {
    for (const p of state.window.pings) {
      lines.push(`metarpc_probe_latency_ms{endpoint="${state.endpoint.name}",kind="ping"} ${p.latencyMs}`);
    }
    for (const h of state.window.handshakes) {
      lines.push(`metarpc_probe_latency_ms{endpoint="${state.endpoint.name}",kind="handshake"} ${h.latencyMs}`);
    }
  }

  lines.push("# HELP metarpc_probe_success_total Total successful probes");
  lines.push("# TYPE metarpc_probe_success_total counter");
  for (const state of endpoints) {
    const pingOk = state.window.pings.filter((p) => p.reachable).length;
    const hsOk = state.window.handshakes.filter((h) => h.success).length;
    lines.push(`metarpc_probe_success_total{endpoint="${state.endpoint.name}",kind="ping"} ${pingOk}`);
    lines.push(`metarpc_probe_success_total{endpoint="${state.endpoint.name}",kind="handshake"} ${hsOk}`);
  }

  lines.push("# HELP metarpc_probe_failure_total Total failed probes");
  lines.push("# TYPE metarpc_probe_failure_total counter");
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
      lines.push(`metarpc_probe_failure_total{endpoint="${state.endpoint.name}",kind="probe",reason="${reason}"} ${count}`);
    }
  }

  lines.push("# HELP metarpc_endpoint_healthy Whether endpoint is healthy (1=healthy, 0=unhealthy)");
  lines.push("# TYPE metarpc_endpoint_healthy gauge");
  for (const state of endpoints) {
    lines.push(`metarpc_endpoint_healthy{endpoint="${state.endpoint.name}"} ${state.healthy ? 1 : 0}`);
  }

  lines.push("# HELP metarpc_forward_requests_total Total forwarded requests");
  lines.push("# TYPE metarpc_forward_requests_total counter");
  // Forward metrics are tracked externally; placeholder if not available
  lines.push(`metarpc_forward_requests_total{endpoint="all",result="ok"} 0`);

  lines.push("# HELP metarpc_forward_latency_ms Forward latency in milliseconds");
  lines.push("# TYPE metarpc_forward_latency_ms histogram");
  lines.push(`metarpc_forward_latency_ms{endpoint="all"} 0`);

  return lines.join("\n") + "\n";
}
