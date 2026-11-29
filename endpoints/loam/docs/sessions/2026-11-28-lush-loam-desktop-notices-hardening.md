# Desktop third-party notices, hardening

- Date: 2026-11-28
- Area: phase 6, hosts and distribution
- Pull request: [#3123](https://github.com/lushly-dev/afd/pull/3123), on `lush/loam-desktop-notices-hardening`

Closes [#3064](https://github.com/lushly-dev/afd/issues/3064), the five items deferred from the
reviews of #2984 (#2808's installer notices).

- One writer for both module records: `web/scripts/module-record.mjs` moved to
  `copilot/scripts/module-record.mjs`, which the copilot frame's `build-frame.mjs` now uses
  instead of its own copy of `relativeTo`. It lives in the copilot because `architecture.json`
  lets a host package's build import from the kernel sublayer, not the reverse; the shell's
  `vite.config.ts` imports it from there. `desktop/test/notices.test.ts` round-trips a record
  written as the frame writes it through `readModuleRecord`.
- Each record now carries a SHA-256 of every file the build wrote (`outputs`; the shell's from
  Vite's `writeBundle`, the frame's after it writes them), and `build:notices` refuses a record
  whose files are gone or changed (`moduleRecordMismatches`), or that names none.
- `ModuleRecord` (`desktop/scripts/notices.d.mts`) says its paths are absolute once read and
  relative on disk, and that `JSON.parse` of the file must not go to `npmPackages`.
- `vitest.macos.config.ts` runs the notices unit test.
- `test/installers/p6-d5.test.ts` unpacks an NSIS `.exe` with 7-Zip. Where no `7z` is found it
  fails, naming 7-Zip, rather than skipping: Loam's exit tests may not skip, even by condition
  (`scripts/repository-contract.test.mjs`), and GitHub's Windows runners carry 7-Zip.
  `build-installers` still stages only the `.msi` on Windows; the suite's first test now also
  accepts one NSIS `-setup.exe` there.

Left open: the check covers each record's own output folder, not the copies the app ships
(`desktop/dist` from `build:site`, and `web/dist/sandbox/copilot/`, copied after the shell's
record is written), so a partial rebuild out of CI's order could still ship older bytes than
the records describe. CI always runs the full chain, so this was not taken further.

Verified 2026-11-28 on the Windows machine: the notices unit test 13/13 under the desktop and
macOS configs, web's `module-record.test.ts` 3/3 (one drives the plugin's `writeBundle`), the
desktop, web and copilot typechecks, and `build:notices` from freshly built web and copilot
records. A byte appended to the shell's `dist/index.html` made `build:notices` refuse ("has
changed since the record was written"); a rebuild made it pass. The installers suite was not run
here: it needs built installers, and no 7-Zip is installed on the Windows machine, so the NSIS
path is unexercised until a build stages a `.exe`.
