---
'@lushly-dev/violet-core': minor
'@lushly-dev/violet-afd': patch
---

Webhook delivery moves from violet-afd into a new `@lushly-dev/violet-core/webhooks` subpath ([#1781](https://github.com/lushly-dev/afd/issues/1781)): `sign`/`verify` and the delivery headers, the URL policy (`validateWebhookUrl`, `assertWebhookUrlSafe`), the pinned request and `WebhookDispatcher`. An application that is not built on AFD can now deliver Violet's webhooks. The subpath uses `node:http`, `node:https`, `node:dns`, `node:net` and `node:crypto` (and `node:net` types appear in its declarations), so it is Node-only, and violet-core's root does not load it. violet-afd's root still exports the same names, now from violet-core.
