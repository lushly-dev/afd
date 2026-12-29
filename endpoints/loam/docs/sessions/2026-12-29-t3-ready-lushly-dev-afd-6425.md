# Loam app checks and sign-off length

- Date: 2026-12-29
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-6425`, for [#6425](https://github.com/lushly-dev/afd/issues/6425)

Route readers and commands run with empty input share a check for required values behind local schema
references. A repeated reference reuses the result and a cycle stops. App checks now distinguish a
folder named `constructor` from a symbolic link. Settings use the form's character count so the
person can correct overlong text without losing an emoji.

On 2026-12-29 the focused manifest, CLI and Chromium settings tests reproduced all three problems
before the fixes and passed afterward. The web budget passed with `late-settings` at 149,791 of
150,320 bytes.
