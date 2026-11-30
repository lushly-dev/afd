# Loam bug sweep: ordered pagehide view-state flushes, pagehide editor save staging, and Loam OS relay backpressure detection

- Date: 2026-11-30
- Area: every other area
- Pull request: [#3502](https://github.com/lushly-dev/afd/pull/3502), on `t3/loam-bug-sweep`, for [#3403](https://github.com/lushly-dev/afd/issues/3403), [#3399](https://github.com/lushly-dev/afd/issues/3399) and [#3374](https://github.com/lushly-dev/afd/issues/3374)

Three reliability fixes shipped together:

- **#3403 (view-state `pagehide` flush behind an in-flight flush):** added `DataAdapter.orderedWrites` (`true` on `IndexedDbAdapter` and `SqliteAdapter`), cached the opened `IDBDatabase` handle in `IndexedDbAdapter` so blind-write batches start and commit synchronously once open, forwarded `orderedWrites` through `personalWrites`, and added `DebouncedPersistence.flushOrdered()` so pending writes dispatch immediately in FIFO order while keeping `flushedGeneration` fallback protection and retrying prior failed records.
- **#3399 (editor `pagehide` saves under IndexedDB):** added optional `LoamEditorElementV1.pendingSave()` (implemented on `NotesEditor`), synchronous blind-write `POST` staging into `editor-pagehide-save` on `pagehide` before `saveAll()`, cleared on clean live save / `pageshow` / Discard, and drained on next boot and after `auth-*` / `session-settle` in `provider` mode via `runNow` with app-owner, document-binding, active-person, and `updatedAt <= stagedAt` freshness checks.
- **#3374 (Loam OS relay ended while reader waits on a full queue):** latched `backpressured` in `network.rs` when `try_send` hits `Full`, and updated `Tunnel::lost_at_step_end` / `supervisor.rs` to probe `Runtime::processes` on non-zero non-timeout step failures when backpressured, matching `[NODE, RELAY]` and failing closed to a host fault on probe error.

Under D115 (ending 2026-11-30), raised `budget.mjs` ceilings for `jsMinified` (364,600 → 366,000, measured 365,153), `jsGzip` (108,900 → 109,600, measured 109,084), `kernelMinified` (175,500 → 177,500, measured 176,540), `lateMinified` (193,300 → 198,500, measured 197,236), and `editorMinified` (41,000 → 42,500, measured 41,911). Verified with two-model independent review (Claude Opus 5.5 high + Gemini 4 Neon high), `findings.mjs prove`, `pnpm check`, Chromium `editor.test.ts`, `budget`, `loam-host`, and `loam-os` Cargo suites.
