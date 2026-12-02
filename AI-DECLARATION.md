---
version: "0.1.2"
level: auto
processes:
  design: copilot
  implementation: auto
  testing: auto
  documentation: auto
---

This format is based on [AI-DECLARATION.md](https://ai-declaration.md/en/0.1.2).

## Notes

- Written by Claude (Opus 5.5), an AI coding agent, in unattended sessions from a brief. The design came from the owner's design notes, approved solution plan and spike results; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests of the router behind a real Node server (every path-matching case in `test/unit/router.test.ts`, a surface that throws or rejects, the discovery document's methods and body handling) and of the settings checks; and tests through real HTTP, raw sockets included, against a real PostgreSQL 18.7 (embedded-postgres), with real tokens from jwt-tenant-auth's local issuer, serving media-wishlist-service's six operations: two households kept apart through every operation, the tenant header, several tenants with no default, role and scope refusals, expired / wrong-audience / untrusted-issuer tokens refused before any body byte is read, `Expect: 100-continue` without a token, production and development modes, 413, the discovery document, switched-off surfaces, masking of a database error and of a failing token check, malformed requests, refusals to start, 100 concurrent callers, and closing the pool. A second round, from a revised plan and two security reviews, added tests for one mode from the settings (never NODE_ENV), the MCP endpoint's address as the audience, `Tenant-Id` only, every request but the discovery document refused as unauthenticated without a token (unknown paths, the explorer, CORS preflight), requests pipelined behind a refusal, refusals delivered to clients that send a small body with their headers, the connection closing as soon as a refusal is written, and no `100 Continue` for a refused request (a bounded discard after a refusal, added in that round, was later removed with its tests). Production-mode tests use the local issuer under an https name, with a stand-in `fetch` for its keys. A third round mounted Connect, MCP, REST and JSON-RPC and added tests that start one service on all five surfaces and call the same query and mutation over each with a real token, refuse a tokenless request on each (a known and an unknown name within a surface answered byte for byte alike) and on an unknown path, refuse a body over the limit on each from its stated length without reading it, send no `100 Continue` without a token and send it with one on each, check the MCP challenge and the discovery document point at each other, switch each surface off in turn, refuse to start with Connect on and no descriptor, and route by prefix (unit tests). The fixture's Connect contract was generated with connect-surface's generator and buf.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no HTTP/2 (so no native gRPC on Connect), and the host's tests check only its own part in each surface's behaviour (each surface's README and tests cover the rest). MCP is called only on the 2026-07-28 revision here, and Connect only with Connect-protocol JSON. A surface handler that throws is only tested with stand-in surfaces, since the real GraphQL surface doesn't throw.
