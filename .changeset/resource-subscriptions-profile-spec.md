---
"afd-spec": patch
---

Introduce the optional `resource-subscriptions` profile (`1.0`, [`spec/resource-subscriptions.md`](./resource-subscriptions.md), [#4861](https://github.com/lushly-dev/afd/issues/4861)):

- **New profile.** Adds `resource-subscriptions` (`1.0`) with capability `mcp.resource-subscriptions` and specification-authored vectors [`vectors/resource-subscriptions.json`](./vectors/resource-subscriptions.json) (RS1 to RS5).
- **Contract.** Strictly opt-in on a `ResourceProvider` (`capabilities.resources.listChanged` stays `false`, skills-only servers stay unchanged); serves `notifications/resources/updated` over MCP `2026-07-28` `subscriptions/listen` (Streamable HTTP and stdio) and legacy `2025-11-25` stateful stdio (`resources/subscribe` / `resources/unsubscribe`) while keeping legacy HTTP and deprecated SSE excluded (Decision S1). Defines protected-HTTP M1/M6 + `authorize` admission, declared context-field validation into `ResourceSubscriptionCaller.contextFields` (`spec/context-fields.md`), fail-closed `provider.list(caller)` fallback when `canSubscribe` is omitted on protected/credentialed HTTP (Decision S2), issuer-bound `ResourceUpdateAudienceDescriptor` per-caller privacy, post-revocation suppression, epoch-second `credentials.expiresAt` stream lifetime caps, and capacity/slow-reader queue bounds.
- **What stays.** The core `VERSION` (`1.0`) and `resources-and-skills` (`1.1`) are unchanged; [`spec/mcp-resources.md`](./mcp-resources.md) R1/R5 now scope their `-32601` and no-notification rules to servers and transports without this profile.
