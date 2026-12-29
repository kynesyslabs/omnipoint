import { ValidatorLimits } from "../forward/validator.js";
import { Affinity, nodeKey } from "../forward/rpc.js";
import type { Limits, RPCEndpoint, EndpointState, PingResult, HandshakeResult } from "../types.js";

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
  private retirementSec: number;
  onRetire?: (url: string) => void;
  onRoster?: () => void;
  onRemove?: (endpoint: RPCEndpoint) => void;
  private sourceError: string | null = null;
  private fetchedAt = 0;
  bootstrapFallback = false;

  readonly validatorLimits = new ValidatorLimits();
  readonly affinity: Affinity;

  constructor(windowSize: number, limits: Limits, expectedNodeKeys?: Record<string, string>) {
    this.affinity = new Affinity(limits, undefined, expectedNodeKeys);
    this.windowSize = windowSize;
    this.retirementSec = limits.affinityTtlSec;
  }

  updateEndpoints(endpoints: RPCEndpoint[], successful = true) {
    const next = new Map<string, EndpointState>();
    for (const ep of endpoints) {
      this.validatorLimits.restore(ep.url);
      const existing = this.states.get(ep.url);
      if (existing && existing.endpoint.chainKey === ep.chainKey) {
        // Preserve history, update metadata
        if (existing.endpoint.name !== ep.name) this.onRemove?.(existing.endpoint);
        existing.endpoint = ep;
        next.set(ep.url, existing);
      } else {
        this.affinity.forgetUrl(ep.url);
        next.set(ep.url, emptyState(ep, this.windowSize));
      }
    }
    for (const url of this.states.keys()) {
      if (!next.has(url)) {
        this.affinity.forgetUrl(url);
        this.onRetire?.(url);
        this.validatorLimits.remove(url, this.retirementSec);
        this.onRemove?.(this.states.get(url)!.endpoint);
      }
    }
    this.states = next;
    this.onRoster?.();
    if (successful) this.fetchedAt = Date.now();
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

  // Diagnostic evidence only. Neither failures nor samples from a client
  // change routing. Use the next ordinary, independently budgeted POST.
  private refusals = new WeakMap<EndpointState, { clients: Set<string>; until: number; ready: number }>();

  refused(state: EndpointState, address: string) {
    const now = performance.now();
    let sample = this.refusals.get(state);
    if (!sample || sample.until <= now) {
      sample = { clients: new Set(), until: now + 60000, ready: Infinity };
      this.refusals.set(state, sample);
    }
    if (sample.clients.size < 4) {
      sample.clients.add(address);
      if (sample.clients.size === 4) sample.ready = now;
    }
  }

  recordPing(url: string, result: PingResult, started?: number) {
    const state = this.states.get(url);
    if (!state) return;
    if (result.reachable && result.blockNumber !== null) this.validatorLimits.observe(url, result.blockNumber, started);
    state.lastPing = result;
    const sample = this.refusals.get(state);
    state.proxyBlocked = !!sample && started !== undefined && started >= sample.ready &&
      performance.now() < sample.until && (result.error === "HTTP 403" || result.error === "HTTP 429");
    if (result.reachable && sample && started !== undefined && started >= sample.ready)
      this.refusals.delete(state);
    if (!result.reachable) state.healthy = false;
    state.window.pings.push(result);
    if (state.window.pings.length > this.windowSize) {
      state.window.pings.shift();
    }
    this.updateEma(state, result.latencyMs, result.reachable);
  }

  recordHandshake(url: string, result: HandshakeResult) {
    const state = this.states.get(url);
    if (!state) return;
    const key = nodeKey(result.peerIdentity);
    if (result.success && (!key || (state.endpoint.chainKey && key !== state.endpoint.chainKey))) {
      result = { ...result, success: false, failure: "protocol_error", error: "Unexpected validator key" };
    }
    if (!result.success) state.healthy = false;
    else state.rechecking = false;
    if (result.success && result.peerIdentity) {
      this.affinity.remember(result.peerIdentity, url, true);
    }
    // A failed handshake or a subnet the node gave no answer for keeps the last answer.
    state.lastHandshake = { ...result, subnets: { ...state.lastHandshake?.subnets, ...result.subnets } };
    state.window.handshakes.push(result);
    if (state.window.handshakes.length > this.windowSize) {
      state.window.handshakes.shift();
    }

  }

  private updateEma(state: EndpointState, latencyMs: number, success: boolean) {
    const alpha = 2 / (this.windowSize + 1);
    if (!success) return;
    if (state.emaLatencyMs === 0) {
      state.emaLatencyMs = latencyMs;
    } else {
      state.emaLatencyMs = alpha * latencyMs + (1 - alpha) * state.emaLatencyMs;
    }
  }

  setHealth(url: string, score: number, healthy: boolean, stale: boolean) {
    const state = this.states.get(url);
    if (!state) return;
    state.score = score;
    state.healthy = healthy && !state.rechecking;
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
