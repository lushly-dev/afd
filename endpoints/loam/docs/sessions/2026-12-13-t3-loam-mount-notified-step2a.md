# Loam `mount-notified` resource subscriptions (Step 2a)

- Date: 2026-12-13
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#4861](https://github.com/lushly-dev/afd/issues/4861) (Step 2b hosted relay filed as [#5068](https://github.com/lushly-dev/afd/issues/5068))
- Branch: `t3/loam-mount-notified-step2a`

Wired Loam local HTTP and desktop HTTP/stdio mounted views onto MCP resource subscriptions so an open
`mounted-ui` slot hears out-of-band server changes as coalesced `'mount-notified'` wakeups without
reloading or polling, closing #4861.

Changes:

- `endpoints/loam/packages/kernel`: added `MountResourceSubscription` / `subscribeResources` on
  `MountTransport`, `resourcesSubscribe`/`resourcesUnsubscribe` on `ViewBroker`, slot-scoped
  `mounted-subscriptions.ts` (16-URI non-`skill://` cap, 25 ms debounced stream replacement,
  trusted `dev.loam/scope` `_meta` binding, leading+100 ms coalesced wakeups, bounded reconnect
  with post-re-ack wakeup, revocation stop, immediate `dispose()`), and wired `shell-open.ts`
  (`SLOT_SUBSCRIPTIONS = 30` per 10 s, direct slot delivery, never `MountWatch`).
- `endpoints/loam/packages/chrome`: routed `resources/subscribe` and `resources/unsubscribe` in
  `ViewHost` (other brokers continue to refuse `-32601`).
- `endpoints/loam/packages/web`: added local HTTP SSE `subscriptions/listen` (`mount.ts`, 64 KiB
  per-event cap, omitted on hosted relay per Decision S4), desktop modern `subscriptions/listen`
  and legacy stdio `resources/subscribe`/`unsubscribe` (`mount-desktop.ts`), and `era: 'modern'`
  for desktop `views = true` entries (`ports.ts`).
- `endpoints/loam/packages/desktop/src-tauri`: added `mounts_subscriptions.rs` (acknowledgment-based
  lifecycle surviving the 120 s RPC timeout, concurrent calls on plain and verified HTTP, cap of 8
  streams per handle, `notifications/cancelled` / `close` / `refresh_bearer` teardown, dropping
  server-spoofed `dev.loam/*` notifications, zero new Tauri IPC commands so `P6-D4` stays at 11
  commands) and extracted owner-file helpers to `mounts_owner.rs`.
- Docs: amended `endpoints/loam/docs/phases/5-copilot/spec.md` (§9.2, §9.3, T32) and updated
  `docs/features/active/mcp-resource-subscriptions/STATUS.md`; filed Step 2b as #5068 under #3396.

Verified 2026-12-13: `loam-kernel` unit tests (`mounted-subscriptions.test.ts`,
`mounted-view-calls.test.ts`), `loam-web` unit tests (`mount.test.ts`, `mount-desktop.test.ts`),
`loam-web` Chromium E2E (`mounted-view.test.ts`, 7/7 passed), `loam-web` bundle budget (0 ceiling
raises), `loam-desktop` Rust `subscription_tests` + `cargo fmt --check` + `cargo clippy -D warnings`,
`scripts/check-file-size.mjs`, and `scripts/check-doc-lines.mjs`.
