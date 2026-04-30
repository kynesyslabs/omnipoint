export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "OmniPoint API",
    description:
      "OmniPoint is a transparent RPC load balancer and health monitor for Demos Network nodes. " +
      "Use the Meta RPC URL (`/rpc/*`) to forward JSON-RPC requests to the healthiest upstream endpoint automatically.",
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
                  required: ["status", "version", "uptime", "endpoints", "source"],
                  properties: {
                    status: { type: "string", example: "ok" },
                    version: { type: "string", example: "1.0.0" },
                    uptime: { type: "integer", description: "Uptime in seconds" },
                    endpoints: {
                      type: "object",
                      required: ["total", "healthy", "stale"],
                      properties: {
                        total: { type: "integer" },
                        healthy: { type: "integer" },
                        stale: { type: "integer" },
                      },
                    },
                    source: {
                      type: "object",
                      required: ["url", "lastFetch", "error"],
                      properties: {
                        url: { type: "string" },
                        lastFetch: { type: "integer", description: "Unix timestamp" },
                        error: { type: ["string", "null"] },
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
        summary: "Full status snapshot",
        description: "Returns all endpoints with their latest probe results, scores, health flags, and rolling windows.",
        operationId: "getStatus",
        tags: ["Status"],
        responses: {
          "200": {
            description: "Full status snapshot",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["endpoints", "sourceError", "fetchedAt"],
                  properties: {
                    endpoints: {
                      type: "array",
                      items: { $ref: "#/components/schemas/EndpointState" },
                    },
                    sourceError: { type: ["string", "null"] },
                    fetchedAt: { type: "integer" },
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
          "Returns 404 if refresh is not configured.",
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
          "404": {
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
    "/rpc/{path}": {
      "x-summary": "Meta RPC forwarder",
      get: {
        summary: "Forward GET to upstream RPC",
        description:
          "Transparently forwards the request to the best available upstream Demos RPC endpoint. " +
          "The `/rpc` prefix is stripped before forwarding. Supports all HTTP methods.",
        operationId: "forwardRpcGet",
        tags: ["Meta RPC"],
        parameters: [
          {
            name: "path",
            in: "path",
            required: true,
            schema: { type: "string" },
            description: "Path to forward (e.g. `/` or `/some/path`)",
          },
        ],
        responses: {
          "200": {
            description: "Upstream response (varies by RPC method)",
          },
          "502": {
            description: "Bad Gateway — upstream failed and retries exhausted",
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
      post: {
        summary: "Forward POST to upstream RPC",
        description:
          "Transparently forwards JSON-RPC POST requests to the best available upstream Demos RPC endpoint.",
        operationId: "forwardRpcPost",
        tags: ["Meta RPC"],
        parameters: [
          {
            name: "path",
            in: "path",
            required: true,
            schema: { type: "string" },
          },
        ],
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
        description: "Bearer token for POST /refresh",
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
