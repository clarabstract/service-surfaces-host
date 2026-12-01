# graphql-service-host

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed.** Written by Claude, an AI coding agent,
> in one unattended session from a brief; no human has read the code. It has
> tests through real HTTP against a real PostgreSQL 18, but treat it as
> unaudited, and don't deploy it: it runs any GraphQL document, because
> production mode (registered documents only) isn't built. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

Serves a service's GraphQL schema and handlers as one Node HTTP process:
Node's own `http` server, a dispatch that only routes, GraphQL on
[GraphQL Yoga 6](https://the-guild.dev/graphql/yoga-server), and the token
check before any body is read. Operations run through
[graphql-command-runner](../graphql-command-runner).

## Usage

```ts
import { createService } from 'graphql-service-host';

const server = await createService({
  serviceName: 'media-wishlist',
  schemaFiles: ['spec/schema.graphql', 'spec/framework.graphql'],
  handlers, // one per query and mutation
  database: { url: process.env.DATABASE_URL, max: 5 }, // the service's own login
  authenticate: async (headers) => caller ?? undefined, // injected; the host verifies nothing itself
  maxRequestBodySize: 1024 * 1024, // the default
});
server.listen(8080);
```

`createService` rejects, and nothing listens, when handlers and operations
don't match one to one or the database login could see past the tenant
wall. Closing the server ends the database pool.

## What it serves

- `/graphql` goes to Yoga. Every other path is a 404 with `Connection: close`.
- **The token check** is a Yoga `onRequest` plugin, which runs before Yoga
  reads the body. Without a caller it answers 401 with
  `WWW-Authenticate: Bearer` and `Connection: close`, so Node doesn't read
  the rest of the body either. With one, it puts the caller on Yoga's
  per-request server context, which Yoga merges into the GraphQL context.
  If `authenticate` throws, the answer is a masked 500 and the cause is logged.
- **Body limit:** 1 MiB by default. A stated length over it gets 413 before
  any body is read; a chunked body gets 413 once it crosses it. Both close
  the connection. This replaces Yoga's own limiter, which drops the
  connection without an answer on a chunked body (see
  `src/body-limit-plugin.ts`). Multipart is off.
- Yoga runs with GraphiQL, the landing page, CORS and batching off, and
  error masking on even in development. Node's `requestTimeout` is 30 s.

Not built yet: every surface but GraphQL, production mode, the login
discovery document, and switching a surface off.

## Tests

```
npm install
npm test        # checks the sibling copies, builds, type-checks, runs every test
npm run test:unit
```

The siblings are installed as copies, not symlinks (`install-links=true` in
`.npmrc`), so Yoga and the runner share one copy of `graphql`; with
symlinks the runner's schema comes from another copy and Yoga rejects it.
npm doesn't refresh a copy when only its files change, so after rebuilding
`pg-tenant-guard` or `graphql-command-runner`, run `npm run refresh-siblings`.
`npm test` refuses to run against stale copies.

The tests serve media-wishlist-service's `schema.graphql` and
`framework.graphql` (copied into `test/fixtures/media-wishlist`) with a
hand-written item table. `addItem` is the one real handler; the others are
`notBuilt()` stand-ins. They start one embedded PostgreSQL 18 cluster per
run and need Node 24 or later for `--test-global-setup`.

## Design notes

In the ideas vault (`C:\agents\ideas`):

- `framework/how-it-works/surfaces.md`: "GraphQL server", "The host", "One execution path", "Error codes"
- `framework/how-it-works/auth.md`: "One function, each adapter's own hook"
- `framework/how-it-works/deployment.md`

Spike results it builds on: `C:\agents\packages\runtime-spikes\body-and-auth\FINDINGS.md`.
The plan is `C:\agents\solutions\framework-runtime\spec\solution-spec.draft.yaml`,
component `graphql-service-host`.
