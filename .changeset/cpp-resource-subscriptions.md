---
"afd-cpp": minor
---

### Added

- **MCP resource subscriptions over stdio (`spec/resource-subscriptions.md`, RS1–RS6; [#5053](https://github.com/lushly-dev/afd/issues/5053)):** `afd::mcp::StdioServerOptions::resource_subscriptions` (`ResourceSubscriptionConfig`), `StdioServerOptions::on_error`, `StdioServer::notify_resource_updated`, `StdioServer::close_subscriptions`, `StdioServer::active_subscription_count`, `ResourceSubscriptionCaller`, `ResourceAudiencePrincipal`, `ResourceUpdateAudienceDescriptor`, `ResourceAudienceSelector`, `parse_audience_descriptor`, `validate_audience_descriptor`, `matches_audience_descriptor`, `validate_notification_uri`, `parse_resource_subscription_config`, and `PrincipalCredentials::scopes`.
  - Supports modern `2026-07-28` `subscriptions/listen` (verbatim `io.modelcontextprotocol/subscriptionId` echo, `notifications/subscriptions/acknowledged`, `notifications/resources/updated`, `notifications/cancelled`, and graceful `SubscriptionsListenResult` on orderly shutdown) and legacy `2025-11-25` stateful stdio `resources/subscribe` / `resources/unsubscribe` (idempotent re-subscribe before `max_subscriptions`, `-32602` with `data.uri`, disconnect slot cleanup).
  - Enforces construction-time config validation, ASCII case-insensitive `skill://` refusal, declared context-field validation with `context_hook` precedence, fail-closed `can_subscribe` and predicate error handling, issuer-bound audience descriptor matching, and bounded `max_pending_events` slow-reader overflow close.
- **`resource-subscriptions` profile 1.0:** `afd::cpp_supported_profiles` lists `{"resource-subscriptions", "1.0"}` and `afd::mcp_stdio` advertises it in `_meta["dev.afd/contract"].profiles` with `capabilities.resources = {subscribe: true, listChanged: false}` when opted in.
