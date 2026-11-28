---
"@lushly-dev/afd-server": patch
---

### Fixed

- **A stdio caller's idempotency scope is decided after middleware** (#3062, `spec/idempotency.md` S3). The step, not the lane's admission, decides whether a call has an identity of its own, from the context as middleware left it. A stdio caller whose actor an auth middleware sets now shares its keys across connections, as in C++, Rust and Python; one with no credentials and no actor but the server's default or a bare agent (a `label` alone names no one) stays scoped to its connection.
