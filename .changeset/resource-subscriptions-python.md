---
"afd-python": minor
---

### Added

- **Opt-in MCP resource subscriptions (`resource-subscriptions` `1.0`, [#5051](https://github.com/lushly-dev/afd/issues/5051))**: `create_server(..., resource_subscriptions=ResourceSubscriptionConfig(enabled=True), authorize=...)` (or `ResourceProvider.subscriptions`) enables AFD-owned `subscriptions/listen` over modern `2026-07-28` Streamable HTTP and stdio plus stateful `resources/subscribe` / `resources/unsubscribe` over legacy `2025-11-25` stdio, while keeping legacy HTTP and deprecated SSE excluded (Decision S1, preserving existing SSE `resources/list` and `resources/read`).
- **`MCPServer.notify_resource_updated(uri, *, audience=...)` and `MCPServer.revoke_resource_subscriptions(selector)`**: fail-fast R2 + case-insensitive `skill://` validation, issuer-bound `ResourceUpdateAudienceDescriptor` validation and matching, optional custom multi-process `ResourceSubscriptionBus` with fail-closed function predicates, host `authorize(credentials)` admission and per-delivery revocation re-checks, epoch-second `credentials.expires_at` stream lifetime caps, per-principal `(issuer, subject, client_id)` quotas, and `max_pending_events` slow-reader overflow abort.
- **Contract advertisement**: advertise `"resource-subscriptions": "1.0"` in `PYTHON_SUPPORTED_PROFILES` and `_meta["dev.afd/contract"].profiles` when opted in on supported transports (`spec/resource-subscriptions.md`, RS1–RS6).

### Fixed

- **Opt-out `subscriptions/listen` parity ([#5051](https://github.com/lushly-dev/afd/issues/5051))**: non-opted-in servers replace the MCP SDK's default `ListenHandler` so `subscriptions/listen` honors zero `resourceSubscriptions` (answering `-32602` immediately without opening a stream) instead of echoing requested URIs.
