# Linux WebDriver stall root cause and WebKit releaseLock workaround

- Date: 2026-12-11
- Area: phase 5 / phase 6, Linux desktop (`Desktop on Linux`, WebKitGTK)
- Issue: [#4432](https://github.com/lushly-dev/afd/issues/4432)
- Branch: `t3/linux-webdriver-stall-diagnostics`

Reproduced the `Desktop on Linux` WebDriver stall (`WebKitWebProcess` main thread stuck in
`futex_do_wait` at 0% CPU while all other processes sleep in idle polls) in an Ubuntu 26.04
container running WebKitGTK `2.52.6` (`webkit2gtk-2.52.6-0ubuntu0.26.04.2`, matching the CI
runner). Captured and symbolized native cores under both default GC and
`JSC_slowPathAllocsBetweenGCs=50`.

Root cause:

- **WebKit Bugzilla #330031** (`rdar://191583231`, *"Hang in JSC::Heap::runFixpointPhase()
  under ReadableStreamDefaultReader::releaseLock()"*), fixed upstream on WebKit `main` in
  commit `9754a2a9efae` (2026-11-04, shipped only in development release `2.55.1`; absent from
  every `2.52.x` and `2.54.x` release).
- In WebKitGTK `2.52.6`, `ReadableStreamDefaultReader::releaseLock()` holds `m_streamLock`
  while calling `internalReader->releaseLock()`, which re-enters JS and allocates a `TypeError`
  (`globalFuncMakeTypeError`). If that allocation starts a GC, marking
  (`ReadableStreamDefaultReader::visitAdditionalChildren`) acquires `m_streamLock` and
  deadlocks the copilot worker (and any `HeapHelper` marking thread). When a JIT compilation is
  in flight, the worker's collection holds `JITWorklist`'s suspension lock, freezing
  `WebKitWebProcess`'s main thread at its next GC in `JSC::JITWorklist::suspendAllThreads()`.
- TanStack AI's SSE parser (`@tanstack/ai-utils/http`) calls `reader.releaseLock()` in its
  `finally` block at the end of every model answer in the copilot worker.

What changed:

- **Workaround in `copilot/src/ports.ts` (`withoutReleaseLock`):** wraps `ModelPort`'s streamed
  `Response` body's `getReader` so the reader's `releaseLock()` is a no-op (nothing reads the
  body again after the reader ends), with a regression assertion in `copilot/src/runtime.test.ts`
  (seen failing without the fix, passing with it).
- **Workaround in `web/src/ports.ts` (`readBoundedBytes`):** drops the redundant
  `reader.releaseLock()` in `finally`, with a regression assertion in `web/src/deployment.test.ts`.
- **CI stall stack capture (`desktop/test/harness.ts`, `driver-lifecycle.ts`, `mail.test.ts`,
  `.github/workflows/loam-desktop.yml`):** installs `elfutils` (`eu-stack`) on Linux CI and
  captures native stacks on `WebDriverStallError` and `mail.test.ts`'s `bounded()` timeout,
  scoped strictly to tracked desktop session roots (detached driver process group + verified
  PPID lineage), saving full thread stacks into `test-results/webdriver-stall-*.txt` and
  printing main-thread frames in the error message. No exit-test retry or rerun was added.
