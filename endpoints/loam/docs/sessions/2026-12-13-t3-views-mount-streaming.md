# Loam hosted relay `subscriptions/listen` streaming (Step 2b)

- Date: 2026-12-13
- Area: phase 6, hosts and distribution
- Issue: [#5068](https://github.com/lushly-dev/afd/issues/5068) (epic [#3396](https://github.com/lushly-dev/afd/issues/3396); predecessor Step 2a [#5070](https://github.com/lushly-dev/afd/pull/5070))
- Branch: `t3/views-mount-streaming`

Extended Loam's hosted mount relay and web mount transport so mounted `ui://` views served through a
hosted deployment receive live `mount-notified` wakeups over MCP `2026-07-28` `subscriptions/listen`
without hitting the single-shot RPC timeout or starving concurrent `tools/call` requests.

Changes:

- `endpoints/loam/packages/host/src/relay`:
  - Allow-listed `subscriptions/listen` on `views = true` entries in `message.ts` (refusing
    `views = false`, legacy `resources/subscribe`/`unsubscribe`, non-`2026-07-28` requests, callers,
    Tasks extension, >16 raw URIs, invalid syntax, and all-`skill://` requests).
  - Added `decideSubscriptionAccess` in `decide.ts` and `subscriptions/listen` rebuilding in
    `rebuild.ts`, binding upstream `_meta['dev.loam/scope']` strictly to server-verified scope and
    omitting `Mcp-Name`.
  - Added `subscriptions.ts` with dedicated per-session (`8`) and per-person (`16`) stream caps,
    chunk-independent 64 KiB per-event SSE byte accounting, strict allow-list re-serialization
    (dropping unacknowledged URIs, mismatched `subscriptionId`, extra payload fields, and reserved
    `dev.loam/*` notifications), `expiresAt` / 15-minute lifetime teardown, and delivery-time plus
    push revocation revalidation.
  - Wired immediate stream revalidation/teardown across `route.ts`, `kernel-call.ts`, `mcp.ts`, and
    `host.ts` on targeted sign-out, `revoke-person`, member removal, account deletion, account
    recovery (`/loam/recover/*`), `project-update` (including `HostModule.callAs`),
    `workspace-app-set`, experiment mutations, and orderly `host.close()` (using
    `disableRefresh: true` on session re-checks and verifying any supplied `Mcp-Session-Id`).
- `endpoints/loam/packages/kernel` and `endpoints/loam/packages/web`:
  - Removed the temporary Step 2a hosted-relay block in `mounted-subscriptions.ts` and enabled
    `subscribeResources` + `resourcesSubscribe` detection on `createMountTransport` when
    `options.relay` is set, with marked `Loam-Relay-Refusal: 1` refusal mapping (refreshing session
    on `401 UNAUTHORIZED` and preserving retryable `429 MOUNT_LIMIT`).
- Tests and docs:
  - Added `host/src/relay/subscriptions.test.ts`, `host/src/relay/route-subscriptions.test.ts`, and
    `host/src/relay/host-subscriptions-lifecycle.test.ts`, plus unit tests in `message.test.ts`,
    `decide.test.ts`, `mounted-subscriptions.test.ts`, and `mount.test.ts`.
  - Added hosted Chromium + relay E2E suite `web/test/hosted/relay-subscriptions.test.ts`.
  - Amended `endpoints/loam/docs/phases/5-copilot/spec.md` (§9.3),
    `endpoints/loam/docs/phases/6-hosts/spec.md` (§8.1),
    `docs/features/active/mcp-resource-subscriptions/STATUS.md`, and `endpoints/loam/docs/STATUS.md`.
