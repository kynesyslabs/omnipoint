# OmniPoint

OmniPoint is a wallet RPC gateway and health monitor for Demos validators.

## What is the Meta RPC URL?

Instead of hardcoding a single Demos RPC endpoint in your client, you point it at OmniPoint's **meta RPC URL**:

```
http://localhost:8080/rpc
```

OmniPoint scores validators on latency, liveness and block height. It sends supported wallet reads and confirmations to eligible validators with quota available. Each broadcast goes to the validator named by its proof. Only reads can retry after an upstream failure.

## Features

- **Health-aware routing** — scores endpoints by handshake success, ping ratio, and EMA latency
- **Block-height drift detection** — flags stale nodes that lag behind the chain tip
- **Three routing strategies** — `best` (highest score), `round_robin` (weighted), `failover` (retry reads on error)
- **Bounded forwarding** — preserves the wallet payload, sets the resolved client IP and buffers size-limited replies
- **Chain discovery** — follow confirmed block peer lists with operator bootstrap, additions and exclusions
- **Prometheus metrics** — `/metrics` exposes probe latencies, success/failure counters, health gauges, forward metrics, and more
- **CLI tools** — `serve`, `probe`, `list`, `watch`, `best`
- **Diagnostics** — optional write-only JSON snapshots of endpoint state
- **Graceful shutdown** — drains in-flight forwarded requests before exit

## Quick Start

```bash
# Install dependencies
bun install

# Start with the local demo endpoint list
bun run src/index.ts serve

# In another terminal, use the meta RPC URL exactly like a regular Demos node
curl -X POST http://localhost:8080/rpc \
  -H "Content-Type: application/json" \
  -d '{"method":"nodeCall","params":[{"type":"nodeCall","message":"getLastBlockNumber","sender":null,"receiver":null,"timestamp":null,"data":{},"extra":""}]}'

# Public health check
curl http://localhost:8080/health

# On an instance started with OMNIPOINT_REFRESH_TOKEN set
curl -H "Authorization: Bearer $OMNIPOINT_REFRESH_TOKEN" http://localhost:8080/status
curl -H "Authorization: Bearer $OMNIPOINT_REFRESH_TOKEN" http://localhost:8080/metrics

# One-shot probe table
bun run src/index.ts probe

# Print the currently-best endpoint URL
bun run src/index.ts best
```

## Configuration

Resolution order: **defaults → config file → env vars → CLI flags**

Config file: `omnipoint.config.json` (or `.toml`) in CWD, or pass `--config path.json`.

| Config Key | Env Var | Default | Description |
|---|---|---|---|
| `chainId` | — | learned | Optional nonnegative integer overriding the validator chain ID for local signature verification. Fork activation still comes from validators. |
| `source.url` | `OMNIPOINT_SOURCE_URL` | — (required) | Where to fetch the RPC list from |
| `source.targetValidators` | — | `20` | Healthy validators needed in each pool for the capacity target (1–256) |
| `source.refreshIntervalSec` | `OMNIPOINT_SOURCE_REFRESH_SEC` | `600` | How often to re-fetch the list |
| `probe.pingIntervalSec` | `OMNIPOINT_PING_SEC` | `2` | Ping cadence for health and validator block windows |
| `probe.handshakeIntervalSec` | `OMNIPOINT_HANDSHAKE_SEC` | `300` | Full handshake cadence |
| `probe.pingTimeoutMs` | `OMNIPOINT_PING_TIMEOUT_MS` | `5000` | Per-endpoint ping timeout |
| `probe.handshakeTimeoutMs` | `OMNIPOINT_HANDSHAKE_TIMEOUT_MS` | `10000` | Per-endpoint handshake timeout |
| `probe.windowSize` | `OMNIPOINT_WINDOW` | `20` | Rolling history per endpoint |
| `probe.maxBlockLag` | `OMNIPOINT_MAX_BLOCK_LAG` | `5` | Max block lag before marking stale |
| `source.chain` | — | `true` | Discover validators from confirmed blocks in serve mode |
| `probe.minPingRatio` | — | `0.9` | Minimum recent ping success fraction |
| `probe.maxLatencyMs` | — | `500` | Preferred ping latency EMA in ms |
| `forward.sharedAddress` | — | `false` | Use one aggregate POST budget per validator including probes for an untrusted proxy |
| `forward.sharedAddressUrls` | — | `[]` | Apply shared accounting to listed validator URLs in a mixed pool |
| `forward.strategy` | `OMNIPOINT_STRATEGY` | `round_robin` | `best` \| `round_robin` \| `failover` |
| `forward.maxRetries` | `OMNIPOINT_MAX_RETRIES` | `2` | Failover retry attempts |
| `forward.allowStale` | `OMNIPOINT_ALLOW_STALE` | `false` | Allow stale endpoints in routing |
| `server.port` | `PORT` | `8080` | HTTP server port |
| `server.host` | `HOST` | `0.0.0.0` | HTTP server host |
| `auth.refreshToken` | `OMNIPOINT_REFRESH_TOKEN` | — | Bearer token for all private management routes |
| `persist.snapshotPath` | `OMNIPOINT_SNAPSHOT` | — | Path to JSON snapshot file |
| `logLevel` | `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |

### RPC limits and routing

Private management routes including `/metrics` share a dedicated limiter.
It allows 10 requests/s, 64 KiB/s and four concurrent requests per client,
with global limits of 50 requests/s, 256 KiB/s and 16 concurrent requests.
Public `GET /health` uses separate 10/client and 50/network counters per
second. Its response is cached for 250 ms. Neither health nor SDK connect
uses a shared instance request bucket. Keep the health checker on a
separate source address and network from public clients.

Use positive integers under `limits` in JSON for forwarded traffic.
Rps counts requests per second. Bps counts body bytes per second in the indicated direction.
Buckets start full and refill continuously. Size the byte budgets to fit the
largest body you intend to accept. Local limit errors carry JSON-RPC code
`-32005` and `Retry-After` in seconds. Reads normally get HTTP 429.
SDK executes carrying both `identity` and `signature` get the same error
with HTTP 200, Demos `result: 429` and `response.data.valid: false`, so
the SDK can display the message. Signed RPC POSTs refused locally for
other reasons generally carry the corresponding Demos result (for example
413 or 409) with the JSON-RPC error. This covers rejection before
classification. Unsupported methods, paths and verbs use HTTP 403 or 405 even with SDK headers. Headers never confer priority. SDK 2.11.6 can turn
a failed nonce lookup into zero. Check the underlying RPC response before
signing if a zero nonce is unexpected.

A client is one IPv4 address or IPv6 /64. Each IPv4 /24 or IPv6 /48
shares a network budget, including every /56 inside the /48. Proxy trust
and upstream identity use the full address.

Size a default instance for **50 staggered wallets behind one IPv4
address or /24**. At one confirm and broadcast every five seconds each,
plus two reads, that is 10 pairs/s, 20 executes/s and 40 POSTs/s. Allow
bursts of five pairs in two seconds. A busy app using multiple wallets
on one address can send five pairs/s. These are active-session targets
subject to the validator windows below.

With small signed SDK transactions at 300 ms per call, the NAT needs
about six concurrent reads and six concurrent executes. At one second
per call it needs about 20 of each. The defaults provide up to 24 capped
reads and 21 executes per client. The
tests include five simultaneous starts every half second at both execute
latencies, four minutes of NAT and app traffic at 300 ms per execute
and 40 seconds with every RPC taking 600 ms or one second. At one second
upstream, expect nonce latency slightly above one second. Starting all
50 wallets at once exceeds the burst target. The NAT and the app keep
these rates beside up to eight saturating /24s or /48s, including
senders that hang up right after sending. With more saturating networks
the NAT gets an equal share, as described under Instance admission.

#### Per-validator limits

Every upstream attempt, including a failed call or read retry, consumes
a POST at its actual destination. The client key here is the same address
or /64 used for admission. These ceilings apply independently at each
validator URL regardless of configured short-term request rates.

| Node limit | OmniPoint per destination and client |
|---|---|
| 600 general GETs/min | Zero forwarded GETs. SDK connection checks terminate locally. |
| 2,000 default requests/min | 480 POST burst plus 24/s, at most 1,920 in any minute |
| 200,000 POSTs/day | 17,880 POST burst plus 2/s, at most 190,680 in any day |
| 200 confirms per address per block | 128 across the observed window |
| 200 broadcasts per address per block | 192 across the observed window |
| Identity-type confirms per IP per block (threshold 4) | 3 per client address per validator across the observed window, including anonymous calls |

Ordinary calls leave 80 credits in each POST bucket. Nonce reads can
use the next 16. The last 64 are reserved for broadcasts to the confirming
validator. This is a per-destination quota. A quota check can select another eligible validator
before sending a read or confirm. A broadcast cannot change destination.
If no eligible quota remains, expect a local 429. Retry after the
indicated minimum delay. A stalled block can require a longer wait.

Every confirm uses address capacity. During each full handshake, OmniPoint
calls `getNetworkInfo` directly on the validator. A strict majority of
healthy, non-stale validators must agree on the chain ID and the activation
of `signatureDomain` and `nonceEnforcement`. The optional top-level
`chainId` replaces the reported ID when comparing answers. Wallet calls
cannot change these settings. Without agreement or a known chain ID,
OmniPoint forwards confirms without signer credit and leaves transaction
verification to the validator.

For Ed25519, OmniPoint checks the sender and SHA-256 content hash. With
`signatureDomain` active the transaction signs the UTF-8 bytes of
`demos-tx:v1:<chainId>:<hash>`. Before activation it signs the hash text.
The login proof signs the SHA-256 hex digest of the exact `identity` header,
a colon and the `timestamp` header. The timestamp must be decimal Unix
milliseconds within five minutes of the gateway clock. OmniPoint checks
freshness on every request. It accepts a bare public key login without a
timestamp only when validators report `nonceEnforcement` inactive.

Each verified signer at that address can use three confirms per validator
in eight seconds. Advancing block observations can release that gateway
allowance earlier. The address and identity-type block limits above still
require chain progress. Falcon and ML-DSA confirms use ordinary address capacity and
require a validator that accounts for clients individually.
Anonymous confirms have no wallet attribution. Nodes must validate
transactions and reject replays. The node identity-type check concerns
`content.data[0] === "identity"` regardless of signer. In shared-address
mode all clients use one identity-type allowance at the validator.

A successful `getLastBlockNumber` probe must show progress to retire
counts. Calls in flight remain charged. Counts from the last observation
interval carry into the next, since a block can start between samples.
Calls overlapping a probe can be held for another interval. The capacity
fixture uses three-second blocks. The node design interval is ten seconds.
A separate simulation covers a five-pair/s app with ten keys, 20
validators and 94-second blocks, the cadence observed in one testnet
sample. A longer stall or missed observations can exhaust address or
identity-type credit. At 65,536 keys per generation per URL new keys
fail closed until chain progress frees capacity. Two-second pings cost
43,200 probe POSTs per day per validator per instance, plus handshakes,
independently of wallet traffic.

#### Node POST limit and sustainable wallet capacity

Each validator counts POSTs separately for each user address. That means
a shared address gains capacity as the number of healthy validators grows.
A household with 50 active wallets
behind one address needs **about 20 or more healthy validators** sharing
the traffic evenly. Small test networks and the bootstrap fallback are
below that level, so a shared address slows down after a while there.
A full launch network is well above it.

| Healthy validators | Node POST/s per address | Gateway day refill POST/s per address | OmniPoint client limits, reads/s and executes/s | Wallets at four POSTs every 5 s, up to the tested target |
|---:|---:|---:|---:|---:|
| 3 bootstrap only | 6.94 | 6 | 64 and 50 | 7 |
| 15 | 34.72 | 30 | 64 and 50 | 37 |
| 20 | 46.30 | 40 | 64 and 50 | 50 |
| 100 | 231.48 | 200 | 64 and 50 | 50 |

The node allows 200,000 POSTs in 24 hours per address at each validator
(`RATE_LIMIT_POST_MAX_REQUESTS`, node b19889d, `src/utilities/constants.ts`
line 101). OmniPoint keeps a margin with 17,880 initial credits plus
two per second, at most 190,680 per day. Each validator must trust the
instance egress IP in `TRUSTED_PROXIES` with `XFF_MODE=strict` to charge
the forwarded address. At 40 POSTs/s the initial ordinary credits last
about 26 minutes on three evenly used validators. A five-pair/s app
needs about 20 POSTs/s. Allow spare validators for uneven weights,
outages, restricted pools and other traffic. Minute and block limits
still apply. Check transaction status before resubmitting a write.

Public `GET /health` includes a boolean `degraded`. Authenticated
`GET /status` reports `summary.degraded`. It is true while serving
the bootstrap fallback or when either eligible pool has fewer than
`source.targetValidators` destinations (default 20). This is a capacity
warning. It leaves readiness unchanged. The separate `status` string
reports `"degraded"` for disputed identities or no healthy validators.
For example, a small healthy pool can return `status: "ok"` with
`degraded: true`.
A source error with a retained good roster is visible in `summary.sourceError`.

**Misconfigured validator.** If the validator does not trust this
instance, all its users and control traffic together get 200,000 POSTs
a day from that validator, about 2.3/s. List such canonical URLs in
`forward.sharedAddressUrls`, or set `forward.sharedAddress: true` to
apply shared accounting to every URL. A shared destination charges
clients, discovery and probes to the same 190,680 ceiling. Eight credits
in both POST buckets are reserved for control calls, even when
broadcasts are waiting. Allow less than 2/s of wallet traffic there.
On a shared destination the 64-credit broadcast reserve is first come,
first served across all clients. Any broadcast naming that node's key,
including one with a forged proof, can draw it, so one client can use
it up for everyone else at that validator.
An unsent ping adds no sample. Old observations still expire. Unverified
PQC confirms can use individually attributed destinations only. A shared-only
pool returns a local credential error for those confirms.
Client 403 and 429 responses stay with the
caller and include a retry hint. Identity-type refusals never count
toward shared blockage. After four distinct other client refusals in
60 seconds, a subsequent independent control POST must itself return
403 or 429 to set the diagnostic `proxyBlocked`. Ordinary probe health
determines availability. Every new ping rechecks the flag, with no
restart needed. Check validator trust settings if it appears.

#### Instance admission

| Scope | Reads/s | Executes/s | Read body MiB/s | Execute body MiB/s |
|---|---:|---:|---:|---:|
| Client | 64 | 50 | 2 | 1 |
| Network | 125 | 50 | 8 | 4 |
| Instance | 500 | 200 | 32 | 16 |

Network ingress and forwarding each use a quarter of the global rates.
Request rates round up. Network byte capacity accommodates one full body
up to the global rate. All executes draw from the same refill in the
order described below. A rejected or abandoned transaction cannot
change a client's share of later turns.

Client ingress combines the two classes. OmniPoint looks for the literal
top-level method in the first 4 KiB across packet boundaries. Prefix
bytes count toward client ingress while the method is unresolved.
Put `"method":"execute"` within this prefix. Other requests start
as reads. A changed class, repeated top-level `method` or `extra`,
or conflicting operations cost only the hint's separate refusal budget
(400, then 429). Early rejections have separate combined buckets.
Completed bodies spend client ingress before queueing. Only admission
spends network and global ingress together with forwarding tokens.
An incomplete upload or a classified body refused before admission pays
client ingress once and uses separate network and global refusal buckets
for its class. Those buckets use the same rates as ingress. They gate
new uploads at the start and at method selection, with the same short
deferral for small buffered requests. They never hold up a queued turn.
Concurrent refusals cannot stack shared debt for ordinary chunks. A final
chunk larger than the byte capacity can still incur debt. Each failover
attempt needs fresh forwarding tokens. A linear string and delimiter scan
checks routing keys, including escaped duplicates. Nesting over 64 levels
or more than 16,384 structural tokens (brackets, braces, commas and
top-level keys) is refused. Bodies over 16 KiB also pay a separate
pre-parse byte budget at the execute ingress rates, even if ambiguous.
Bun handles incomplete headers before dispatch (5-second idle setting, with
timer granularity and a separate initial connection timeout). The first body byte must arrive
within one second. The body must finish within two seconds of that byte,
including chunked uploads. Further chunks never extend the deadline (408).

| Key | Environment | Default |
|---|---|---|
| `limits.maxBodyBytes` | `OMNIPOINT_MAX_BODY_BYTES` | `1048576` |
| `limits.maxReadBodyBytes` | `OMNIPOINT_MAX_READ_BODY_BYTES` | `16384` |
| `limits.clientReadReplyBps` | `OMNIPOINT_CLIENT_READ_REPLY_BPS` | `4194304` |
| `limits.globalReadReplyBps` | `OMNIPOINT_GLOBAL_READ_REPLY_BPS` | `67108864` |
| `limits.maxReplyBytes` | `OMNIPOINT_MAX_REPLY_BYTES` | `8388608` |
| `limits.maxExecuteReplyBytes` | `OMNIPOINT_MAX_EXECUTE_REPLY_BYTES` | `1048576` |
| `limits.clientReplyBytes` | `OMNIPOINT_CLIENT_REPLY_BYTES` | `37748736` |
| `limits.globalReplyBytes` | `OMNIPOINT_GLOBAL_REPLY_BYTES` | `486539264` |
| `limits.maxClients` | `OMNIPOINT_MAX_CLIENTS` | `10000` |
| `limits.clientConcurrency` | `OMNIPOINT_CLIENT_CONCURRENCY` | `8` |
| `limits.globalConcurrency` | `OMNIPOINT_GLOBAL_CONCURRENCY` | `640` |
| `limits.clientReadRps` | `OMNIPOINT_CLIENT_READ_RPS` | `64` |
| `limits.clientReadBps` | `OMNIPOINT_CLIENT_READ_BPS` | `2097152` |
| `limits.globalReadRps` | `OMNIPOINT_GLOBAL_READ_RPS` | `500` |
| `limits.globalReadBps` | `OMNIPOINT_GLOBAL_READ_BPS` | `33554432` |
| `limits.clientExecuteRps` | `OMNIPOINT_CLIENT_EXECUTE_RPS` | `50` |
| `limits.clientExecuteBps` | `OMNIPOINT_CLIENT_EXECUTE_BPS` | `1048576` |
| `limits.globalExecuteRps` | `OMNIPOINT_GLOBAL_EXECUTE_RPS` | `200` |
| `limits.globalExecuteBps` | `OMNIPOINT_GLOBAL_EXECUTE_BPS` | `16777216` |
| `limits.affinityTtlSec` | `OMNIPOINT_AFFINITY_TTL_SEC` | `360` |
| `limits.maxAffinities` | `OMNIPOINT_MAX_AFFINITIES` | `20000` |

**Dispatch and uploads.** Reads are capped at 16 KiB and executes at
1 MiB by default (413). To keep timers and health responsive during
synchronized bursts, HEAD and declared small bodies run in batches
of 32. The FIFO holds up to 2,112 waiting requests (33 MiB of declared
small bodies), 72 per client and 192 per network. Each network keeps
its final eight places for clients with no queued turn. The last 64
places overall are for networks with no entry. Management runs independently.
Bodyless SDK connection GETs use separate local counters at 64/125
requests/s per client/network and respect client ingress debt.
They skip upload and forwarded read queues. GET bodies, including chunked
ones, are refused and the connection is closed.

A request waiting up to one second for a first byte takes one of 512
permits, at most eight per client. The last 64 go to networks holding
none. A network may hold 64 pending or uploading positions. Each class
has 32 full upload slots (32 MiB), four per network. The last eight
are for networks without a slot in that class. A full slot allows two
seconds after the first packet. Up to 512 requests can use buffered
overflow. Once the first packet arrives, a declared body up to 16 KiB
can use 150 ms of overflow time to finish, even if its network has no
free first-byte permits. Up to 64 per network can wait this way, and
the last 64 overflow positions stay available for immediate work.
Otherwise only already buffered data can complete in the current turn.

**Forwarding.** The instance allows 320 open reads and 320 executes.
Allow 640 outbound sockets plus probes and idle connections, in addition
to downstream sockets. Bun reads `BUN_CONFIG_MAX_HTTP_REQUESTS` at
startup. The Unix serve command restarts itself once with 384 extra
HTTP slots beyond the forwarding limit if the variable is unset.
For Windows, embedded servers and custom launchers, set it before
starting Bun (1024 at defaults). A lower runtime limit can queue RPCs
behind probes and other traffic even when OmniPoint has free positions.

The execute pool covers eight busy clients at 21 each, the NAT at 20,
the app at 10 and timing variation. The last 80 positions and the last
quarter of execute reply reservations are for networks with no holder.
A network may have up to 42 executes. It can accommodate two busy clients
when there is room. At smaller instance sizes, execute concurrency starts
at a quarter rounded up, grows above 144 reads and levels off at half of
the total. A single position is shared between classes.

**Execute starts are the binding limit under saturation.**
- The instance forwards at most 200 executes per second (`globalExecuteRps`).
- With N saturating networks besides the NAT and the app, each network
  gets about 200/(N + 2) starts per second. The app uses only its 10.
- The 50-wallet NAT needs about 20: one confirm and one broadcast per
  pair, at 10 pairs per second.
- So the NAT keeps its full rate against up to eight saturating networks.
  Beyond that it gets an equal share.

Measured at 1 s validators, with every NAT nonce read served and every
accepted confirmation broadcast:

| Saturating networks | NAT pairs (of 400) |
|---:|---:|
| 12 | 342 |
| 16 | 276 |

Raise `globalExecuteRps` only if the validators can take more executes.

**Order.** Executes use start-time fair queueing.
- Each network, and each client inside it, carries a count of the
  executes it has started. The count is kept with the network and
  client records, whether or not anything is queued.
- The next refill token and position go to the waiting network with the
  fewest starts, then to that network's client with the fewest starts.
  Ties rotate.
- A network that has just arrived joins at the current count, with no
  credit for past idle time.
- Disconnecting, failing fast or emptying the queue does not move a
  network forward.
- One client's queued requests keep their arrival order.
- When the last quarter of positions is in use, it goes to a waiting
  network with no open execute.
- No nonce, signer, validator outcome or proof creates extra tokens or
  positions.

**Disconnects.** An execute keeps its position, its live count and its
full reply reservation until the validator answers or the 30-second
deadline passes, even if the client hangs up. The reply is then
discarded. The validator has already received the transaction, so its
work cannot be withdrawn. Reads still stop when their client goes.

**Broadcasts.** Some broadcasts wait in a separate broadcast lane. This
applies when this instance accepted the confirmation for the same hash,
from the URL that the proof's key routes to, within the routing window,
and the broadcast comes from the same client (IPv4 address or IPv6 /64)
as that confirmation. Changing client address can lose priority. A
matching key still routes to the confirming validator if it is eligible.
- Each accepted confirmation leaves one receipt. The first matching
  broadcast from that client takes it, so concurrent copies find it
  taken and wait in the ordinary lane by start count, like any execute.
- A receipt is used up when its broadcast is admitted. It comes back only
  if that broadcast was refused, cancelled or timed out before it started.
- The broadcast passes its own client's queued confirms. While both lanes
  have work, they take turns. The broadcast lane is round-robin by
  network, then by client.
- It spends the same tokens and positions and adds to the same start
  counts. It has its own 512 waiting places. If those (or its network's
  share of them) are full, a broadcast holding a receipt waits in the
  ordinary lane instead of being refused.
- A proof this instance never accepted waits like any other execute.

Under sustained overload a confirm can still get a JSON-RPC rate error.
In every measured overload, including floods of copies of one proof, each
accepted confirmation also completed its broadcast. Key routing and the
per-validator broadcast reserve still apply.

**Connection reuse on refusal.** Closing every refused connection immediately
can turn thousands of incomplete uploads into a tight reconnect loop.
Bun can spend so much time accepting sockets that health checks and wallet
requests stall. OmniPoint discards declared bodies up to 16 KiB in chunks
for up to 1 s within the remaining upload deadline. Fully drained connections
can be reused. At 1,024 active drains or 64 for one client, OmniPoint waits
1 s before refusing and closing an unread small request, without starting
another drain. Larger and chunked bodies still close immediately if unread.

Ordinary reads use up to eight positions per client and twelve per
network, subject to the reply limits below. Nonce, address info and
block height use capped replies. They can take 22 read positions per
client, plus up to two during executes, and 24 per network. When several
clients share a network, repeat readers leave its final position to a
client whose last capped read was at least 1.5 seconds ago.

**Waiting.** Each client may have 64 buffered requests beyond its
eight ordinary permits, plus 24 more that only reads can use. Once
classified, a client's executes (queued or open at a validator) stop
at 64. An execute backlog therefore never refuses the same client's
nonce or balance reads. Small declared executes can advance at most
one client execute burst (up to 64 starts) against combined ingress.
All starts still pay. Bodies through 16 KiB can wait without holding
an upload slot and can defer up to 100 ms of refill at entry.

Reads wait up to 1.5 seconds. Executes time out after four seconds
without a start for that client. For small buffered executes only,
continued service of earlier tickets can extend the wait up to 24 seconds
in total. This can happen when one address submits faster than its share
inside a busy network. A large execute waits at most four seconds.

Each network queues up to 128 distinct clients and 64 extra requests
per class. The execute queue holds at most 2,048 requests. When waiting
networks exceed available execute tokens by a quarter second of refill,
additional networks enter through a separate admission bucket at 200/s
with a 50-turn burst. This bounds admission during a synchronized surge.
It never adds forwarding tokens. Saturation can still cause refusals.

The read queue holds 2,176 requests. Ordinary and bulk reads can use
1,984 places and 56 extra requests per network. Capped reads can use
2,048 places. A first lookup per network every ten seconds and sequential
returns within 2.5 seconds can use another 64. One small lookup within
ten seconds of any admitted execute can use the final 64. Both returning
classes require no outstanding read from that client and share ten turns
per second per network. Read-only returns also share a tenth of global
read refill. With at least 64 reads queued, ordinary reads leave a token
for these lanes. The lanes rotate with weighted turns. Each wake checks
one candidate. Idle client and network records are evicted at `maxClients`.

**Reply space.** The default 464 MiB pool reserves 320 MiB for executes
and 144 MiB for reads. Custom pools reserve the largest of a quarter,
one execute reply and the excess over 144 MiB. A client can hold 36 MiB.
Reservations count through drain or cancellation. Clients and networks
can hold eight ordinary read replies each. Capped wallet calls can take
the client and network totals to 24 and the instance from 144 to 320.
These calls have a 16 KiB reply limit.
Ordinary reservations cannot use the last 18 MiB globally. A network can
hold one 8 MiB read plus up to 1.5 MiB of other reservations. Smaller
configured pools can reduce headroom and effective concurrency.

Executions reserve their full reply cap (1 MiB) before forwarding.
`getBlocks`, `getTransactions` and `getTransactionHistory` also reserve the full
read cap (8 MiB) before contacting the validator. Other reads reserve
128 KiB and grow against the declared length or received chunks. Only
one large read can be held per network. Ordinary reads wait behind it.
Concurrent unknown sizes can still race to grow and get 429 after the
validator has produced data. Oversized replies get 502.

**Reply rates.** Delivered and discarded ordinary read bytes cost 4,
8 and 64 MiB/s per client, network and instance respectively. The
network gets 1/8 of the global rate. Execute reply buckets are separate
at four times the client and global execute body rates and 1/8 of the
global reply rate per network (also 4, 8 and 64 MiB/s by default).
A cancelled response with unknown length costs the full cap. Outstanding
work can overdraw a bucket. New attempts check that debt before forwarding.
Capped wallet replies use their own hard size cap and the normal
read request rates so bulk debt cannot block them.

Retries reuse their slot and reservation. A download has two seconds per
write and an overall deadline of 12 seconds or one second per 256 KiB,
whichever is longer. A timeout after headers interrupts the stream.
Buffer responses at the proxy. Redirects are returned to the caller.
Reservation sizes exclude runtime, socket buffers and copies. Earlier
direct paused-reader tests reached about five times the read pool in RSS.
Measure peak RSS under your own workload before setting memory limits.

These top-level settings take JSON arrays or comma-separated environment values.

| Key | Environment | Default |
|---|---|---|
| `trustForwardedFor` | `OMNIPOINT_TRUST_FORWARDED_FOR` | `[]` (socket peer only) |
| `ownAddresses` | `OMNIPOINT_OWN_ADDRESSES` | `[]` (interface and listen addresses only) |
| `executePool` | `OMNIPOINT_EXECUTE_POOL` | `[]` (all source endpoints) |
| `readPool` | `OMNIPOINT_READ_POOL` | `[]` (all source endpoints) |
| `l2psSubnets` | `OMNIPOINT_L2PS_SUBNETS` | `[]` (L2PS calls go to any endpoint) |
| `tlsnPool` | `OMNIPOINT_TLSN_POOL` | `[]` (all source endpoints) |

Not every validator can serve every call. A node without a subnet's key
refuses that subnet's transactions, and a TLSNotary relay is reachable only
where the operator published it. `l2psSubnets` lists subnet ids: each
handshake asks every node whether it is a member, and calls for the subnet
go only to nodes that said yes, or return 503 when none is available.
`tlsnPool` lists endpoint names, because a node does not report whether users
can reach its relay. `/publickey` goes to this pool too: the SDK uses it to
pick the node it asks for a relay. All other calls still use every endpoint.
`/health` reports `degraded` when a listed subnet or the pool has no
available node.

`ownAddresses` lists this instance's public addresses, for example a
load balancer or NAT address that is not on a local interface. Web2
requests naming them are refused (see "Web2 (DAHR) targets" below).
Pool entries are exact names from the source list, e.g. `"executePool": ["node3", "node2"]`.
A nonempty pool with no eligible endpoints returns 503. Send single JSON
objects with uncompressed UTF-8 bodies. Unsupported content codings and
charsets return 415. JSON batches return 400. Use exactly one object in `params`.
Conflicting routing fields and missing transaction hashes return 400.

### Allowlist (Demos SDK)

Set the SDK URL to `/`, `/rpc` or `/rpc/`. `Demos.connect` checks that URL
with a local GET. POSTs to that URL reach the upstream RPC route; GETs of
the node routes listed below reach the same route upstream, with their
query. Other paths and unsupported calls return a JSON-RPC error with
HTTP 403. Other verbs return 405. The lists live in
`src/forward/whitelist.ts` (POST) and `src/forward/routes.ts` (GET).

| Top-level method | Selector in `params[0]` | SDK helper |
|---|---|---|
| `execute` | `extra: confirmTx` | `DemosTransactions.confirm` |
| `execute` | `extra: broadcastTx` | `DemosTransactions.broadcast` |
| `nodeCall` | `message: getNetworkInfo` | `Demos.getNetworkInfo` (fork status for signing) |
| `nodeCall` | `message: getNetworkParameters` | `Demos.getNetworkParameters` (transaction fees) |
| `nodeCall` | `message: getAddressNonce` | `Demos.getAddressNonce` |
| `nodeCall` | `message: getAddressInfo` | `Demos.getAddressInfo` (balance) |
| `nodeCall` | `message: getLastBlockNumber` | `Demos.getLastBlockNumber` |
| `nodeCall` | `message: getLastBlockHash` | `Demos.getLastBlockHash` |
| `nodeCall` | `message: getBlocks` | `Demos.getBlocks` |
| `nodeCall` | `message: getBlockByNumber` | `Demos.getBlockByNumber` |
| `nodeCall` | `message: getBlockByHash` | `Demos.getBlockByHash` |
| `nodeCall` | `message: getTxByHash` | `Demos.getTxByHash` |
| `nodeCall` | `message: getTransactionStatus` | `Demos.broadcastAndWait` (polls for inclusion with `data: { hash }`) |
| `nodeCall` | `message: getTransactionHistory` | `Demos.getTransactionHistory` |
| `nodeCall` | `message: getTransactions` | `Demos.getTransactions`, `Demos.getAllTxs` |
| `nodeCall` | `message: token.getToken` | `DemosTokens.getToken` |
| `nodeCall` | `message: token.getBalance` | `DemosTokens.getBalance` |
| `nodeCall` | `message: token.getAllowance` | `DemosTokens.getAllowance` |
| `nodeCall` | `message: token.getTokensOf` | `DemosTokens.getTokensOf` |
| `nodeCall` | `message: token.callView` | `DemosTokens.callView` |

Beyond the wallet calls above:

| Top-level method | Allowed in `params[0]` |
|---|---|
| `nodeCall` | chain, block header and proof reads; identity proof lookups (`getTweet`, `getDiscordMessage`, `getDomainProof`, `resolveUdDomain`, `getNativeSubnetsTxs`); TLSNotary (`requestTLSNproxy`, `tlsnotary.*`); L2PS reads (`getL2PS*`); validator, governance, storage program and atomic work reads |
| `gcr_routine` | every read (`getIdentities`, `getPoints`, `getReferralInfo`, `getNomisScore`, storage program reads, ...); never `syncNewBlock` or `updateSyncData` |
| `bridge` | `get_trade`, `execute_trade` |
| `nativeBridge` | forwarded as is |
| `web2ProxyRequest` | target checked like a web2 transaction (below) |

GET routes: `/info`, `/version`, `/ping`, `/publickey`, `/genesis`,
`/genesisBlock`, `/identities`, `/storage-program/...`, `/tlsnotary/info`,
`/tlsnotary/health`, `/zk/merkle-root`, `/zk/merkle/proof/<c>`,
`/zk/nullifier/<h>`. Path segments may not contain encoded dots, slashes or
backslashes.

Peer discovery, mempool, sync, consensus, operator calls and node
diagnostics (`/diagnostics`, `/public_logs`, `/rate-limit/stats`, `/mcp`,
`/sse`, `/peerlist`) are excluded.

**Body-bound calls.** A request with an `audience` header (SDK
`bodyBoundNodeCall`, storage reader proofs) is signed for one node. OmniPoint
checks that `body-hash` is the hash of this body, forwards `identity`,
`signature`, `timestamp`, `body-hash` and `audience` to the node with that
key and nowhere else, and answers 503 when that node is not healthy. The
node verifies the signature.

**Web2 (DAHR) targets.** `web2ProxyRequest`, a DemosWork script with a web2
step (from `prepareWeb2Step`), or a `web2Request` transaction names URLs for
validators to fetch. OmniPoint checks those URLs before forwarding a
`web2ProxyRequest`, `confirmTx` or `broadcastTx`. These fields are read:
- `params[0].message.web2Request.raw.url` of a `web2ProxyRequest`.
- `content.data[1].message.web2Request.raw.url` and `.result.targetUrl`.
- `content.data[1].steps[*].content.raw.url` and `.result.targetUrl` for
  steps with `context: "web2"`.

The request gets HTTP 403 (a JSON-RPC error) if the host, on any port,
is or resolves to any of these:
- a validator known to this instance, matched by name or by address,
  including that address inside an IPv4-compatible, IPv4-mapped,
  NAT64 (`64:ff9b::/96`) or 6to4 (`2002::`) IPv6 address;
- any other address within `64:ff9b::/32`, or an IPv4-translated SIIT
  address (`::ffff:0:0:0/96`), even if the last 32 bits look public;
- one of this instance's interface or listen addresses, or `ownAddresses`;
- a loopback, private, CGNAT, link-local (including cloud metadata),
  multicast or reserved address, including the same IPv6 forms.

When a validator leaves the roster, its hostname and last known addresses
stay on the refusal list for one hour or the configured affinity lifetime,
whichever is longer. This list lives in memory and holds up to 8,192
names and addresses. If roster churn displaces an unexpired entry, web2
target checks return 503 until the displaced entries expire. Restarting
clears this history.

Other refusals, each a JSON-RPC error:
- A present `raw.url` or `result.targetUrl` in a recognised web2 request
  or web2 step must be a string that parses as an absolute HTTP or HTTPS
  URL. Invalid URLs, relative paths and other schemes get HTTP 403.
- More than 8 distinct hosts in one transaction: HTTP 403, "Too many web2
  hosts in one transaction".
- A host that does not resolve within its 2 s budget: HTTP 403.
- A validator name that has never resolved since start: every web2
  request gets HTTP 503 ("cannot be checked ... Retry later"), because no
  target can be shown not to be that validator. A validator name that
  stops resolving keeps its last good addresses.
- No lookup place within the 2 s budget: HTTP 429.

Lookups run after admission, so the sender pays, and every answer
(including failures and timeouts) is cached for 30 s. Client-named
lookups share 32 places: at most 2 per client and 4 per network, and the
last 8 only for networks holding none. A request waits for a place within
its 2 s budget (128 waiting places, 4 per client, 8 per network). A
lookup that times out keeps its place until the resolver finishes, at
most 10 s, and marks its parent domain (the last two labels, or three
under names like `co.uk`) as slow for 30 s. Under a slow parent only one
lookup runs at a time, so random names under one slow domain share one
place. A name that shares a parent with a slow domain may wait or get
429 for up to 30 s.

If the network interfaces cannot be listed (some restricted containers),
OmniPoint logs a warning and starts. It then refuses only `ownAddresses`,
the listen address and the private ranges as instance targets, so set
`ownAddresses` there.

Content outside these SDK shapes is forwarded unchanged. DNS can change
between this check and the validator's own fetch, so
validators must still apply their own egress rules.

### Broadcast affinity

Pass the confirmation reply unchanged as `params[0].data` for `broadcastTx`.
OmniPoint reads `response.rpc_public_key.data` and
`response.data.transaction.hash`. If the nested response has no public key,
it reads `rpc_public_key.data` and `data.transaction.hash` on the direct proof.
Hex keys accept an optional `0x` prefix and compare case-insensitively.
Clients sharing an IP and transaction hash can confirm on
different nodes. Each broadcast goes only to the node named in its own proof.
The node verifies the proof. A broadcast never updates the routing map.

OmniPoint learns a node key from an HTTP-successful POST confirmation
at the upstream root path without a query, with
`result: 200`, no error, `response.data.valid: true`, and a matching
`response.data.transaction.hash`. Successful health handshakes also refresh
the mapping when `/info` reports a hex identity. Only these handshakes can
rotate the first key pinned for a URL. Removing a URL from the source
list drops its mapping immediately. The replacement URL can learn the
same key from its own successful confirmation or health handshake.
Routing expires after `limits.affinityTtlSec` (360 seconds by default),
measured from the latest matching confirmation or handshake. Configuration
raises shorter windows to the handshake interval plus its timeout, rounded
up to seconds. This routing window does not extend proof validity.
Expiry stops routing but preserves the claim. Two URLs claiming one key
disable that route until removal or handshake rotation resolves the
conflict. A disputed broadcast gets 409 and a conflicting confirmation
gets 502. Disputed URLs are skipped for executes. A pin mismatch also
excludes the URL until a matching handshake or removal. Check the
`disputed` count in `/health` and per-URL flags in `/status`. Health shows
`degraded` while a dispute is active. The conflict counter includes handshake and confirmation claims.
At `limits.maxAffinities` (20,000 by default) a new identity evicts the
least recently refreshed URL and all claims on its key. A conflict at
capacity disables the key until the tracked claims are removed or rotated.

Claims are unsigned. For a known validator set, configure the top-level
JSON object `"expectedNodeKeys": {"https://node.example": "0xabcd"}`
using exact listed URLs and unique, independently verified hex keys.
When nonempty, only those URLs may handle executes or learn routes. Pins
constrain learning. They do not create a route without a confirmation or
handshake. Update pins when moving or rotating validators. Without pins
a mistaken first claim is undetectable until another endpoint disagrees.

Missing, malformed or conflicting node keys return 400. An unknown or expired
key returns 409. A known node outside the execute pool, unhealthy or ineligible
under the stale policy returns 503. Confirm again to obtain a fresh proof.
Neither confirms nor broadcasts retry after dispatch. Transport failures and upstream HTTP 5xx
return 502.

Upstream requests use a fixed POST path, JSON content type and identity
content coding for replies. Only `Accept` and forwarded credentials
(`identity`, `signature` and any accompanying `timestamp`) can be copied
from the caller. Reads and broadcasts retain credentials
only after successful Ed25519 header verification. OmniPoint sets `X-Forwarded-For` itself.
Bun may normalize absolute-form HTTP targets before dispatch. To reject that
wire syntax itself, enforce origin-form requests at the front proxy.

### Deployment

Run at least two OmniPoint instances. Put each behind a buffering reverse
proxy or CDN that enforces connection and slow-request limits. Buffer both
uploads and responses so slow readers drain from the proxy. With nginx,
set `client_max_body_size 1m` to match the default body limit, enable
`proxy_request_buffering on` and `proxy_buffering on`, and configure
`client_header_timeout`, `client_body_timeout` and a per-address `limit_conn`
zone. OmniPoint's own limits provide per-client fairness but cannot stop a
large distributed slow-connection flood alone.

Set per-network and total connection limits at the edge as well as a
`send_timeout` and `reset_timedout_connection on` for stalled clients.
Size the proxy response buffers and temporary file space for the configured
reply size. Budget Linux `tcp_wmem` times outstanding connections along
with application RSS. Monitor TCP memory separately. OmniPoint records each
timed-out read reply above 128 KiB for 60 seconds and pauses large reads
from that network. Recent stalls are charged at the actual response size
against a 96 MiB allowance (two thirds of the read pool). Pages up to
1 MiB have 24 MiB, pages above 1 MiB through 4 MiB have 16 MiB and
larger replies have 56 MiB. Stalls in a larger tier cannot consume the
smaller pages' allowance.
Unrelated sockets have no effect. In-flight replies can overshoot their
allowance. Bun owns the sockets
and stream failure does not guarantee a TCP reset.

### Regional instances

Run independent instances behind geographic DNS. No shared state is
required. Pin a wallet to the same instance for confirm and broadcast.
A region that learned the key from a handshake routes the broadcast too.
It has no record of the confirmation, though, so the broadcast gets no
broadcast-lane priority there. It can also have a different healthy set.
Keep address stickiness for the
whole quota window. Add each new region's egress IP to every validator
firewall and `TRUSTED_PROXIES` roster and verify strict forwarding before
enabling traffic in DNS. Confirm healthy handshakes and remove stale IPs
when decommissioning.

For R instances and V equally weighted healthy validators, estimate
R × 700/V forwarded POSTs/s per validator at full instance refill,
plus bursts and control calls. Four instances give about 187/s each at
15 validators and 28/s at 100. Reserve extra for unequal health, retries,
broadcast affinity and failover. Each instance normally pings every two
seconds, handshakes every 300 s (normally two POSTs and one GET per
validator) and sends up to two discovery POSTs
and one directory GET per selected seed per poll. Regional counters are independent.
A client moving between instances can exceed its combined node quota.

### Running in front of validators

**Gateway signature.** Validators on mainnet and the launch rehearsal serve
user calls only when a gateway key they list signed the request for them.
Set `OMNIPOINT_GATEWAY_KEY` to the gateway's Ed25519 seed (64 hex
characters); `serve` logs the matching public key. With it set, every
request to a node, probes included, carries `gateid`, `gatesig`, `gatetime`,
`gatebody` and `gatefor` (the client IP the node then rate-limits by).
OmniPoint reads each node's key and genesis hash from its open `/publickey`
and `/genesisBlock` routes. The format is in the node repository,
`docs/design/omnipoint-gateway-gate.md`. Without the key, gated validators
refuse every user call from this instance.

- Firewall validator HTTP RPC ports to allow only fellow validators and OmniPoint
  addresses. Set `TRUSTED_PROXIES` on the validators to OmniPoint's
  addresses. Keep those addresses out of `WHITELISTED_IPS`.
- Trust only proxies that append the real peer to `X-Forwarded-For`.
  OmniPoint walks right to left until the first untrusted IP and writes
  only that address upstream. IPv4 with a port and bracketed IPv6 with
  or without a port are supported. Other client IP headers are discarded.
- Enforce client stickiness at the front proxy for the full quota window.
  Use one canonical URL per validator and pin node identities. Each
  instance keeps its own in-memory counters and routing receipts. A restart,
  a shared signer across instances, other traffic to the same node, or
  routing one client through multiple instances can exceed a node limit
  and cause a block. On node revision `02c1b34` exceeding the identity-type
  threshold can block an address indefinitely. Coordinate quotas upstream or use disjoint
  validator pools if clients or signers can cross instances.
- Keep management paths private. Set `OMNIPOINT_REFRESH_TOKEN` and send
  `Authorization: Bearer <token>` for diagnostics and refresh. Without a
  token configured they return 403. Use a private authenticated proxy that
  adds this header to both `/docs` and `/openapi.json` for browser access.

### Validator discovery

Serve mode polls `getLastBlockNumber` at the ping interval (at least
two seconds apart). On startup, a height change or a full source refresh
(default 600 seconds), it reads `getBlockByNumber` at a majority-supported
height. Confirmed blocks supply validator keys in `content.peerlist`.
For key-only blocks OmniPoint joins those keys to `identity` and
`connection.string` from the same seed's `GET /peerlist`. Node 02c1b34
registers this route in `src/libs/network/server_rpc.ts` lines 461–462.
The public directory alone cannot add a validator. Older blocks carrying
peer objects can supply the mapping directly.

A majority of up to three distinct bootstrap readers must support each
key and origin pair. Duplicate entries count once. Conflicting entries
are ignored. A single bootstrap is a single trust anchor. Verify the
directory at deployment and configure trustworthy seeds. Failed reads
back off for ten seconds and retain the last accepted list in memory.
On cold start without a quorum only bootstrap and extra URLs are
available. Health checks continue. Disk snapshots are diagnostic.
Set `source.chain: false` for a static operator-managed pool. One-shot
CLI commands and watch inspect the configured sources directly.

Discovery accepts configured origins, normal HTTPS origins under
`*.demos.sh`, and public IPv4 literals on HTTPS or HTTP port 53550.
Use explicit configuration for private networks, other DNS zones and
IPv6 endpoints. Restrict outbound access to approved validator services.
Use HTTPS on untrusted links. The testnet directory has advertised
`http://node3.demos.sh:53550` and `http://node4.demos.sh:53550`.
These named HTTP origins fall outside the default policy, even when
their keys appear in the block. After verifying the HTTPS services and
their keys, operators can use `"extra": ["https://node3.demos.sh",
"https://node4.demos.sh"]` and pin those identities. Keep a single
canonical URL for each validator. Discovery (including remote JSON
and Gist configuration), probes and wallet calls never follow redirects.
Use a direct source URL. One missing directory observation can retain
a previously approved origin when a quorum still confirms membership
and no competing claim or exclusion appears. Loss of membership in an
accepted roster removes the route immediately. Removed URLs lose
health. Up to 256 recently removed URLs retain block counters for the
affinity lifetime. Rejoining requires a fresh handshake and ping.
The roster is limited to 256 URLs. Each
validator needs a matching successful handshake, a recent successful
ping and at least 90% success over up to 20 pings. New work prefers
validators with ping latency EMA at or below 500 ms when the selected
pool still meets the configured target. Otherwise keep at least the
fastest target count where available and any within 1.5 times the
fastest. A slow but healthy confirming validator keeps its broadcasts.
A changed confirming key suspends routing and requests a fresh handshake
immediately. After a failed handshake cycle the scheduler retries with
backoff from one to 30 seconds. The sent confirmation has uncertain
outcome and is never replayed. Chain keys and configured pins still apply.

### Source URL formats

- **GitHub Gist** — raw gist URL or `https://api.github.com/gists/<id>`
- **Raw JSON** — any HTTPS URL serving a JSON array
- **Local file** — `file://rpc-list.json` or absolute/relative path

### Expected JSON shape

Arrays are bootstrap lists. Use an object for explicit additions and
exclusions. Exclusion wins and also removes a bootstrap reader.

```json
{
  "bootstrap": ["https://node3.demos.sh", "https://node2.demos.sh", "https://node4.demos.sh"],
  "extra": [{"url": "https://operator.example.org", "name": "local"}],
  "exclude": ["https://retired.example.org"]
}
```

```json
// Shape A: simple array of URLs
["https://node1.demos.sh", "https://node2.demos.sh"]

// Shape B: objects with metadata (preferred)
[
  { "url": "https://node1.demos.sh", "name": "primary-eu", "weight": 2, "tags": ["mainnet"] },
  { "url": "https://node2.demos.sh", "name": "backup-us", "weight": 1, "tags": ["mainnet"] }
]
```

## CLI Commands

```bash
bun run src/index.ts serve          # Start the HTTP server (default)
bun run src/index.ts probe          # One-shot probe, print table, exit
bun run src/index.ts list           # Print fetched RPC list, exit
bun run src/index.ts watch          # Live TUI-style refresh (ANSI)
bun run src/index.ts best           # Print URL of currently-best RPC, exit
```

CLI flags: `--source-url <url>`, `--port <n>`, `--host <addr>`, `--strategy <name>`, `--snapshot <path>`, `--config <path>`

## HTTP API

Only health and the SDK routes are public. All other paths listed here require the configured management bearer token.

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Public health, uptime and endpoint counts |
| `GET` | `/status` | Summary and RPCs with scores, health and latest probes |
| `GET` | `/status/:name` | Single endpoint detail including rolling history |
| `GET` | `/metrics` | Prometheus metrics (see below) |
| `POST` | `/refresh` | Force re-fetch of RPC list and immediate probe cycle. Requires management authorization. |
| `GET` | `/`, `/rpc`, `/rpc/` | Local SDK connection check |
| `POST` | `/`, `/rpc`, `/rpc/` | Allowlisted wallet API |
| `GET` | `/openapi.json` | OpenAPI 3.1.0 specification |
| `GET` | `/docs` | Interactive API documentation (Scalar UI) |

### Using the Meta RPC URL

Point your Demos SDK or any JSON-RPC client at `http://<omnipoint-host>:<port>/rpc` instead of the raw node URL. OmniPoint handles routing transparently.

Example with `curl`:
```bash
curl -X POST http://localhost:8080/rpc \
  -H "Content-Type: application/json" \
  -d '{"method":"nodeCall","params":[{"type":"nodeCall","message":"getLastBlockNumber","sender":null,"receiver":null,"timestamp":null,"data":{},"extra":""}]}'
```

## Routing Strategies

### `best`
Prefers the highest-scoring eligible endpoint with available client
quota. Broadcasts stay with the confirming node. Size each validator
for the full instance budget of 640 concurrent calls and 700 POSTs/s
of refill plus bursts and probes. Multiple instances can choose the
same node. Per-client destination quotas do not distribute aggregate
traffic. Use `round_robin` for weighted distribution.

The score is computed as follows.
```
score = (handshake_ok ? 1 : 0) * 0.5
      + (recent_ping_success_ratio) * 0.4
      - (ema_latency_ms / 1000) * 0.1
```
Stale endpoints are excluded unless `allowStale` is true.

### `round_robin` (default)
Each address or IPv6 /64 has independent smooth weighted round-robin turns for reads and confirms. Initial turns are staggered. The effective weight is the configured positive `weight` (default 1) times the health score, with a score floor of 0.1. Broadcasts use only the confirming key. Stale endpoints are excluded unless `allowStale` is true.

### `failover`
Uses `best` for the first attempt. Read failures can retry on another eligible validator up to `maxRetries` times. Each retry spends request, byte and validator quota. Execute attempts never retry.

## Prometheus Metrics

Set `OMNIPOINT_REFRESH_TOKEN` on OmniPoint. Give Prometheus a file
containing the same token, readable only by the scraper. The token also
authorizes refresh. For a scraper on the same host and the default
port, use [deploy/prometheus.yml](deploy/prometheus.yml) or merge its job
into the existing configuration. Generate a random secret once, for example
with `openssl rand -hex 32`, and install that value in the credentials file
and the instance's protected environment. An unconfigured server returns
403. No default credential ships.

```yaml
scrape_configs:
  - job_name: omnipoint
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/omnipoint
    static_configs:
      - targets: ["127.0.0.1:8080"]
```

All metrics are prefixed with `omnipoint_`.

| Metric | Type | Labels | Description |
|---|---|---|---|
| `omnipoint_uptime_seconds` | counter | — | Service uptime |
| `omnipoint_source_last_fetch_timestamp` | gauge | — | Unix timestamp of last successful source fetch |
| `omnipoint_source_error` | gauge | — | `1` if last source fetch failed |
| `omnipoint_endpoints_total` | gauge | — | Total configured endpoints |
| `omnipoint_endpoints_healthy` | gauge | — | Number of healthy endpoints |
| `omnipoint_endpoints_stale` | gauge | — | Number of stale endpoints |
| `omnipoint_probe_latency_ms` | histogram | `endpoint`, `kind` | Probe latency (ping or handshake) |
| `omnipoint_probe_success_total` | counter | `endpoint`, `kind` | Successful probes |
| `omnipoint_probe_failure_total` | counter | `endpoint`, `kind`, `reason` | Failed probes by reason |
| `omnipoint_endpoint_healthy` | gauge | `endpoint` | `1` if healthy, `0` otherwise |
| `omnipoint_endpoint_block_height` | gauge | `endpoint` | Latest known block height |
| `omnipoint_forward_requests_total` | counter | `endpoint`, `result` | Forwarded requests |
| `omnipoint_forward_errors_total` | counter | `endpoint` | Forward errors |
| `omnipoint_forward_latency_ms` | histogram | `endpoint` | Forward latency |
| `omnipoint_rate_limited_total` | counter | — | Local limit refusals, including SDK replies |
| `omnipoint_request_too_large_total` | counter | — | Request size refusals by the forwarder |
| `omnipoint_reply_too_large_total` | counter | — | Rejected or interrupted replies |
| `omnipoint_affinity_conflicts_total` | counter | — | Conflicting upstream identity claims |
| `omnipoint_affinity_misses_total` | counter | — | Missing or unavailable broadcast targets |

## Architecture

```
+---------------+       +-------------------+       +------------------+
| SourceFetcher | ----> |   EndpointStore   | <---- |   ProbeScheduler |
| (gist/URL/    |       | (in-memory state  |       | (ping + handshake|
|  local file)  |       |  rolling windows) |       |  on intervals)   |
+---------------+       +-------------------+       +------------------+
                                ^
                                |
                         +---------------+
                         |    Scorer     |
                         | (health score |
                         |  + stale flag)|
                         +---------------+
                                |
            +-------------------+-------------------+
            |                   |                   |
   +-----------------+ +-----------------+ +------------------+
   |  /status API    | |  /metrics       | |  Wallet RPC     |
   +-----------------+ +-----------------+ +------------------+
                                                  |
                                                  v
                                         upstream Demos RPC
```

## Stack

- Runtime: **Bun**
- Language: **TypeScript**
- HTTP server: `Bun.serve`
- No external database — in-memory state with optional JSON snapshot

## License

Private
