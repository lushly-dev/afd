# Phase 4 follow-up #2104, shared virtual toast cap and mirrored hidden-toast handling

- Date: 2026-11-29
- Area: phase 4, settings, experiments, notifications, overlays
- Pull request: [#3452](https://github.com/lushly-dev/afd/pull/3452)

Implemented the owner-approved direction on [#2104](https://github.com/lushly-dev/afd/issues/2104) to close the mute-privacy signals noted in phase 4's R2:

- **Shared, age-ordered virtual toast cap (`kernel/src/overlays/store.ts`, `commands.ts`):** `createOverlayStore` keeps the on-screen shown-toast cap (`TOAST_CAP = 5`) untouched by hidden toasts while tracking a shared age-ordered `virtual` window (`{ id, evictable }`) across shown and hidden toasts. Both normal and agent toasts virtually evict displaced hidden toasts with `reason: 'cap'` in the same order as if unmuted — including when five protected toasts fill the physical screen or when a physical cap eviction closes a shown toast still in `virtual` — while protecting hidden `danger` toasts from agent toasts. `regionWait` ignores hidden toasts when computing `retryAfterMs`.
- **Unified toast-region timer hold (`chrome/src/apps/overlay-surfaces.ts`):** Shown and hidden timed toasts use the same hold and restart rule under `#anyModal` and toast-region hover/focus (`:hover` / `:focus-within`), restarting in full once both leave.
- **Notice-driven `user` close with parity and replay ordering (`kernel/src/settings/notifications.ts`, `overlays/commands.ts`, `late/index.ts`, `chrome/src/apps/surfaces.ts`):** Human `notification-read`, `notification-archive` and `notification-act` close any matching open toast (shown or hidden) with `reason: 'user'` in one batch after store writes, ordered against `overlay-list` via `record:overlay` so waiter-triggered reads replay identically.
- **Budget (D115):** raised `lateMinified` from `192,000` to `193,300` (measured `192,773` on `41b3298c0`, up from `191,026`) and `surfacesMinified` from `104,500` to `105,300` (measured `105,026`, up from `104,479`); first paint (`360,821` of `361,300` / `108,136` of `108,500` gzip), `kernelMinified` (`174,396` of `174,500`), and `lateSettingsMinified` (`149,189` of `149,500`) stayed within their existing ceilings.

Verified on 2026-11-29 with kernel unit and replay tests (`store.test.ts`, `paths.test.ts`, `notifications.test.ts`), Chromium (`inbox.test.ts`, `apps/overlays.test.ts`), `budget`, and `pnpm verify` on Node 26.
