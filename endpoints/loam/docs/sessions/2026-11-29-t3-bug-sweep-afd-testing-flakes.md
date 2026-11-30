# Testing bug sweep: loam-cli bounds test (#3357) and loam-web flake hardening (#3109)

- Date: 2026-11-29
- Area: every other area
- Pull request: [#3413](https://github.com/lushly-dev/afd/pull/3413), on `t3/bug-sweep-afd-testing-flakes`, for [#3357](https://github.com/lushly-dev/afd/issues/3357) and [#3109](https://github.com/lushly-dev/afd/issues/3109)

Bounded-concurrency (16 workers) file hashing in `plugin-check.ts` and file copying in `plugin-pack.ts`
(pre-creating unique target directories once, preserving deterministic lowest-index refusal/error
precedence and per-file TOCTOU directory/inode checks), plus batched `.txt` fixture writes in
`plugin.test.ts`, cut the 2,000-file bounds test on Windows from ~23 s idle (~101 s under load) to
~3.6 s (#3357).

For #3109, cleared cached rejections on retry in both `definePalette()` (`palette-loader.ts`) and
`ShellPalette.prepare()` (`palette-host.ts`), guarded speculative idle palette preload and unload-time
`inbox-bell.js` import errors in `shell.ts` (resetting on `pageshow` for bfcache), and waited for
Stage B (`appsReady` + `flush()`) in `account.test.ts`'s `expectNoSecret` plus URL polling after
opening the members tab. None of #3109's three browser flakes reproduced across four parallel Windows
stress runs with #3174's diagnostics in place, so #3109 stays open until a live failure captures its
`recorded:` output or the owner closes it. Under D115, `jsMinified` rises from 359,500 to 360,200
(measured 359,699; `jsGzip` 107,751 of 107,800) to accommodate the `palette-loader` retry clearing
and `shell.ts` idle/unload guards in first paint.

Verified on 2026-11-29 with `pnpm -F "@lushly-dev/loam-web..." -F "!@lushly-dev/loam-host" build`,
`pnpm -F @lushly-dev/loam-cli -F @lushly-dev/loam-chrome -F @lushly-dev/loam-web typecheck`,
`pnpm -F @lushly-dev/loam-web budget`, `pnpm -F @lushly-dev/loam-cli -F @lushly-dev/loam-chrome test`,
and `pnpm -F @lushly-dev/loam-web exec vitest run --config vitest.browser.config.ts` on the affected
browser suites, followed by `pnpm verify`.
