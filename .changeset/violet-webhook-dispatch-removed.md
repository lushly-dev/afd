---
"@lushly-dev/violet-afd": minor
---

- **Breaking (preview minor), `WebhookDispatcher`:** `dispatch(event)` is removed, with the node filter it matched by id prefix (`xbox` matched `xbox-web` but no child whose id did not start with its parent's). Nothing in Violet called it. Which webhooks a change reaches is now decided in one place, the hosted service, from the token tree: a node's descendants and the nodes that include or copy from it, with each event's `affectedNodes` limited to the webhook's own subtree (#3816). `WebhookDispatcher` keeps `sendTestPing`, `retryDelivery` and `processRetries`. To deliver an event yourself, use `sign`, `assertWebhookUrlSafe` and the delivery records, as the service does.
