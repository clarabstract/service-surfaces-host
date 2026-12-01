# service-surfaces-host

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from a brief; no human has read the code. It has
> tests through real HTTP and raw sockets, with real tokens, against a real
> PostgreSQL 18, but treat it as unaudited: a routing or setup mistake here
> can serve operations without a token check. Only the GraphQL surface is
> built. Details in [AI-DECLARATION.md](AI-DECLARATION.md).

Starts a service as one Node HTTP process from its GraphQL schema, its
handlers and its settings. It builds the Postgres pool, the
[command runner](../graphql-command-runner), the
[token check](../jwt-tenant-auth) and each surface that is switched on, and
returns a Node `http.Server` whose request listener only routes. It runs no
operations, serves no surface and verifies no tokens itself.

A service depends on this package alone: it re-exports what a handler needs
(`Handler`, `HandlerContext`, `declaredError`, `newId`, `newWireId`,
`encodeId`, `decodeId`, `Caller`, `Logger`) and the settings types.

## Usage

```ts
import { createService } from 'service-surfaces-host';

const server = await createService({
  serviceName: 'media-wishlist',                  // scopes: media-wishlist:read, media-wishlist:write
  schemaFiles: ['spec/schema.graphql', 'spec/framework.graphql'],
  handlers,                                       // exactly one per query and mutation
  database: { url: process.env.DATABASE_URL, max: 5 }, // the service's own login, which owns no tables
  tokenCheck: {                                   // handed to jwt-tenant-auth's createTokenCheck
    audience: 'https://wishlist.example.org',
    trustedIssuers: [{ issuer: 'https://example.eu.auth0.com/', keysUrl: 'https://example.eu.auth0.com/.well-known/jwks.json', claims: { provider: 'auth0', namespace: 'https://example.org/' } }],
  },
  publicBaseUrl: 'https://wishlist.example.org',
  graphql: { registeredDocuments },               // mode: 'production' unless told otherwise
});
server.listen(8080);
```

## Settings

```ts
type SurfaceName = 'graphql' | 'connect' | 'mcp' | 'rest' | 'jsonrpc';

interface ServiceSettings {
  serviceName: string;
  schemaFiles: readonly string[];
  handlers: Readonly<Record<string, Handler>>;
  database: string | (postgres.Options & { url?: string });
  databaseSchemas?: readonly string[];            // what the wall check covers; every non-system schema by default
  tokenCheck: TokenCheckSettings;                 // audience, trustedIssuers, tenantHeader (default X-Tenant-Id)
  publicBaseUrl: string;                          // an origin: https, or http on loopback only; no path
  surfaces?: Partial<Record<SurfaceName, boolean>>; // false switches one off; all on by default
  graphql?: { mode?: 'production' | 'development'; registeredDocuments?: Readonly<Record<string, string>> };
  maxRequestBodySize?: number;                    // bytes, every surface; 1 MiB by default
  logger?: { error(message, details?): void; warn(message, details?): void }; // console by default
}
```

Each surface that takes settings of its own gets its own optional key, as
`graphql` does.

**Surfaces not built yet:** `connect`, `mcp`, `rest` and `jsonrpc`. Their
switches are accepted and are on by default, but nothing is mounted for
them: their paths answer 404, and `createService` logs a warning naming
each one that is on. Only `graphql` is served.

## Refusing to start

`createService` rejects, and nothing listens, when:

- the plain settings can't be served (`ServiceSettingsError`, every problem
  listed): a bad service name or body limit, an unknown surface name, a
  `publicBaseUrl` that isn't an https origin, or an `authenticate` setting
  (the host builds the one token check itself);
- `createTokenCheck` refuses the token check settings (`TypeError`);
- the command runner refuses the service (`ServiceDefinitionError`): the
  operations and handlers don't match one to one (every mismatch named), an
  operation has an argument named `idempotencyKey` or `tenant`, and the
  rest of the runner's checks. The runner is built whichever surfaces are
  off, so these stop the service even with every surface off;
- the tenant wall check fails (`TenantWallError`): a tenant table that
  isn't walled off, or a login that could see past the wall;
- the GraphQL surface refuses its settings (`TypeError`), such as a
  registered document that isn't valid.

Any pool it opened is ended first.

## What the router does

It only routes, and never reads a body:

| Request target's path | Answer |
| --- | --- |
| `/graphql`, with GraphQL on | the GraphQL surface (`graphql-surface`), which checks the token before reading the body |
| `/.well-known/oauth-protected-resource/mcp`, with MCP on | the login discovery document, without a token (GET and HEAD; 405 otherwise) |
| anything else, or a surface switched off | 404, empty, `Connection: close` |

Paths are compared exactly and case-sensitively, after cutting the query
string and nothing else: nothing is decoded or normalised. So `/graphql/`,
`/graphql/x`, `/GRAPHQL`, `/%67raphql`, `//graphql`, `/./graphql`,
`/x/../graphql` and `/graphql;a=b` are 404. A target that isn't
origin-form (an absolute `http://host/graphql`, or `*`) is 404 too.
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
The MCP surface itself, and its 401 challenge pointing here, aren't built
yet, so for now the document names an endpoint that answers 404.

## Failures outside an operation

- A surface's handler that throws or rejects before answering: a 500 with
  `{"message":"Unexpected error."}` and `Connection: close`; the cause goes
  to the log with the method and path (never the query string). If it
  fails after its headers went out, the connection is dropped.
- A request Node's parser refuses (malformed, a header over 16 KiB, both
  `Content-Length` and `Transfer-Encoding`, a timeout): a bare 400, 431 or
  408 with no body, logged by its error code; the raw packet, which can hold
  a token, is never logged.
- Request and response stream errors are logged rather than left to crash
  the process.

## The server

- `requestTimeout` is 30 s (Node's default is 300 s), so a caller with a
  valid token can't hold a body open for minutes.
- **`Expect: 100-continue`:** Node answers `100 Continue` before any
  handler runs unless the server listens for `checkContinue`, which invites
  a caller without a token to send its body. The host listens, routes the
  request as usual, and sends `100 Continue` only when something starts
  reading the body, which the GraphQL surface does only after its token
  check. A tokenless request gets its 401 and no `100 Continue`.
- Closing the server ends the database pool.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`), so `graphql-surface` (and Yoga under it) and the command runner
share one copy of `graphql` (`npm ls graphql` shows one). npm doesn't
refresh a copy when only its files change, so after rebuilding
`pg-tenant-guard`, `graphql-command-runner`, `jwt-tenant-auth` or
`graphql-surface`, run `npm run refresh-siblings`. `npm test` refuses to run
against stale copies.

The tests serve media-wishlist-service from its spec (copied into
`test/fixtures/media-wishlist`: `schema.graphql`, `framework.graphql`,
`entities/item.yaml`; refresh them by hand when the spec changes) with a
hand-written item table (`item.sql`) and real handlers for its six
operations. Tokens come from jwt-tenant-auth's local issuer. One embedded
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
