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

- Written by Claude (Opus 5.5), an AI coding agent, in one unattended session from a brief. The design came from the owner's design notes, solution plan and spike results; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests of the token-check and body-limit plugins on a bare Yoga; and tests through real HTTP, raw sockets included, against a real PostgreSQL 18.7 (embedded-postgres) serving media-wishlist-service's `addItem`: the tenant wall between two households, concurrent requests, role and scope refusals, 401 before any body byte is read (stated length and chunked), 413 by stated length and while streaming, multipart and GET mutations refused, masking of database errors, 404 routing, and refusing to start on a handler mismatch or an untrusted database.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no HTTP/2, and no real token verification (the tests inject their own `authenticate`).
