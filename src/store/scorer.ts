import type { Config } from "../types.js";
import { EndpointStore } from "./endpointStore.js";

export class Scorer {
  private wHandshake: number;
  private wPing: number;
  private wLatency: number;
  private latencyNormalizer: number;
  private maxBlockLag: number;

  constructor(private config: Config) {
    this.wHandshake = 0.5;
    this.wPing = 0.4;
    this.wLatency = 0.1;
    this.latencyNormalizer = 1000;
    this.maxBlockLag = config.probe.maxBlockLag;
  }

  recalculate(store: EndpointStore): void {
    const all = store.getAll();

    // Find max block across all endpoints from their most recent ping or handshake
    const { minPingRatio = 0.9, pingIntervalSec, pingTimeoutMs } = this.config.probe;
    const cutoff = Date.now() - 3 * pingIntervalSec * 1000 - pingTimeoutMs;
    let maxBlock = 0;
    for (const state of all) {
      if (!state.lastHandshake?.success || !state.lastPing?.reachable || state.lastPing.timestamp < cutoff ||
          state.rechecking || store.affinity.disputedUrl(state.endpoint.url)) continue;
      const pingBlock = state.lastPing?.blockNumber ?? 0;
      const hsBlock = state.lastHandshake?.blockNumber ?? 0;
      const block = Math.max(pingBlock, hsBlock);
      if (block > maxBlock) {
        maxBlock = block;
      }
    }

    for (const state of all) {
      const handshakeOk = state.lastHandshake?.success === true;

      const pings = state.window.pings;
      const pingSuccessRatio =
        pings.length > 0
          ? pings.filter((p) => p.reachable).length / pings.length
          : 0;

      const emaLatency = state.emaLatencyMs;

      const score =
        (handshakeOk ? 1 : 0) * this.wHandshake +
        pingSuccessRatio * this.wPing -
        (emaLatency / this.latencyNormalizer) * this.wLatency;

      // Staleness: use the most recent blockNumber available
      const pingBlock = state.lastPing?.blockNumber ?? null;
      const hsBlock = state.lastHandshake?.blockNumber ?? null;
      let endpointBlock: number | null = null;
      if (pingBlock !== null && hsBlock !== null) {
        endpointBlock = Math.max(pingBlock, hsBlock);
      } else if (pingBlock !== null) {
        endpointBlock = pingBlock;
      } else if (hsBlock !== null) {
        endpointBlock = hsBlock;
      }

      let stale = false;
      if (endpointBlock === null) {
        stale = true;
      } else if (maxBlock > 0 && maxBlock - endpointBlock > this.maxBlockLag) {
        stale = true;
      }

      const healthy = handshakeOk && !!state.lastPing?.reachable && state.lastPing.timestamp >= cutoff &&
        pingSuccessRatio >= minPingRatio &&
        !store.affinity.disputedUrl(state.endpoint.url);

      store.setHealth(state.endpoint.url, score, healthy, stale);
    }
  }
}
