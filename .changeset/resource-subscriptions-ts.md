---
"@lushly-dev/afd-core": minor
"@lushly-dev/afd-server": minor
---

Implement the opt-in `resource-subscriptions` `1.0` profile (`spec/resource-subscriptions.md`, RS1–RS6):

- `@lushly-dev/afd-core`: advertise `"resource-subscriptions": "1.0"` in `TS_SUPPORTED_PROFILES`.
- `@lushly-dev/afd-server`: add opt-in `resourceSubscriptions` (or `ResourceProvider.subscriptions`), AFD-owned `subscriptions/listen` on Streamable HTTP (`2026-07-28`) and modern stdio, stateful `resources/subscribe` / `resources/unsubscribe` on legacy `2025-11-25` stdio, `notifyResourceUpdated(uri, options?)`, `revokeResourceSubscriptions(selector)`, issuer-bound `ResourceUpdateAudienceDescriptor` validation and matching, custom multi-process `ResourceSubscriptionBus` support, per-delivery `authorize` revocation re-checks, epoch-second `credentials.expiresAt` stream lifetime caps, and `maxPendingEvents` slow-reader backpressure abort.
