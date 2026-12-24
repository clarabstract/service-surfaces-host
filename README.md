# service-surfaces-host

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in unattended sessions from a brief; no human has read the code. It has
> tests through real HTTP and raw sockets, with real tokens, against a real
> PostgreSQL 18, but treat it as unaudited: a routing or setup mistake here
> can serve operations without a token check. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

Starts a service as one Node process from its GraphQL schema, its entity
specs, one handler per operation and its settings. It builds the Postgres
pool, the [command runner](../graphql-command-runner), the
[token check](../jwt-tenant-auth) and each surface that is switched on
([GraphQL](../graphql-surface), [REST](../rest-surface),
[JSON-RPC](../jsonrpc-surface), [Connect](../connect-surface),
[MCP](../mcp-tools-surface)) and the [admin UI](../admin-ui-surface), and serves
them on an HTTP/1.1 port, an HTTP/2 port or both. It runs no operation and
serves no surface itself: it routes, and holds calls to its own limits. A
service depends on this package alone.

## Usage

The service's package exports the service, and importing it starts nothing:

```ts
// index.ts, the package's main entry
import { type HostedService } from 'service-surfaces-host';
import { WishlistService } from './gen/wishlist_pb.js';

export const service: HostedService = {
  name: 'media-wishlist',
  schema,                    // GraphQL SDL text
  entitySpecs,               // the entity specs' YAML texts
  documents,                 // the GraphQL documents callers may run, by ID
  connectService: WishlistService,
  handlers,                  // one per query and mutation
};
```

A start file, separate from it, runs it:

```ts
import { settingsFromEnvironment, startService } from 'service-surfaces-host';
import { service } from './index.ts';

await startService(service, settingsFromEnvironment(process.env));
```

A deployment setup finds out what the service needs without starting it:

```ts
import { describeDeployment } from 'service-surfaces-host';

console.log(JSON.stringify(describeDeployment(service)));
```

The types' comments (`src/types.ts`) say what each field means and what each
function promises.

## Settings

| Setting | Variable | Default |
| --- | --- | --- |
| `databaseUrl` | `DATABASE_URL` | required |
| `directDatabaseUrl` | `DIRECT_DATABASE_URL` | required |
| `publicAddress` | `PUBLIC_ADDRESS` | required |
| `trustedIssuers` | `TRUSTED_ISSUERS` (a JSON list) | required |
| `signInApp` | `SIGN_IN_APP` (a JSON object) | required in production while the admin UI is on |
| `http1Port` | `HTTP1_PORT`, or `PORT` if neither port has a variable | not served |
| `http2Port` | `HTTP2_PORT` | not served |
| `maxRequestBodyBytes` | `MAX_REQUEST_BODY_BYTES` | 1 MiB |
| `requestTimeoutSeconds` | `REQUEST_TIMEOUT_SECONDS` | 30 |
| `mode` | none: set it in code | production |
| `logger` | none: set it in code | the console |

A setting that can't be used stops `startService` with a
`ServiceConfigurationError` that names every problem at once and repeats no
value.

**Database URLs.** Each has to give `sslmode` exactly once, and one host. No
other parameter is taken but `channel_binding` and `application_name`. In
production `sslmode` has to be `verify-full`, unless the host is a loopback
IP address (`localhost` isn't one). A provider's URL that says
`sslmode=require` has to be changed.

The pool checks the server's certificate against the authorities bundled with
Node and no others. The direct connection is opened by the command runner,
which takes a URL and so uses Node's defaults. So in production, with a
direct host that isn't a loopback address, the service refuses to start while
`NODE_EXTRA_CA_CERTS`, `--use-system-ca`, `--use-openssl-ca` or the like changes
the authorities it trusts, or
`NODE_TLS_REJECT_UNAUTHORIZED=0` turns the check off.

For the same reason the driver still reads some variables for the direct
connection, though not for the pool: `PGPASSWORD` or a password file when the
URL has no password, `PGTARGETSESSIONATTRS`, `PGSSLNEGOTIATION` and its tuning
ones. Leave them unset. The pool prepares no named statements, so that any
pooler can sit in front of the database, and connects only to a primary
server, never a standby.

**The database.** The login has to own no tables, and may not be allowed to
create temporary tables (`REVOKE TEMPORARY ON DATABASE ... FROM PUBLIC`).
Create the runner's table with the re-exported `IDEMPOTENCY_KEY_TABLE_SQL` and
grant the login SELECT, INSERT and UPDATE on it. Give the login a
`statement_timeout` as well (see the runner's README).

## The admin UI

On by default at `/admin`: a page with a form for every operation the signed-in
person may run. The page's files are [graphql-admin-ui](../graphql-admin-ui)'s
and come with this package. It runs everything over GraphQL, so it is off
wherever GraphQL is off. `adminUi: false` in the service switches it off alone.

In production it needs `signInApp`, a public app (no secret) at one of the
`trustedIssuers`, and the service doesn't start without it:

```
SIGN_IN_APP={"issuer":"https://example.eu.auth0.com/","clientId":"abc123"}
```

The app may send people back to `<public address>/admin/` and nowhere else.
`describeDeployment` says so in `adminUi`. In development and test mode the app
can be left out, and the page takes a token pasted in.

While it is on, GraphQL has one more document for each operation, under an ID
that starts with `admin-ui:`. A service with a document of its own under such
an ID doesn't start.

## What is served

| Path | By |
| --- | --- |
| `/graphql` | GraphQL |
| `/api/...` | REST |
| `/jsonrpc` | JSON-RPC |
| `/<package>.<Service>/...` | Connect, gRPC-Web and native gRPC (HTTP/2 only) |
| `/mcp` | MCP |
| `/admin`, `/admin/...` | the admin UI: its page and how to sign in without a token, the rest with one |
| GET or HEAD `/.well-known/oauth-protected-resource/mcp` | the host: the login discovery document ([RFC 9728](https://www.rfc-editor.org/rfc/rfc9728.html)), without a token |

Paths are compared exactly as sent, after the query string is cut off. Any
other path or method gets 401 without a valid token and an empty 404 with
one, so nobody without a token learns what exists. A surface that is switched
off (`surfaces: { rest: false }`) is one of those.

Both ports are plain HTTP. In production the service listens on every address
and needs a TLS front end that is the only way to reach it. In development
and test mode it listens on 127.0.0.1.

## Limits

| | HTTP/1.1 | HTTP/2 |
| --- | --- | --- |
| Line and headers over 16 KiB | 431 | the call is reset (counted decoded, 32 bytes more a field) |
| Headers later than 10 s | 408 | the connection is closed, for its first call only |
| Request not whole in `requestTimeoutSeconds` | 408 | the call is reset |
| Call open 60 s past that | | the call is reset |
| Answer not taken 5 s after a token was refused | | the call is reset |
| Admin page file not taken in 60 s | the connection is closed | the call is reset |
| Malformed | 400 | Node ends the connection |
| Nothing asked for after an answer | closed after 5 s | closed after 30 s with no call open |
| At once on one connection | one runs, 8 wait, a ninth closes it | 100 calls, one more is refused as retryable |
| Resets by the client | | 1000 in a burst, then 33 a second |

One process sends at most 64 MiB of the admin page's files in each 10 minutes.
After that a GET of one gets 503 with `Retry-After: 600` until the next 10
minutes, and everything else goes on.

HTTP/1.1 answers here are bare, and the connection closes. Nothing caps the
number of connections: that belongs in front of the service.

A request's body isn't read, and no `100 Continue` is sent, before a surface
has accepted its token. A refused HTTP/1.1 request closes its connection
without waiting for the body, so a client still sending may see a reset
instead of the answer. Two `Authorization` headers count as no token.

## Stopping and failing

`close()`, or SIGTERM, takes no more calls, lets those in flight finish for 6
seconds, cuts off the rest and ends the pool, all within 8 seconds.

An error that escapes everything else (a promise a handler never awaited) is
logged, closes the service the same way and ends the process with exit code
1. While the service runs it handles `uncaughtException` and
`unhandledRejection` for the whole process, so run one service per process.

## Logging

Everything goes through one logger, cleaned first: JWTs, what follows the
word `Bearer`, and database URLs are taken out. The host and the runner log a
failure by type, code and stack, never by message, since a message can hold a
stored value. A surface may log an error's message.
What a dependency writes straight to the console isn't cleaned.

The cleaning rules are a second copy of jwt-tenant-auth's and the failure
record a second copy of the runner's, because neither package exports its
own. Tests hold each copy to the original
(`test/unit/clean-logger.test.ts`, `test/db/failures.db.test.ts`).

## The Connect descriptor

`connectService` comes from the schema at build time:

```
connect-surface-contract --name media-wishlist --schema schema.graphql \
  --entity-spec entities/item.yaml --package media_wishlist.v1 \
  --service MediaWishlistService --out proto/media_wishlist.proto
buf generate
```

Keep the `.lock.json` it writes next to the proto file: it holds the field
numbers. A service that doesn't want this switches Connect off.

## Not done

- `grpc-timeout` isn't enforced: a call runs past its client's deadline.
- A refused compressed gRPC message doesn't say which encodings are taken.
- No health check is served, over HTTP or as gRPC's `grpc.health.v1`: probe the
  port over TCP.
- A database operation isn't cancelled when its call is cut off. It may still
  commit, and its connection lives until the statement ends.
- Over HTTP/2 only a connection's first header block has to arrive in 10
  seconds. Node doesn't say when a later one starts, so one can dangle while
  another call keeps the connection open, and holds up to 64 KiB.

- An answer counts as taken over HTTP/1.1 once the operating system has it,
  which can be before the client does. Its connection is then an idle one.

## Not verified

- A database with TLS, in the tests: they check the certificate settings given
  to the driver, not a connection to a server with a bad certificate.
- A deployment: Cloud Run, a pooler, a real issuer.
- Any HTTP/2 client but Node's own and a hand-written one, and any gRPC
  client library.
- A real SIGTERM: Windows, where the tests run, can't send one to handle, so
  they emit the event.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`), so that the surfaces and the runner share one copy of `graphql`.
(graphql-admin-ui brings one of its own, which is only used in the browser, and
the other libraries its page is built from: nothing here loads them.) npm doesn't
refresh a copy when only its files change: run `npm run refresh-siblings`
after rebuilding one. `npm test` refuses to run against stale copies.

The database tests start one embedded PostgreSQL 18 for the whole run (which
needs Node 24 or later) and serve `test/fixtures/media-wishlist`, a service
with six operations, and `test/fixtures/library`, one with links between
entities. Tokens come from jwt-tenant-auth's local issuer; the production
tests give it an https name, with a stand-in `fetch` for its keys. After
changing the fixture's schema, run `npm run contract:fixture`.
