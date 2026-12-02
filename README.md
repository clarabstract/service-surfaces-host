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
request listener only routes. It runs no operations, serves no surface and
verifies no tokens itself.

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
  listed): a bad service name, body limit or request timeout, an unknown surface name, a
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
  document that isn't valid, a Connect descriptor that doesn't match the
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
five surfaces and checks the host's part in each surface's refusals. Tokens come from jwt-tenant-auth's local issuer. The production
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
