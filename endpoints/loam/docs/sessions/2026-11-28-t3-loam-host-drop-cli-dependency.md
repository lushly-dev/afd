# Deployment reading leaves the CLI, so the hosted server stops importing it (#1780)

- Date: 2026-11-28
- Area: phase 6, hosts and distribution
- Pull request: on `t3/loam-host-drop-cli-dependency`, for
  [#1780](https://github.com/lushly-dev/afd/issues/1780)

`@lushly-dev/loam-host` imported `@lushly-dev/loam-cli` for `analyzeDeployment`, `writeDeployment`,
`MountAccess`, the copilot frame's policy and `parseManifestToml`. That made the hosted server depend on
the developer CLI, which depends on `@lushly-dev/afd-testing` and peers on `vite`. The new package
`@lushly-dev/loam-deployment` (`endpoints/loam/packages/deployment/`) now holds `deployment.ts`,
`deployment-analysis.ts` and `frame-policy.ts`, moved unchanged. It also holds the copies and path checks
they use (`tree.ts`, without `readAppTree`, which only `app check` needs) and `parseManifestToml`
(`toml.ts`). The root, `/toml` and `/frame-policy` export them. Both the CLI and the server depend on it.

`loam-manifest` was the other home the issue named. It was not chosen, because it is the contract layer:
no Node.js builtin and no workspace dependency (`architecture.json`). `writeDeployment` copies trees,
runs `icacls` on Windows and parses TOML. The new package is in Loam's `kernel` sublayer, which may
import only the contract and the SDK. Both the CLI (`surface`) and the server (`host`) may import a
`kernel` package; one `surface` package may not import another, so `surface` was refused.

The CLI's exports are unchanged. `/deployment` and `/frame-policy` re-export the same names, `/check`
re-exports `parseManifestToml`, and `src/tree.ts` re-exports the copies for `app pack` and the plugin
commands. `loam-host`'s `package.json` names `loam-deployment` instead of `loam-cli`, and none of its
imports name the CLI. The hosted gate (`affected.mjs gate --lane loam-hosted`) opens for a change to
`loam-deployment` through the server's dependency on it. Before, the CLI and everything it imports
(the theme, Violet's packages the theme's token lint reads) reached the gate through the server. Now
`loam.yml`'s hosted gate names `--package @lushly-dev/loam-cli`, because the hosted criterion's
harness (`web/test/browser/harness.ts`, `web/test/mounted/support.ts`) packs apps with the CLI's
`appPack`, whose check runs that lint. `scripts/affected.test.mjs` holds the CLI, the theme, Violet's
runtime and `loam-deployment` to opening it.
`loam-plugins.yml`'s paths and the kernel's scenario inputs (`scripts/affected/scope.mjs`) name
`deployment/` beside `cli/`, since `app pack` and `app check` now run its code.

The deployment suite was split. The 51 cases that call `writeDeployment` and `analyzeDeployment`
directly moved with the code (`deployment/src/deployment.test.ts`). The 21 that go through `runCli`
(the bin's output, `--host` usage, and `deployment check`'s suite, kept whole although some of its
cases call `analyzeDeployment` directly) stayed in `cli/src/deployment-cli.test.ts`, with the fixtures
copied. The P6-E1 host-mismatch case was split along that line. The original file had 71
cases, so none were lost.

Verified 2026-11-28 on the Windows machine: builds and typechecks of `loam-deployment`, `loam-cli` and `loam-host`.
`loam-deployment` passed 65/65 with coverage of 86.6% statements, 81.0% branches, 87.8% functions and
88.5% lines. `loam-cli` passed 333/333 with coverage. `loam-host` passed 343/344 with coverage. Its one
failure was `dev-host.test.ts` finding its recorded port in use under load, and that file passed 13/13
on a rerun.

`pnpm verify --keep-going` (2026-11-28 and 29, on the first commit) passed every Loam step, the hosted
lane's included (`loam-host` tests with coverage, `typecheck:hosted`, `test:hosted`, `test:hosted:local`).
It also passed Loam's plugins and desktop, Alfred, Botcore, Botcore factory, Umbel's cargo suites and
the todo conformance runs against Umbel. The five `umbel-mounted` conformance runs and
`external-clients.sh` failed at start-up (0xC0000142), then passed 48, 48, 5, 4, 4 and 4 of 4 when run
alone. Its `pnpm check` failed on the three defects the review found, fixed in this pull request.
`pnpm check` on the final tree passed every step but `tooling-tests`. Its one failure is
`defect-sweep.test.mjs`'s symlink-escape case, from #3146, which this branch does not touch: a Windows
gap, [#3159](https://github.com/lushly-dev/afd/issues/3159). Two-hour cap: the run stopped during its
last step, `external-clients.sh`, which is the one rerun above.

Left: the phase specifications still name the files at their old paths in the CLI. Phase 1's spec
(the package table and the frame policy "which `loam-host` re-exports"), phase 5's spec (`cli/src/deployment.ts`,
`cli/src/deployment-analysis.ts`, the CLI's `frame-policy.test.ts`), its no-terminal-install amendment,
and phase 6's package table ("`@lushly-dev/loam-cli` (for `writeDeployment`)") all do. They record where each
step put its code. The amendment is another branch's to edit, and the CLI's subpaths still answer to
the names they give.

Also in the lockfile: `packages/rust: {}`, which `pnpm install` adds because `main`'s lockfile has
lacked it since #2882. It changes no dependency.
