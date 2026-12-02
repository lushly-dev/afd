# Phase 6 step 11 follow-ups (#3859, #3860, #3862, #3863)

- Date: 2026-12-02
- Area: phase 6, hosts and distribution
- Pull request: [#3883](https://github.com/lushly-dev/afd/pull/3883), on `t3/loam-planned-batch-1` (closing [#3859](https://github.com/lushly-dev/afd/issues/3859), [#3860](https://github.com/lushly-dev/afd/issues/3860), [#3862](https://github.com/lushly-dev/afd/issues/3862), [#3863](https://github.com/lushly-dev/afd/issues/3863); [#3845](https://github.com/lushly-dev/afd/issues/3845) skipped as held by open PR [#3874](https://github.com/lushly-dev/afd/pull/3874))

Closed four phase 6 step 11 follow-ups without raising any Loam web bundle ceiling:

1. **`hello-mcp` AFD discovery for P6-D2 ([#3859](https://github.com/lushly-dev/afd/issues/3859)):**
   - Registered AFD bootstrap commands (`afd::register_bootstrap_commands`) in `endpoints/umbel/sdk/src/mounted.rs` (`mounted_server`), so `hello-mcp` answers `afd-help`, `afd-detail`, and `afd-call` directly over stdio while Umbel's own mounted loader continues filtering `afd::is_afd_builtin_name`.
   - Added a direct stdio discovery and call integration test in `endpoints/umbel/tests/it/hello_three_ways.rs`.
   - Mounted `hello-mcp` directly over `stdio` in `endpoints/loam/packages/desktop/test/mounts.test.ts` alongside the notification/kill fixture and `http` scope server, and updated `.github/workflows/loam-desktop.yml` and `scripts/ci/workflow-graph.mjs` to build `hello-mcp` on Linux and Windows.
2. **Windows kill-on-close job object for `stdio` mounts ([#3860](https://github.com/lushly-dev/afd/issues/3860)):**
   - Added `JobObject`, `assign_kill_on_close_job`, and `resume_process_threads` in `endpoints/loam/packages/desktop/src-tauri/src/mounts_job.rs` (wired from `mounts.rs`) using `CREATE_NO_WINDOW | CREATE_SUSPENDED`, `CreateJobObjectW`, `SetInformationJobObject` (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`), `AssignProcessToJobObject`, and ToolHelp thread resume so no descendant can spawn before job assignment; the job handle is dropped unconditionally on close before `try_wait()`.
   - Added `#[cfg(windows)]` grandchild-termination tests (both live-parent and exited-parent) in `endpoints/loam/packages/desktop/src-tauri/src/mounts_tests.rs`.
3. **Plain HTTP bearer refusal ([#3862](https://github.com/lushly-dev/afd/issues/3862)):**
   - Verified `loam-manifest` (`read-deployment.ts`) already refuses plain `http://` to non-loopback hosts across all host kinds (`static`, `hosted`, `desktop`), and added deployment-write and CLI regression tests in `endpoints/loam/packages/deployment/src/deployment.test.ts` and `endpoints/loam/packages/cli/src/deployment-cli.test.ts`.
   - Hardened `endpoints/loam/packages/desktop/src-tauri/src/mounts.rs` (`mount_url_allowed`) to enforce the same HTTPS-or-loopback rule in `read_deployed` and `Mounts::open`, with unit tests in `mounts_tests.rs`.
4. **Fragment routing on `loam:` documents ([#3863](https://github.com/lushly-dev/afd/issues/3863)):**
   - Updated `router.ts`, `route-format.ts`, `url-sync.ts`, `shell.ts`, `define.ts`, `account.ts`, `hash-route.ts`, `reload-guard.ts`, and desktop `lib.rs` to carry document-relative `#/...` fragment routes on non-HTTP(S) schemes (preserving `index.html` and query strings), reject authority-less URLs and literal/encoded dot-segment traversals, handle malformed `#/...` routes while leaving ordinary `#<key>` anchors untouched, and own the `hashchange` fallback inside `createRouter` with `dispose()` cleanup.
   - Kept all Loam web bundle budgets under existing ceilings (`jsMinified` 365,941 / 366,000, `jsGzip` 109,506 / 109,600, `account` 53,486 / 53,500, `url-sync` 6,644 / 6,900).
   - Added unit tests in `router.test.ts`, `url-sync.test.ts`, and `hash-route.test.ts`, plus an in-page link check in `endpoints/loam/packages/desktop/test/boot.test.ts`.
