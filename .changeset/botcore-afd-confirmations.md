---
"lushly-botcore": minor
---

### Added

- Add `CommandPolicy.confirm` (`bool | Callable[[dict[str, Any]], bool]`), `CommandPolicy.confirm_prompt`, `CommandPolicy.require_human`, and `is_human_confirmed()` so Botcore managed hosts declare static, argument-dependent, or human-only MCP confirmation policies, forwarded through `create_host_mcp_server(..., confirmations=..., confirmation_key=...)` (#1791).
- Refuse serving any host with confirmation-gated commands (including late-registered commands) when `confirmations="off"`, and refuse hosts with `require_human=True` commands unless `confirmations="require-human"`. Enforce confirmation policies on validated, default-bound arguments through AFD's `ConfirmationGate` across `afd-call`, `afd-batch`, `afd-pipe`, individual tools, grouped tools, and trusted-local `{name}-run` (#1791).
- Unlock the `no-contexts` confirmation vector in `endpoints/botcore/tests/test_host_conformance.py`, covering all 4 server vectors and all 10 construction-failure vectors in `spec/vectors/tool-strategies.json` (#1791).

### Changed

- Require human confirmation (`require_human=True` / `confirmations="require-human"`) on `botcore-factory`'s `dial_set` owner-only `review.*` dials while preserving local owner CLI access and continuing to refuse unconfirmed MCP, foreman-session CLI, and non-human actor calls (#1791).
