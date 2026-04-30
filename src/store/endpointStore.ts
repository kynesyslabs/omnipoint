import type { RPCEndpoint, EndpointState, PingResult, HandshakeResult } from "../types.js";

function emptyState(endpoint: RPCEndpoint, windowSize: number): EndpointState {
  return {
    endpoint,
    window: { pings: [], handshakes: [] },
    score: 0,
    healthy: false,
    stale: false,
    lastPing: null,
    lastHandshake: null,
    emaLatencyMs: 0,
  };
}

export class EndpointStore {
  private states = new Map<string, EndpointState>();
  private windowSize: number;
  private sourceError: string | null = null;
  private fetchedAt = 0;

  constructor(windowSize: number) {
    this.windowSize = windowSize;
  }

  updateEndpoints(endpoints: RPCEndpoint[]) {
    const next = new Map<string, EndpointState>();
    for (const ep of endpoints) {
      const existing = this.states.get(ep.url);
      if (existing) {
        // Preserve history, update metadata
        existing.endpoint = ep;
        next.set(ep.url, existing);
      } else {
        next.set(ep.url, emptyState(ep, this.windowSize));
      }
    }
    this.states = next;
    this.fetchedAt = Date.now();
  }

  setSourceError(error: string | null) {
    this.sourceError = error;
  }

  getSourceError(): string | null {
    return this.sourceError;
  }

  getFetchedAt(): number {
    return this.fetchedAt;
  }

  getAll(): EndpointState[] {
    return Array.from(this.states.values());
  }

  getByName(name: string): EndpointState | undefined {
    return this.getAll().find((s) => s.endpoint.name === name);
  }

  getByUrl(url: string): EndpointState | undefined {
    return this.states.get(url);
  }

  recordPing(url: string, result: PingResult) {
    const state = this.states.get(url);
    if (!state) return;
    state.lastPing = result;
    state.window.pings.push(result);
    if (state.window.pings.length > this.windowSize) {
      state.window.pings.shift();
    }
    this.updateEma(state, result.latencyMs, result.reachable);
  }

  recordHandshake(url: string, result: HandshakeResult) {
    const state = this.states.get(url);
    if (!state) return;
    state.lastHandshake = result;
    state.window.handshakes.push(result);
    if (state.window.handshakes.length > this.windowSize) {
      state.window.handshakes.shift();
    }
    this.updateEma(state, result.latencyMs, result.success);
  }

  private updateEma(state: EndpointState, latencyMs: number, success: boolean) {
    const alpha = 2 / (this.windowSize + 1);
    if (state.emaLatencyMs === 0) {
      state.emaLatencyMs = success ? latencyMs : 10000;
    } else {
      const sample = success ? latencyMs : 10000;
      state.emaLatencyMs = alpha * sample + (1 - alpha) * state.emaLatencyMs;
    }
  }

  setHealth(url: string, score: number, healthy: boolean, stale: boolean) {
    const state = this.states.get(url);
    if (!state) return;
    state.score = score;
    state.healthy = healthy;
    state.stale = stale;
  }

  snapshot() {
    return {
      endpoints: this.getAll(),
      sourceError: this.sourceError,
      fetchedAt: this.fetchedAt,
    };
  }

  restore(snapshot: { endpoints: EndpointState[]; sourceError: string | null; fetchedAt: number }) {
    this.states = new Map(snapshot.endpoints.map((s) => [s.endpoint.url, s]));
    this.sourceError = snapshot.sourceError;
    this.fetchedAt = snapshot.fetchedAt;
  }
}
