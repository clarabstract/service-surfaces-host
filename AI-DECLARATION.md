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

- Written by Claude, an AI coding agent, in unattended sessions from briefs. The public API is a contract its owner read and approved; the code, tests and documentation are Claude's. Nobody has reviewed the code.
- What checks exist: unit tests of the settings, the log cleaning, the router and both ports' limits, and tests through real HTTP, raw sockets and hand-written HTTP/2 frames included, against a real PostgreSQL 18 (embedded-postgres), with real tokens from jwt-tenant-auth's local issuer. They cover the same query and mutation on all five surfaces over both protocols, tenants kept apart, tokens refused before any of a body is read, the refusals to start, the admin UI and the limits on its page's files, shutdown, and errors that escape to the process. Versions 0.2 and 0.3 were each also reviewed against the contract by a second AI model.
- What doesn't: no human code review, no security audit, no fuzzing, no load test, no deployment. The README lists what isn't verified.
