export type FailureCategory =
  | "timeout"
  | "network_error"
  | "http_error"
  | "protocol_error"
  | "ok";

export interface RPCEndpoint {
  url: string;
  name: string;
  weight: number;
  tags: string[];
}

export interface PingResult {
  kind: "ping";
  timestamp: number;
  reachable: boolean;
  latencyMs: number;
  blockNumber: number | null;
  failure: FailureCategory;
  error?: string;
}

export interface HandshakeResult {
  kind: "handshake";
  timestamp: number;
  success: boolean;
  peerIdentity: string | null;
  blockNumber: number | null;
  latencyMs: number;
  failure: FailureCategory;
  error?: string;
}

export interface ProbeWindow {
  pings: PingResult[];
  handshakes: HandshakeResult[];
}

export interface EndpointState {
  endpoint: RPCEndpoint;
  window: ProbeWindow;
  score: number;
  healthy: boolean;
  stale: boolean;
  lastPing: PingResult | null;
  lastHandshake: HandshakeResult | null;
  emaLatencyMs: number;
}

export type ForwardStrategy = "best" | "round_robin" | "failover";

export interface Config {
  source: {
    url: string;
    refreshIntervalSec: number;
  };
  probe: {
    pingIntervalSec: number;
    handshakeIntervalSec: number;
    pingTimeoutMs: number;
    handshakeTimeoutMs: number;
    windowSize: number;
    maxBlockLag: number;
  };
  forward: {
    strategy: ForwardStrategy;
    maxRetries: number;
    allowStale: boolean;
  };
  server: {
    port: number;
    host: string;
  };
  auth: {
    refreshToken: string | null;
  };
  persist: {
    snapshotPath: string | null;
  };
  logLevel: string;
}

export interface MetricsSnapshot {
  endpoints: EndpointState[];
  sourceError: string | null;
  fetchedAt: number;
}
