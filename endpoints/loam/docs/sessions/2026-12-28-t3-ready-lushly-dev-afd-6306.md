# Search keeps the best match highlighted

- Date: 2026-12-28
- Area: phase 4, settings, experiments, notifications, overlays
- Pull request: branch `t3/ready-lushly-dev-afd-6306`

For [#6306](https://github.com/lushly-dev/afd/issues/6306), search highlights the first result even when it is dimmed. The search field points to that result so a screen reader can read its reason. Enter leaves search open.

On December 28 the connected rail Chromium test failed on the old highlight and passed with the fix. It checks the accessible reason, Enter without a project and opening Stationer after choosing a project. The web bundle passed its existing limits.
