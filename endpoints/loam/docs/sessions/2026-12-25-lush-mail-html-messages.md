# The content frame for HTML someone else wrote (Mail's N1)

- Date: 2026-12-25
- Area: phase 1, app platform; Mail's steps F7l and F7m
- Pull request: [#6097](https://github.com/lushly-dev/afd/pull/6097), for [#6080](https://github.com/lushly-dev/afd/issues/6080)

A native app can show HTML it was given by someone else, such as a mail message, with the kit's
`loam-content-frame` (D256, SDK 0.3.0). Mail's thread view is its first user.

- **The page** (`packages/web/public/sandbox/content.html` and `content.js`) is on the sandbox's
  origin. It takes the HTML over a port, removes what loads, runs or navigates, and puts the rest in
  an inner frame that may run no script, under a policy that allows only its own styles and `data:`
  images. It answers with one number, the content's height.
- **The element** (`packages/chrome/src/apps/content-frame.ts`) is a lazy chunk of its own. It says
  `loam-content-ready` or `loam-content-unavailable`, and an app shows text for the second.
- **The app's port** gains `sandboxOrigin`, which the kit's loader gives the element. A deployment with
  no sandbox has none. A worker app is not given the element.

Verified on Windows (Hero, Node 26.13.1): the mail engine's `cargo fmt --check`, both clippy runs
and both `cargo test` runs (836 tests, and 850 with `test-doubles`); the mail, Violet and Health
apps' build, `typecheck`, `lint:tokens`, tests and `pack`; `loam.yml`'s local steps, with Loam's own
Chromium (824), Firefox (66), hosted (227) and mounted suites; `loam-desktop.yml`'s local steps;
`packages/desktop/test/mail.test.ts` in the real Windows app, with A-T12 and A-T13; the scenarios
with `--tag f7m`. Three models reviewed the first version (20 findings, 14 of them distinct) and one
the fixes (4); all are fixed, and each fix with a test was shown failing without it (`findings.mjs
prove`). Not run locally: WebKit, the Linux and macOS desktop suites and the installers.
