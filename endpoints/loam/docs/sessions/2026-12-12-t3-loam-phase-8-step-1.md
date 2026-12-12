# Loam phase 8 step 1: scaffolds, test kit and README (P8-G1)

- Date: 2026-12-12
- Area: phase 8, guides and the first consumer
- Branch: `t3/loam-phase-8-guides-mail` (based on `origin/main` at `ab4a20f9b`)
- Issue: `#4987` (sub-issue of `#4986`, filed alongside `#4988`–`#4993`)

Implemented Phase 8 step 1 (`P8-G1`) after filing the seven phase 8 sub-issues (`#4987`–`#4993`)
under epic `#4986`:

- **`loam app new`** (`endpoints/loam/packages/cli/src/templates.ts`, `app-new.ts`, `commands.ts`,
  `cli.ts`, `index.ts`): upgraded all scaffolds to `manifest_version = 5`; added
  `--runtime frame|worker` and `--document-type none|native|kit-text|kit-table` with fail-closed
  `CLI_USAGE` validation before any file write; added `view/worker` matching `app-export` (with
  side-effect-free `src/app.js`, `src/handlers.js`, `src/view.js` using `appearance: 'primary'`,
  `vite.config.js`, `tests/affordance.json`, and `gradeAffordance` stub in `test/app.test.ts`),
  `native + document-type native` (`documents` and `store` grants, `src/editor.ts`,
  `<id>-content-get`/`-set`, `document-create` + `replay()` test), and `kit-text`/`kit-table` kit
  document types across all non-mounted kinds; fixed `VIEW_VITE` so `vitest run` discovers `test/`
  at package root without config overrides.
- **Test kit and fixture ports** (`endpoints/loam/packages/kernel/src/testing-probe.ts`,
  `testing.ts`, `endpoints/loam/packages/testing/src/index.ts`): added `inProcessWorker` and
  conditional `openHandlerWorker` on `createFixturePorts` (enforcing `admit`, `structuredClone`
  isolation, and `AbortSignal` `CALL_ABORTED`, while preserving `APP_WORKER_UNAVAILABLE` when no
  worker handlers are supplied); updated `createAppTestKernel` to accept `workerHandlers` with
  `.js` stub files (`''`) and keep `MOUNT_TRANSPORT_UNAVAILABLE` for mounted manifests.
- **Offline scaffold suite (`P8-G1`)** (`endpoints/loam/packages/testing/src/scaffold.test.ts`):
  builds, checks, packs, and runs `vitest run` offline across `native`, `native + document-type
  native`, `view/frame`, `view/worker`, and `view/worker + kit-table`, plus `app check`, `app pack`,
  and `MOUNT_TRANSPORT_UNAVAILABLE` for `mounted`.
- **Orientation** (`endpoints/loam/README.md`): updated status to reflect exited phases 0 to 7,
  accurate `apps/` vs `plugins/` inventory, and links to `docs/STATUS.md` and `docs/guides/`.
