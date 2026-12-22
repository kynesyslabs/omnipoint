export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "OmniPoint API",
    description:
      "OmniPoint is a transparent RPC load balancer and health monitor for Demos Network nodes. " +
      "Use the Meta RPC URL (`/rpc`) to forward JSON-RPC requests to the healthiest upstream endpoint automatically.",
    version: "1.0.0",
    contact: {
      name: "OmniPoint",
    },
  },
  servers: [
    {
      url: "http://localhost:8080",
      description: "Local development server",
    },
  ],
  paths: {
    "/health": {
      get: {
        summary: "Service health",
        description: "Returns service health, uptime, endpoint counts, and source status.",
        operationId: "getHealth",
        tags: ["Health"],
        responses: {
          "200": {
            description: "Service is running",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status", "version", "uptime", "endpoints"],
                  properties: {
                    degraded: { type: "boolean", description: "Bootstrap fallback or insufficient eligible validator capacity" },
                    status: { type: "string", enum: ["ok", "degraded"], example: "ok" },
                    version: { type: "string", example: "1.0.0" },
                    uptime: { type: "integer", description: "Uptime in seconds" },
                    endpoints: {
                      type: "object",
                      required: ["total", "healthy", "stale"],
                      properties: {
                        total: { type: "integer" },
                        healthy: { type: "integer" },
                        stale: { type: "integer" },
                        disputed: { type: "integer" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/status": {
      get: {
        summary: "RPC status summary",
        description: "Returns all endpoints with their latest probe results, scores, and health flags.",
        operationId: "getStatus",
        tags: ["Status"],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "RPC status summary",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["summary", "rpcs"],
                  properties: {
                    summary: { type: "object", properties: { degraded: { type: "boolean" } } },
                    rpcs: { type: "array", items: { type: "object" } },
                  },
                },
              },
            },
          },
        },
      },
    },
    "/status/{name}": {
      get: {
        summary: "Single endpoint status",
        description: "Returns detailed status for a single endpoint by its human-readable name.",
        operationId: "getEndpointStatus",
        tags: ["Status"],
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: "name",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Endpoint name",
          },
        ],
        responses: {
          "200": {
            description: "Endpoint detail",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/EndpointState" },
              },
            },
          },
          "404": {
            description: "Endpoint not found",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
        },
      },
    },
    "/metrics": {
      get: {
        summary: "Prometheus metrics",
        description: "Returns Prometheus-format metrics for scraping.",
        operationId: "getMetrics",
        tags: ["Metrics"],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Prometheus text format",
            content: {
              "text/plain": {
                schema: { type: "string" },
              },
            },
          },
        },
      },
    },
    "/refresh": {
      post: {
        summary: "Force source refresh",
        description:
          "Force re-fetch of the RPC list and immediate probe cycle. " +
          "Requires `Authorization: Bearer <token>` if `auth.refreshToken` is configured. " +
          "Returns 403 if refresh is not configured.",
        operationId: "postRefresh",
        tags: ["Control"],
        security: [{ bearerAuth: [] }],
        responses: {
          "200": {
            description: "Refresh successful",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    ok: { type: "boolean" },
                    count: { type: "integer" },
                  },
                },
              },
            },
          },
          "401": {
            description: "Unauthorized",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
          "403": {
            description: "Refresh endpoint not configured",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
          "502": {
            description: "Source fetch failed",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
        },
      },
    },
    "/rpc": {
      get: {
        summary: "Local SDK connection check",
        responses: { "200": { description: "OmniPoint is listening" } },
      },
      post: {
        summary: "Forward POST to upstream RPC",
        description:
          "Forwards listed user reads (nodeCall, gcr_routine, bridge, web2ProxyRequest) and execute confirmTx or broadcastTx. Also available at / and /rpc/.",
        operationId: "forwardRpcPost",
        tags: ["Meta RPC"],
        requestBody: {
          description: "JSON-RPC request body",
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                example: {
                  method: "nodeCall",
                  params: [
                    {
                      type: "nodeCall",
                      message: "getLastBlockNumber",
                      sender: null,
                      receiver: null,
                      timestamp: null,
                      data: {},
                      extra: "",
                    },
                  ],
                },
              },
            },
          },
        },
        responses: {
          "200": {
            description: "Upstream JSON-RPC response",
          },
          "502": {
            description: "Bad Gateway",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
          "503": {
            description: "No healthy upstream endpoints available",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Error" },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Error: {
        type: "object",
        required: ["error"],
        properties: {
          error: { type: "string" },
          detail: { type: "string" },
          upstream: { type: "string" },
          reqId: { type: "string" },
        },
      },
      RPCEndpoint: {
        type: "object",
        required: ["url", "name", "weight", "tags"],
        properties: {
          url: { type: "string", format: "uri" },
          name: { type: "string" },
          weight: { type: "integer", minimum: 1 },
          tags: { type: "array", items: { type: "string" } },
        },
      },
      PingResult: {
        type: "object",
        required: ["kind", "timestamp", "reachable", "latencyMs", "blockNumber", "failure"],
        properties: {
          kind: { type: "string", enum: ["ping"] },
          timestamp: { type: "integer" },
          reachable: { type: "boolean" },
          latencyMs: { type: "integer" },
          blockNumber: { type: ["integer", "null"] },
          failure: {
            type: "string",
            enum: ["timeout", "network_error", "http_error", "protocol_error", "ok"],
          },
          error: { type: "string" },
        },
      },
      HandshakeResult: {
        type: "object",
        required: ["kind", "timestamp", "success", "peerIdentity", "blockNumber", "latencyMs", "failure"],
        properties: {
          kind: { type: "string", enum: ["handshake"] },
          timestamp: { type: "integer" },
          success: { type: "boolean" },
          peerIdentity: { type: ["string", "null"] },
          blockNumber: { type: ["integer", "null"] },
          latencyMs: { type: "integer" },
          failure: {
            type: "string",
            enum: ["timeout", "network_error", "http_error", "protocol_error", "ok"],
          },
          error: { type: "string" },
        },
      },
      ProbeWindow: {
        type: "object",
        required: ["pings", "handshakes"],
        properties: {
          pings: { type: "array", items: { $ref: "#/components/schemas/PingResult" } },
          handshakes: { type: "array", items: { $ref: "#/components/schemas/HandshakeResult" } },
        },
      },
      EndpointState: {
        type: "object",
        required: ["endpoint", "window", "score", "healthy", "stale", "emaLatencyMs"],
        properties: {
          endpoint: { $ref: "#/components/schemas/RPCEndpoint" },
          window: { $ref: "#/components/schemas/ProbeWindow" },
          score: { type: "number" },
          healthy: { type: "boolean" },
          stale: { type: "boolean" },
          lastPing: { $ref: "#/components/schemas/PingResult" },
          lastHandshake: { $ref: "#/components/schemas/HandshakeResult" },
          emaLatencyMs: { type: "number" },
        },
      },
    },
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "Bearer token for management routes",
      },
    },
  },
};

function docsHtml(specUrl: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>OmniPoint API Documentation</title>
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <style>body{margin:0}</style>
</head>
<body>
  <script id="api-reference" data-url="${specUrl}"></script>
  <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.28.3/dist/browser/standalone.min.js"></script>
</body>
</html>`;
}

export function getDocsHtml(): string {
  return docsHtml("/openapi.json");
}
