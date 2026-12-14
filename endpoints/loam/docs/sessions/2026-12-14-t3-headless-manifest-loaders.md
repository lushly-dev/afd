# Shared plugin manifest step 8, headless Umbel

- Date: 2026-12-14
- Area: phase 5, bus, copilot and mounted servers
- Pull request: `t3/headless-manifest-loaders` for [#1208](https://github.com/lushly-dev/afd/issues/1208)

Loam packs [the Umbel app](../../apps/umbel/) from one manifest. D64's test relay,
the hosted relay and the desktop mount tests all use it. Each deployment supplies
the instance prefix, connection and exposure rules. The host discovers commands
from Umbel's enabled plugins through the existing hybrid loader.

On 2026-12-14, `loam app check` and `loam app pack` passed, and `loam deployment check`
accepted the example with a disposable token file. On Node 26, `node --test scripts/plugin-manifest.test.mjs`
passed all 60 tests. With the pinned Chromium headless shell installed in a temporary directory,
`pnpm -F @lushly-dev/loam-web test:mounted` passed all 31 tests and
`pnpm -F @lushly-dev/loam-web test:mounted:hosted` passed all four. The suites launched stock Umbel
on temporary workspaces and checked discovery, calls, prefix isolation, refused mutations,
invalid credentials, outage recovery and replay. Web, hosted and desktop type checks passed.
The desktop WebDriver suite was not run locally.
