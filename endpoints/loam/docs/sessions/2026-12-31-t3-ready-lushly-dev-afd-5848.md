# Violet inspector edits through aliases

- Date: 2026-12-31
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-5848` for [#5848](https://github.com/lushly-dev/afd/issues/5848)

Lineage now reports the type after following aliases in the selected node. The inspector
keeps numeric edits numeric and shows a suggestion when it cannot resolve the target.
Existing text values are unchanged.

On December 31 the Chromium inspector test reproduced text exports on main and passed
with the fix for one and two aliases, numeric-looking text and a missing target.
