# Umbel SDK: the test host and the mounted server answer as the host does

- Date: 2026-12-28
- Area: `umbel-sdk` (`testing`, `mounted`)
- Pull request: on `t3/ready-lushly-dev-afd-6279` (Closes [#6279](https://github.com/lushly-dev/afd/issues/6279))

Eight differences from the real host, each confirmed on `main` by a failing test first. The host did not change.

- **Mounted server:** `config` fills nested defaults. Schema, pack and file paths are normalised, and
  a path with a backslash or NUL is `Invalid`.
- **Records:** a new record takes the meet of its `inherit_access_from` targets' access, or the
  writer's own. A record written by a call that only a declared kind takes (`record_put_with`,
  `record_put_cited`, `record_put_many`) keeps its access set on every later put.
- **Events** are filtered by `provenance.access`. A fixture with no `provenance` is still read by its
  top-level `access`, or by everyone. `envelope.access`, which no real event has, is no longer read.
- **Memory:** idempotency is by owner, authority and key. A record the caller cannot read is
  `MEMORY_NOT_FOUND`. A `supersedes` target is checked for existence, authority, owner, project and
  access, and its closed version carries the mark the sweep reads. Only `verified` decisions, or
  `declared` ones with valid evidence, give authority; a forget by selector takes the terminal check
  alone. Sharing with a group needs its token and stores the group alone.

No first-party plugin's tests use `umbel_sdk::testing`, so none relied on a difference. One SDK test
did: its caller lacked its own `principal:` token, which the host always gives.
