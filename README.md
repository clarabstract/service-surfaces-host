# service-surfaces-host

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from a brief; no human has read the code. It has
> tests through real HTTP and raw sockets, with real tokens, against a real
> PostgreSQL 18, but treat it as unaudited: a routing or setup mistake here
> can serve operations without a token check. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

Starts a service as one Node HTTP process from its GraphQL schema, its
handlers and its settings. It builds the Postgres pool, the
[command runner](../graphql-command-runner), the
[token check](../jwt-tenant-auth) and each surface that is switched on
([GraphQL](../graphql-surface), [Connect](../connect-surface),
[MCP](../mcp-tools-surface), [REST](../rest-surface),
[JSON-RPC](../jsonrpc-surface)), and returns a Node `http.Server` whose
request listener only routes (`createService`), or listens itself on an
HTTP/1.1 port, an HTTP/2 port or both (`startService`,
[below](#two-ports-http11-and-http2)). It runs no operations, serves no
surface and verifies no tokens itself.

A service author writes the GraphQL schema, the entity specs, one handler
per operation and the settings below, and gets every operation on all five
surfaces. The only thing any surface needs beyond that is Connect's
generated service descriptor, which comes from the same schema at build
time ([below](#the-connect-descriptor)).

A service depends on this package alone: it re-exports what a handler needs
(`Handler`, `HandlerContext`, `declaredError`, `badInput`, `newId`, `newWireId`,
`encodeId`, `decodeId`, `Caller`, `Logger`), the settings types, and
`TENANT_HEADER` (`'Tenant-Id'`), the header a caller in several tenants names
one with.

**Links.** For a field of one entity whose type is another entity (or a list
of them), a handler returns each linked entity's ID, or an object carrying
at least its `id`; it doesn't have to load the linked entity. Every surface
gives the caller the ID and nothing else of it: GraphQL as `{ id }`, the
others as the bare ID. A GraphQL document that selects any other field of a
linked entity is refused as bad input before anything runs, and a registered
one stops the service starting. Returning linked entities on request
(expansion) is not built. The runner's README has the exact rule.

## Usage

```ts
import { createService } from 'service-surfaces-host';
import { MediaWishlistService } from './gen/media_wishlist_pb.js'; // buf generate's output; see "The Connect descriptor"

const server = await createService({
  serviceName: 'media-wishlist',                  // scopes: media-wishlist:read, media-wishlist:write
  schemaFiles: ['spec/schema.graphql', 'spec/framework.graphql'],
  handlers,                                       // exactly one per query and mutation
  database: { url: process.env.DATABASE_URL, max: 5 }, // the service's own login, which owns no tables
  tokenCheck: {                                   // handed to jwt-tenant-auth's createTokenCheck, with the audience and mode added
    trustedIssuers: [{ issuer: 'https://example.eu.auth0.com/', keysUrl: 'https://example.eu.auth0.com/.well-known/jwks.json', claims: { provider: 'auth0', namespace: 'https://example.org/' } }],
  },
  publicBaseUrl: 'https://wishlist.example.org',  // tokens must name https://wishlist.example.org/mcp as their audience
  graphql: { registeredDocuments },
  connect: { service: MediaWishlistService },
  // surfaces: { jsonrpc: false },                // every surface is on unless switched off
  // mode: 'development',                         // production unless exactly 'development' or 'test'
});
server.listen(8080);
```

## Settings

```ts
type SurfaceName = 'graphql' | 'connect' | 'mcp' | 'rest' | 'jsonrpc';

interface ServiceSettings {
  serviceName: string;
  mode?: string;                                  // 'development' or 'test', exactly; anything else is production
  schemaFiles: readonly string[];
  handlers: Readonly<Record<string, Handler>>;
  database: string | (postgres.Options & { url?: string });
  databaseSchemas?: readonly string[];            // what the wall check covers; every non-system schema by default
  tokenCheck: ServiceTokenCheckSettings;          // jwt-tenant-auth's settings without audience and mode
  publicBaseUrl: string;                          // an origin, no path: https; http on loopback only in development or test
  surfaces?: Partial<Record<SurfaceName, boolean>>; // false switches one off; all on by default
  graphql?: { registeredDocuments?: Readonly<Record<string, string>> };
  connect?: { service?: DescService };            // the generated service descriptor; required while Connect is on
  maxRequestBodySize?: number;                    // bytes, every surface; 1 MiB by default
  requestTimeoutSeconds?: number;                 // seconds a request may take to arrive in full; more than 0 and at most 3600 (one hour); 30 by default
  http1Port?: number;                             // startService only: the HTTP/1.1 port; no HTTP/1.1 listener when left out; 0 is any free port
  http2Port?: number;                             // startService only: the HTTP/2 port (cleartext, prior knowledge); no HTTP/2 listener when left out
  listenHost?: string;                            // startService only: the address to listen on; every address by default
  logger?: { error(message, details?): void; warn(message, details?): void }; // console by default
}
```

Each surface that takes settings of its own gets its own optional key, as
`graphql` and `connect` do. `maxRequestBodySize` and `requestTimeoutSeconds`
apply to every surface alike. The JSON-RPC batch cap is not a setting: the
surface's default of 20 calls applies.

**One mode.** `mode` is read once, from the settings only (never from
`NODE_ENV` or any other environment variable), and the same value goes to
the token check and to every surface. Exactly `'development'` or `'test'`
selects that mode; anything else, a missing value or `'Development'`
included, is production. In production the token check takes only https
issuers, and the GraphQL surface runs registered documents only; it runs any
document only in development. Test mode is production in every way but the
token check's and `publicBaseUrl`'s: it allows a plain-http issuer on a loopback address, such as
jwt-tenant-auth's local issuer.

**One audience.** The token check's audience is the MCP endpoint's address,
`publicBaseUrl` + `/mcp`, the `resource` of the login discovery document. A
token for the bare origin is refused.

**The tenant header** is `Tenant-Id`, fixed. `X-Tenant-Id` is ignored.

## Two ports: HTTP/1.1 and HTTP/2

```ts
import { startService } from 'service-surfaces-host';

const service = await startService({ ...settings, http1Port: 8080, http2Port: 8081 });
// service.http1, service.http2: the Node servers (null for a listener that is off)
await service.close();                            // both listeners, then the database pool
```

`startService` prepares the service exactly as `createService` does and
listens itself. **Both listeners run in the one process**, with the same
router, the same surfaces, the same token check and the same database pool
behind each: a call is the same call whichever port it came in on.

| Setting | Listener |
| --- | --- |
| `http1Port` | HTTP/1.1, as `createService`'s server: the options under [The server](#the-server) |
| `http2Port` | HTTP/2, cleartext, by prior knowledge only (`http2.createServer`): no TLS, no HTTP/1.1 on that port, no `Upgrade`, and nothing that looks at a connection's first bytes to pick a protocol |

Either alone or both. With only `http2Port` the process serves HTTP/2 and
nothing else, which is what a platform that routes to one container port and
speaks HTTP/2 to it needs. It refuses to start (`ServiceSettingsError`) with
neither port ("nothing would be served"), with the same port for both, or
with a port that isn't a whole number from 0 to 65535. If either listener
can't take its port, the other is closed, the pool is ended and
`startService` rejects with Node's error (`EADDRINUSE`, say).
`createService` is unchanged and still returns the HTTP/1.1 server for its
caller to listen with; it refuses the two port settings and `listenHost`
rather than ignore them.

All five surfaces work on the HTTP/2 port unchanged, through Node's
compatibility request and response, and Connect also serves **native gRPC**
there (connect-node does that itself over HTTP/2). The login discovery
document, the routing and every status are the same as on HTTP/1.1.

**A refusal differs.** On HTTP/1.1 every refusal carries `Connection: close`
and the connection is destroyed once the answer is written. On HTTP/2 a
refusal is answered on its own stream, which is then reset (`NO_ERROR`,
after the whole answer, if the request is still open) so that no more of its
body is wanted; the session stays open, other callers'
streams on it are untouched, and there is no `Connection` header, which
HTTP/2 forbids. Nothing in the host or the surfaces sends a GOAWAY, starts a
grace timer or destroys a session because of a refusal. The reason: an
HTTP/1.1 connection carries one caller's requests and can only stop a body
by closing; an HTTP/2 session may carry many callers' calls at once (a proxy
in front can put everyone on one), and a stream can be ended by itself. Flow
control bounds what a well-behaved client can already have sent (one window,
64 KiB); what a misbehaving client keeps sending on a reset stream is
discarded inside Node's protocol layer, never buffered and never handed to
the service. A client that sends past the window before it is answered
breaks the protocol; what was seen is that Node closes that session by
itself if the bytes arrive before the answer has gone out, and discards
them if they arrive after (which of the two is a race, and the test accepts
either). A flood of bytes
that are read and dropped still costs network and CPU: limiting volume is
for whatever sits in front. As on HTTP/1.1, no body is read before the token
check, and `maxRequestBodySize` applies the same way (413; `429
resource_exhausted` on Connect; `grpc-status: 8` on gRPC), with the stream
ended and the operation never run.
[node-http-refusal's README](../node-http-refusal/README.md) has the
per-function detail.

**Timeouts on the HTTP/2 port.** HTTP/2 in Node has no `requestTimeout`,
`headersTimeout` or `keepAliveTimeout`. Two timeouts stand in for them, and
there are no others:

| Timeout | Value | What happens |
| --- | --- | --- |
| idle session | 30 s (`HTTP2_IDLE_SESSION_TIMEOUT_MS`), not a setting | a session with no frame either way for that long is closed gracefully: GOAWAY, and any call still open on it finishes or meets the next timeout |
| call | `requestTimeoutSeconds` (30 s by default) | a stream still open that long after it was opened is reset with `CANCEL`, whatever it was waiting for: its body, the handler, or the client to read the answer. It is logged at warn only if no answer had been started: a caller without a token is answered at once, so it can't produce log lines this way (it can still hold a refused stream open that long, by never reading the refusal) |

The call timeout is broader than on HTTP/1.1, where `requestTimeoutSeconds`
only bounds how long a request takes to arrive: on HTTP/2 it bounds the
whole call, so a handler slower than that is cut off there and not on
HTTP/1.1 (the operation itself is not stopped: its transaction runs on). It
covers the whole call because nothing else ends a stream whose client never
reads its answer.

A refusal whose answer ends with its headers (to a HEAD, say) is reset like
any other; node-http-refusal's README says how, and the discovery document
is answered through the same helper on HTTP/2.

The same timer covers one hole found on Node 26: a stream that was answered
and reset while its request was paused with part of its body unread is
never destroyed by Node. Refusals made here don't leave one (node-http-refusal
resumes the request), but Yoga and connect-node do, each on its own 413 for
a body with no stated length that passes the limit (GraphQL, Connect and
gRPC). Such a stream holds at most one flow-control window and counts
against the session's 100 until the call timeout, when the listener
destroys it; `close()` can wait that long for it too.

**Limits on the HTTP/2 port** (`HTTP2_SERVER_OPTIONS` in
`src/http2-listener.ts`; constants, not settings):

| Option | Value | Node's default | Why |
| --- | --- | --- | --- |
| `settings.maxConcurrentStreams` | 100 | unlimited | one session could otherwise hold thousands of calls open; past 100 a stream is refused (`REFUSED_STREAM`, which a client may retry) and the session kept |
| `settings.maxHeaderListSize` | 16 KiB | 64 KiB | the same cap on headers as HTTP/1.1's `maxHeaderSize`. Node enforces it only once the client has acknowledged the server's settings (64 KiB until then); a stream over it is reset with `ENHANCE_YOUR_CALM` and the session kept |
| `maxSessionMemory` | 10 MB | 10 MB | stated, not changed |
| `maxHeaderListPairs` | 128 | 128 | stated |
| `maxSessionInvalidFrames`, `maxSessionRejectedStreams` | 1000, 100 | the same | stated |
| `streamResetBurst`, `streamResetRate` | 1000, 33 | the same | stated: Node's bound on a client that opens and resets streams rapidly |

As on HTTP/1.1, the number of connections is not capped here.
`Expect: 100-continue` is handled as on HTTP/1.1: the listener routes
`checkContinue`, and a surface sends `100 Continue` only after its token
check.

**Shutdown.** `service.close()` stops both listeners, lets calls in flight
finish, then ends the pool. What it guarantees: it resolves no later than
about one `requestTimeoutSeconds` after it was called (plus up to 5 s for
the pool), and calling it again returns the same promise, so a second call
can't end the pool under the first one's calls.

| Listener | Idle connection | Call in flight | Call still open one request timeout later |
| --- | --- | --- | --- |
| HTTP/1.1 | closed at once | finishes, then its connection closes | its connection is destroyed (`closeAllConnections`). Node stops checking `requestTimeout` and `headersTimeout` once a server is closing, so nothing else would end a request a client never finishes |
| HTTP/2 | session closed at once (GOAWAY) | finishes; the session closes when its last call ends | the stream is reset by the call timeout, counted from when the stream was opened |

A call cut off this way may have run, or be running, its operation.

### Not done

- `grpc-timeout` is parsed but not enforced, and a refused compressed gRPC
  message doesn't name the accepted encodings; see
  [connect-surface's README](../connect-surface/README.md).
- The MCP SDK's Node adapter sets `Connection: close` on its own 413 (a body
  with no stated length that passes the limit). On HTTP/2 Node drops the
  header and prints one `UnsupportedWarning` per process. Nothing fails; the
  header is the adapter's, not this code's.
- No gRPC health service (`grpc.health.v1`).

### Not verified

- **A platform's HTTP/2-only mode.** Nothing was deployed. On Cloud Run with
  end-to-end HTTP/2 the container must speak cleartext HTTP/2, which
  `http2Port` alone does. Its docs say HTTP probes use HTTP/1, so in that
  mode there is no HTTP liveness probe: the default TCP startup probe works,
  and a liveness probe would need the gRPC health protocol, which isn't
  served ([health checks](https://docs.cloud.google.com/run/docs/configuring/healthchecks),
  [HTTP/2](https://docs.cloud.google.com/run/docs/configuring/http2); read,
  not tested). Whether its front end puts several callers on one session,
  and what it does when a stream is reset after an answer, is not known.
- **Clients other than Node's.** Every HTTP/2 test uses Node's `http2`
  client, or frames written by hand for what Node's client won't do; gRPC
  calls are framed by hand too. grpc-go, grpc-java, grpcurl, curl
  `--http2-prior-knowledge` and connect-node's own gRPC client were not run
  against it here. One thing seen in Node's client: it goes on counting the
  unsent body of a refused call against its own `maxSessionMemory` (10 MB),
  and fails its next call on that session itself once refused bodies add up
  to that, whatever the server did; the tests raise the client's limit.
- Everything ran on loopback, on one machine, on Node 26. Long-running load
  and memory under a sustained flood were not measured beyond one 256 MiB
  burst.

## The surfaces and their addresses

Every surface is on by default. `surfaces: { <name>: false }` switches one
off for the service: nothing is mounted for it, so its addresses answer
exactly like a path no surface serves (401 without a token, 404 with one),
and the runner is still built, so its checks still stop a broken service.

| Surface | Name | Address | Routed by |
| --- | --- | --- | --- |
| GraphQL | `graphql` | `/graphql` | exact path |
| Connect | `connect` | `/<package>.<Service>/<Method>`, such as `/media_wishlist.v1.MediaWishlistService/AddItem` | prefix `/<package>.<Service>/` |
| MCP | `mcp` | `/mcp` (and the login discovery document at `/.well-known/oauth-protected-resource/mcp`) | exact path |
| REST | `rest` | `/api/<operation>`, and the OpenAPI document at `/api/openapi.json` | prefix `/api/` |
| JSON-RPC | `jsonrpc` | `/jsonrpc` | exact path |

Connect and REST get every path under their prefix, known or not, because
each checks the token before it looks the method or route up: a caller
without a token gets the same 401 for `/api/addItem` and `/api/nothing`, so
it can't learn which operations exist. Each surface's own README says what
it answers. Each surface gives the router its own mount, a `path` or a
`pathPrefix` with its `handle`, and the router sends it nothing else: GraphQL,
MCP and JSON-RPC don't check the path themselves. The router refuses to start
(`TypeError`) if two mounts would claim the same path.

Switching MCP off also stops the login discovery document being served.

## The Connect descriptor

Connect needs the service's protobuf contract, written from the schema at
build time by connect-surface's generator and turned into code by `buf
generate`, as [connect-surface's README](../connect-surface/README.md)
("Writing the contract") describes. Commit the `.proto`, its lock file and
the generated code, and hand the host the generated service descriptor:

```ts
import { MediaWishlistService } from './gen/media_wishlist_pb.js';
await createService({ ...settings, connect: { service: MediaWishlistService } });
```

The service needs `@bufbuild/protobuf` (2.17.0), which the generated code
imports. With Connect on and no descriptor, `createService` refuses to start
(`ServiceSettingsError`, naming `connect.service` and the switch); a service
that doesn't want Connect switches it off with `surfaces: { connect: false }`
and needs none. A descriptor that no longer matches the schema stops the
service too (connect-surface's `TypeError`): write the contract again.

`test/fixtures/media-wishlist` does this for the tests: `npm run
contract:fixture` writes its `proto/` and `gen/` again after a schema change.

## Refusing to start

`createService` rejects, and nothing listens, when:

- the plain settings can't be served (`ServiceSettingsError`, every problem
  listed): a bad service name, body limit, request timeout or port (for `startService`, also no port at all, or one port for both), an unknown surface name, a
  `publicBaseUrl` that isn't an https origin (outside development and test),
  an `authenticate` setting (the host builds the one token check itself), or
  a setting the host sets itself or that is set once for the service:
  `tokenCheck.audience`, `tokenCheck.mode`, `tokenCheck.tenantHeader`,
  `graphql.mode`; or Connect on with no `connect.service`;
- `createTokenCheck` refuses the token check settings (`TypeError`);
- the command runner refuses the service (`ServiceDefinitionError`): the
  operations and handlers don't match one to one (every mismatch named), an
  operation has an argument named `idempotencyKey` or `tenant`, the
  idempotency key table is missing (include the re-exported
  `IDEMPOTENCY_KEY_TABLE_SQL` in the service's migration; see the runner's
  README), and the rest of the runner's checks. The runner is built whichever surfaces are
  off, so these stop the service even with every surface off;
- the tenant wall check fails (`TenantWallError`): a tenant table that
  isn't walled off, or a login that could see past the wall;
- a surface refuses its options (`TypeError`): a registered GraphQL
  document that isn't valid, runs more than one operation or selects more
  of a linked entity than its ID, a Connect descriptor that doesn't match the
  schema, an argument REST or MCP can't describe as JSON Schema.

Any pool it opened is ended first.

## What the router does

It only routes, and never reads a body:

| Request | Answer |
| --- | --- |
| a surface's address (table above), with that surface on | the surface, which checks the token before reading the body |
| GET or HEAD `/.well-known/oauth-protected-resource/mcp`, with MCP on | the login discovery document, without a token |
| anything else (another path or method, a surface switched off, `*`), without a valid token | 401, `WWW-Authenticate: Bearer`, `{"message":"A valid bearer token is required."}` |
| the same with a valid token | 404, empty (405 with `Allow: GET, HEAD` for another method at the discovery path) |

So only the login discovery document is served without a token; every other
request is refused, by its surface or by the router, the same within each
whatever it names. The router checks the token
itself (with the one token check) only for requests no surface serves; the
token check's other refusals are 403 or 400 with its message, and a fault of
the token check itself a masked 500. Every one of these answers carries
`Connection: close`.

Paths are compared exactly and case-sensitively (a prefix by its exact
leading characters), after cutting the query string and nothing else:
nothing is decoded or normalised. So `/graphql/`,
`/graphql/x`, `/GRAPHQL`, `/%67raphql`, `//graphql`, `/./graphql`,
`/x/../graphql` and `/graphql;a=b` are served by no surface. Nor is a
target that isn't origin-form (an absolute `http://host/graphql`, or `*`).
`test/unit/router.test.ts` lists every case tested.

**The login discovery document** is OAuth 2.0 Protected Resource Metadata
([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728.html)) for the MCP
endpoint. RFC 9728 section 3.1 puts the well-known segment between the
host and the resource's path, hence its path. It is the only thing served
without a token:

```json
{
  "resource": "https://wishlist.example.org/mcp",
  "authorization_servers": ["https://example.eu.auth0.com/"],
  "scopes_supported": ["media-wishlist:read", "media-wishlist:write"],
  "bearer_methods_supported": ["header"]
}
```

`authorization_servers` is the token check's `trustedIssuers`, as given.
The MCP surface's 401 and 403 challenges point at the document's absolute
address at `publicBaseUrl` (`resource_metadata="https://wishlist.example.org/.well-known/oauth-protected-resource/mcp"`),
whatever the request's host or forwarded headers say.

## Failures outside an operation

- A surface's handler that throws or rejects before answering: a 500 with
  `{"message":"Unexpected error."}` and `Connection: close`; the cause goes
  to the log with the method and path (never the query string). If it
  fails after its headers went out, the connection is dropped.
- A request Node's parser refuses (malformed, a header over 16 KiB, both
  `Content-Length` and `Transfer-Encoding`, a timeout): a bare 400, 431 or
  408 with no body, logged by its error code; the raw packet, which can hold
  a token, is never logged.
- The token check throwing, for a request no surface serves: a masked 500,
  logged at error with the cause. A token naming a trusted issuer and a key
  that can't be fetched (jwt-tenant-auth's `IssuerKeysUnavailableError`) is
  logged at warn instead, without a stack, at most once every 30 seconds,
  since anyone can forge one; this uses jwt-tenant-auth's
  `logAuthenticateFailure`, so the router and every surface share the
  one limit.
- Request and response stream errors are logged rather than left to crash
  the process.

## The server

- **Limits** (`SERVER_OPTIONS` in `src/create-service.ts`), set where Node's
  defaults leave things open or let a process-wide flag change them:

  | Option | Value | Node's default | Why |
  | --- | --- | --- | --- |
  | `requestTimeout` | 30 s, or `requestTimeoutSeconds` | 300 s | a caller with a valid token can't hold a body open for minutes |
  | `headersTimeout` | 10 s | the smaller of 60 s and `requestTimeout` | headers come before any token check; a connection that trickles them only holds a socket |
  | `connectionsCheckingInterval` | 1 s | 30 s | how often Node looks for connections past those timeouts (never more than `requestTimeout`, so a short `requestTimeoutSeconds` is honoured promptly; `headersTimeout` is likewise capped at it, as Node requires); at 30 s a request could outlive `requestTimeout` by up to 30 s |
  | `keepAliveTimeout` | 5 s | 5 s | stated, not changed |
  | `maxHeaderSize` | 16 KiB | 16 KiB, or `--max-http-header-size` | stated, so the flag can't raise it |
  | `insecureHTTPParser` | false | false, or `--insecure-http-parser` | stated, so the flag can't turn on lenient parsing |

  Left as Node has them: `maxRequestsPerSocket` (unlimited: a connection
  without a valid token ends at its first refusal, so only callers with one
  keep a connection going) and `server.maxConnections` (unset: a cap on
  connections belongs in front of the service).
- **`Expect: 100-continue`:** Node answers `100 Continue` before any
  handler runs unless the server listens for `checkContinue`, which invites
  a caller without a token to send its body. The host listens and routes
  the request as usual. Each surface sends `100 Continue` after its token
  check and its checks of the headers; the router never sends one. A refused request gets its
  answer and no `100 Continue`.
- **After a refusal** (any answer with `Connection: close`) the connection
  is destroyed as soon as the answer is flushed, by the host and the surface
  alike; nothing more is read. A client still uploading may see a reset
  instead of the answer. A request pipelined behind a refused one is never
  routed, and pipelined requests are routed one at a time, in order; at most
  8 may wait behind one not yet answered (one whose token check is still
  running, say), and one more drops the connection at once. The host and
  every surface do this with [node-http-refusal](../node-http-refusal);
  details there and in [graphql-surface's README](../graphql-surface/README.md)
  ("The connection after a refusal", "Pipelining").
- Closing the server ends the database pool.

These are the HTTP/1.1 listener's. The HTTP/2 listener's timeouts, limits
and refusals are under [Two ports](#two-ports-http11-and-http2).

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`), so every surface (Yoga under graphql-surface included) and the command runner
share one copy of `graphql` (`npm ls graphql` shows one). npm doesn't
refresh a copy when only its files change, so after rebuilding
`pg-tenant-guard`, `graphql-command-runner`, `jwt-tenant-auth`,
`node-http-refusal`, `graphql-input-json-schema` or any surface, run
`npm run refresh-siblings`. `npm test` refuses to run against stale copies.
The contract generator (`@wundergraph/protographic`), `buf` and
`protoc-gen-es` are dev dependencies, for `npm run contract:fixture` only.

The tests serve media-wishlist-service from its spec (copied into
`test/fixtures/media-wishlist`: `schema.graphql`, `framework.graphql`,
`entities/item.yaml`; refresh them by hand when the spec changes) with a
hand-written item table (`item.sql`) and real handlers for its six
operations, and its generated Connect contract (`proto/`, `gen/`).
`test/db/surfaces.db.test.ts` calls the same query and mutation over all
five surfaces and checks the host's part in each surface's refusals.
`test/db/links.db.test.ts` serves a second, table-less fixture
(`test/fixtures/library`: a book linked to shelves) to check what a link
gives.
`test/db/http2.db.test.ts` does the same on `startService`'s HTTP/2 listener
(Node's `http2` client; native gRPC as hand-framed protobuf messages; a
client that writes frames by hand for the floods), with both listeners
together, either alone, the two timeouts and the startup refusals. Tokens come from jwt-tenant-auth's local issuer. The production
tests give it an https name (`test/support/https-issuer.ts`): its tokens
carry that issuer, and a stand-in `fetch` for the token check answers the
https key URL from the local issuer; keys and signatures are real. One embedded
PostgreSQL 18 cluster runs per test run (needs Node 24 or later for
`--test-global-setup`) and is stopped with `pg_ctl` at the end.

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/surfaces.md`: "The host", "One execution path", "Error codes"
- `framework/how-it-works/auth.md`: "One function, each adapter's own hook"
- `framework/how-it-works/deployment.md`

Spike results it builds on: `C:\agents\solutions\framework-runtime\SPIKES.md`,
"Reject before parsing" and "The limits". The plan is
`C:\agents\solutions\framework-runtime\spec\solution-spec.yaml`, component
`service-surfaces-host`.
