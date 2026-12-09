# Session: 2026-12-09 — Loam automations, tool-cap and desktop scoped-registry fixes

- **Branch:** `t3/loam-automation-desktop-fixes`
- **Issues:** Closes #4617, #4720, #4711 (#4724 dropped because `t3/loam-desktop-secret-service-wait` held its lease; #4668 released for a dedicated follow-up because its 23 headroom rows include static `.woff2` `fontsBytes` and 22 JS chunks across packages)
- **Changes:**
  - `#4617`: `prepareScopedRegistries()` (`chrome/src/apps/support-floor.ts`) now calls `ensureScopedRegistrySupport()` in the desktop webview even after the host's boot-time polyfill run, mapping `customElementRegistry` onto the polyfill without re-importing it; added a `scoped.test.ts` test attaching with `customElementRegistry` only.
  - `#4720`: `buildCopilotTools()` (`kernel/src/copilot/copilot-aux.ts`) ranks the shell's four `automation-*` commands ahead of app/mounted and other shell tools (below profile `first` tools), keeping them visible past the 128-tool cap; added unit test coverage.
  - `#4711`:
    - Avoided `store.list('app_artifact_version')` in the executor's revocation read (`automation-executor.ts`, `builder/revoke.ts` `app_self_revoked` index + targeted installed-version `store.get`).
    - Scoped the executor's Web Lock per person (`loam-automations:<workspace>:<person>`) and probed with `ifAvailable: true` so `idle()` waits for uncontended lock grant without hanging on a contended lock.
    - Versioned `automation_state` writes via `createOnly` keys in `automation_state_ver` and enforced the 50-automation limit atomically across tabs via `createOnly` slot rows in `automation_slot`.
    - Persisted `lastRun` on `automation_state` (projected onto `AutomationV1`) and distinguished failed `run-list` reads from empty history in `loam-automations-section`.
    - Persisted `failingNotified` on `automation_state` via `automation-claim`'s `notified` field so failing notices retry until written.
    - Recognised `#4702`'s legacy `(traceId, index)` `app_event_key` format when workspace and person match.
    - Split server-only automation commands into `automations/server-commands.ts` loaded dynamically on the gated server kernel, keeping `automationsMinified` at 30,194 / 32,700 bytes.
    - Added unit tests covering all P7-C2 follow-up cases (`executor.test.ts`, `store.test.ts`, `automations.test.ts`, `hosted.test.ts`, `event-publish.test.ts`).
