# Loam browser polling on loaded hosts

- Date: 2026-12-31
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6592`, for [#6592](https://github.com/lushly-dev/afd/issues/6592)

Firefox, WebKit, hosted and mounted tests now use Chromium’s ten-second default for
`expect.poll`. Explicit timeouts still apply. On December 31, checked the poll sites
and the two editor walk configurations. Neither walk calls the `checklistFrame`
helper that contains the only poll in their shared support module.

On December 31, `pnpm -F @lushly-dev/loam-web` passed `test:firefox` (126 tests,
including the inbox case), `test:mounted` (65), `test:hosted` (228), `test:production`
(5), `test:mounted:hosted` (4) and `test:image` (3). I stopped a local `test:webkit`
probe after a modal test timed out on Linux. The required WebKit run is the pull
request’s macOS job. The Linux GTK port falls below Loam’s support floor (D174).
