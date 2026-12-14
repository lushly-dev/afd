---
"afd-rust": minor
---

### Added

- **Opt-in MCP resource subscriptions (`resource-subscriptions` `1.0`)** (#5052, `spec/resource-subscriptions.md` RS1–RS5):
  - `McpServer::with_resource_subscriptions(ResourceSubscriptionOptions)` (strictly opt-in; fails construction without a `ResourceProvider`, including on skills-only servers, or on any zero numeric bound), advertising `capabilities.resources.subscribe: true` (keeping `listChanged` off) and `"resource-subscriptions": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` on modern `2026-07-28` Streamable HTTP, modern stdio, and legacy `2025-11-25` stdio while keeping legacy HTTP excluded (`-32601`, Decision S1).
  - AFD-owned modern `subscriptions/listen` over Streamable HTTP SSE (`McpHttpService` / `authorized_http_service`) and dual-era stdio (`McpServer::serve_stdio` and `McpServer::serve_io`) plus legacy `2025-11-25` stateful stdio `resources/subscribe` / `resources/unsubscribe`, enforcing RS2 admission precedence, declared context fields (`context_hook` precedence), Decision S2 fail-closed `list_for` fallback on protected/credentialed HTTP, `can_subscribe`, HTTP host `authorizer` admission and delivery re-checks, epoch-second `credentials.expires_at` lifetime capping, per-principal `(issuer, subject, client_id)` caps with M8 unbindable-credentials refusal, slow-reader `max_pending_events` overflow abort, and immediate disconnect cleanup.
  - `McpServer::notify_resource_updated`, `McpServer::revoke_resource_subscriptions`, `McpServer::active_resource_subscription_slots`, `McpServer::close_resource_subscriptions`, `ResourceUpdateAudienceDescriptor` (strict issuer-bound validation and matching), `ResourceAudienceSelector`, `ResourceSubscriptionBus`, and `ResourceSubscriptionError`.
