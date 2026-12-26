# Skip `trust-record-snapshot` for automation follow-up calls in `kernel-call.ts`

- Date: 2026-12-25
- Area: phase 6, hosts and distribution
- Pull request: on `t3/ready-lushly-dev-afd-5989`, for [#5989](https://github.com/lushly-dev/afd/issues/5989)

`runAsPerson` in `endpoints/loam/packages/host/src/kernel-call.ts` ran `trust-record-snapshot` after every served
command except `trust-record-snapshot` itself, including automation follow-up commands that never mutate trust records.

- **Added explicit `SKIP_SNAPSHOT_COMMANDS` set** (`app-event-append`, `automation-claim`, `automation-create`,
  `automation-delete`, `automation-run-list`, `automation-settle`) so `runAsPerson` skips the post-call
  `trust-record-snapshot` and returns `generation: ''` (skipping the browser's follow-up settle for those calls).
- **Preserved cross-device change detection:** `automation-list` stays on the snapshot path so hidden tabs' 30 s
  automation executor wakes still observe cross-device revocations and autonomy tightening, and `app-version-files`
  stays on it so owners and publishers still observe revocations before installing. Any command not listed explicitly
  keeps the safe default of rebuilding the snapshot digest.
- **Amended phase 6 spec (`docs/phases/6-hosts/spec.md`, 6.2 item 6)** to record the skipped commands and how
  cross-device changes still arrive.
- **Measured on real `loam-host` (`runDev` + `SqliteAdapter`):** in a 10-minute idle workload (20× `automation-list` +
  20× `automation-claim` + 10× `trust-record-snapshot`), snapshot builds dropped from 50 to 30 (-20 builds, -40%) and
  `loam.sqlite` store reads dropped from 400 to 280 (-120 reads, -30%). Reaching 50 to 10 safely requires a cheaper
  change signal for `automation-list`, left as future work.

Verified on 2026-12-25 on Linux by `@lushly-dev/loam-host` build, typecheck and full test suite, plus `pnpm check`.
