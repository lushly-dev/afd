# Session record: Ideas multi-person hosted separation (I1b + I2)

- **Date:** 2026-12-01
- **Issues:** [#3627](https://github.com/lushly-dev/afd/issues/3627) (steps I1b and I2 of [first-hosted-install-plan.md](../first-hosted-install-plan.md), epic [#3622](https://github.com/lushly-dev/afd/issues/3622))
- **Owner approval:** I1-1b approved via Focus on 2026-12-01.
- **Changes:**
  - Added optional `[plugins.<id>.grants.records_write] writers` (`"person"` or explicit per-space table of principals and groups, never `*`) to `config_version = 9` (`src/workspace/plugins_config.rs`, `config.rs`, `backends.rs`, `schemas/workspace-config.v9.json`).
  - Enforced `record_writer_allowed` inside `CallServices::writing("records_write", ...)` (`src/plugins/store_services.rs`), admitting `person_identities` (for `"person"`), named/claim group entries (for per-space tables, never wildcard `*` members), and the sealed CLI operator (`access::is_operator`), while refusing MCP callers matching `principal.local_id` and failing closed on spaces without a `person` or omitted from a per-space table.
  - Mapped `STORE_WRITE_NOT_ALLOWED` explicitly to `FORBIDDEN` in `plugins/ideas/src/fail.rs`.
  - Added `records_write.writers` principal validation to `auth.principals` (`src/auth/doctor.rs`) and a hosted `plugins.grants` warning (`src/plugins/doctor.rs`) when a space with `person` and extra `readers` allows `records_write` with no `writers` rule.
  - Added `## A hosted instance for several people` to `plugins/ideas/README.md` and `first-party/tests/it/exit_hosted/ideas.rs` running that exact configuration under `auth.mode = "oauth"` across two processes with broad unqualified scopes (`umbel:read umbel:write umbel:approve`).
