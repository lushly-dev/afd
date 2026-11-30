---
"lushly-botcore": minor
---

### Added

- Add `CommandHost.definition()`, `CommandHost.definitions()`, and `CommandHost.prepare_call()` so managed hosts produce AFD `CommandDefinition`s (including `parameters` derived from `advertised_input_schema`) and `create_host_mcp_server` registers them directly (#1791).
- Add `EFFECT_METADATA` and `BOTCORE_POLICY_META_KEY` (`"dev.botcore/policy"`) to map declared effects to AFD `mutation` and `destructive` metadata and attach the structured Botcore policy extension under `tool_meta["dev.botcore/policy"]` while keeping `effect:<name>` tags (#1791).
- Add Botcore conformance tests (`tests/test_host_conformance.py`) running all 29 cases of `spec/protocol-conformance.json` (27 tool cases and 2 handshake cases; 51 era-specific executions across MCP 2025 and 2026-07-28, with wire-format and JSON Schema validation on setup, main and follow-up tool replies and metadata checks on handshakes), the HTTP vectors in `spec/vectors/contract-advertisement.json`, and the non-confirmation server vectors and all 10 construction-failure vectors in `spec/vectors/tool-strategies.json` (#1791).

### Changed

- Non-destructive mutations such as `config-write`, `service` and `subprocess` now advertise `destructiveHint: false` instead of `true`; only `source-write`, `release-write` and `history-write` advertise `destructiveHint: true` (#1791).
- Enforce `CommandPolicy` and execution profiles once per call through `create_host_policy_middleware` with single-use, dispatch-scoped validation tickets and `CommandHost.prepare_call` (so target-selecting hosts such as `AlfredHost` validate once against the selected target's path bounds), and enforce MCP exposure filtering on `info_catalog` over MCP and trusted-local `{name}-run` (#1791).

### Deprecated

- Emit a `DeprecationWarning` from the legacy `botcore.server.create_mcp_server` entrypoint (#1791).
