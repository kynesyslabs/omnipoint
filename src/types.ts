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
  chainKey?: string;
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

export interface NetworkInfo {
  chainId: number | null;
  signatureDomain: boolean;
  nonceEnforcement: boolean;
}

export interface HandshakeResult {
  // Configured L2PS subnets: whether this node is a member. A subnet the
  // node gave no answer for is absent.
  subnets?: Record<string, boolean>;
  networkInfo?: NetworkInfo;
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
  rechecking?: boolean;
  proxyBlocked?: boolean;
  stale: boolean;
  lastPing: PingResult | null;
  lastHandshake: HandshakeResult | null;
  emaLatencyMs: number;
}

export type ForwardStrategy = "best" | "round_robin" | "failover";

export interface Limits {
  maxBodyBytes: number;
  maxReadBodyBytes: number;
  clientReadReplyBps: number;
  globalReadReplyBps: number;
  maxReplyBytes: number;
  maxExecuteReplyBytes: number;
  clientReplyBytes: number;
  globalReplyBytes: number;
  maxClients: number;
  clientConcurrency: number;
  globalConcurrency: number;
  clientReadRps: number;
  clientReadBps: number;
  globalReadRps: number;
  globalReadBps: number;
  clientExecuteRps: number;
  clientExecuteBps: number;
  globalExecuteRps: number;
  globalExecuteBps: number;
  affinityTtlSec: number;
  maxAffinities: number;
}

export interface Config {
  chainId?: number;
  limits: Limits;
  trustForwardedFor: string[];
  // This instance's public addresses, refused as web2 targets in addition
  // to its interface addresses (and instead of them when enumeration fails).
  ownAddresses: string[];
  expectedNodeKeys: Record<string, string>;
  executePool: string[];
  readPool: string[];
  // L2PS subnets whose calls go only to member nodes, learned by handshake.
  l2psSubnets: string[];
  // Endpoint names with a relay users can reach. Empty means every endpoint.
  tlsnPool: string[];
  source: {
    url: string;
    refreshIntervalSec: number;
    chain?: boolean;
    targetValidators?: number;
  };
  probe: {
    pingIntervalSec: number;
    handshakeIntervalSec: number;
    pingTimeoutMs: number;
    handshakeTimeoutMs: number;
    windowSize: number;
    maxBlockLag: number;
    maxLatencyMs?: number;
    minPingRatio?: number;
  };
  forward: {
    strategy: ForwardStrategy;
    maxRetries: number;
    allowStale: boolean;
    sharedAddress?: boolean;
    sharedAddressUrls?: string[];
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
