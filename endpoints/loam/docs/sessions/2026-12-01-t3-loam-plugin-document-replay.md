# Session 2026-12-01 — Loam taint source titles and whole-mount manifest description (#3579)

Branch: `t3/loam-plugin-document-replay`

## Scope

Implemented **#3579** on top of `origin/main` (note: `#3581`, `#3586`, and `#3583` originally batched here landed independently on `main` in `#3778`, `#3774`, and `#3770`, and `#882` is already in flight in `#3795`, so this PR ships `#3579` alone):

- **Taint source titles in confirmations and replies:** Resolved taint source instance IDs to human-readable instance titles via `ownerTitle` in `chrome/src/copilot/{cards,panel}.ts` and `kernel/src/late/{copilot-wiring,index}.ts`, with race-safe `#appsPromise` sharing guarded across `reset()` and strict empty-input `app-list` invocation.
- **Whole-mount manifest description:** Carried `manifest.plugin.description` onto `CommandOwner.description` in `kernel/src/apps/mounted.ts` and included it in `mountOf`'s `deployerText` for whole mounts in `kernel/src/late/copilot-wiring.ts`.
- **Stage B bundle budget (D115):** Extracted `readContent` and `readAttachment` from `kernel/src/late/copilot-wiring.ts` into lazy `kernel/src/late/copilot-attachment-read.ts` (loaded via `await import(...)`) so the kernel `late` chunk stays under its 199,800 B ceiling on top of `#3795` with zero ceiling raises.
