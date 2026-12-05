---
'@lushly-dev/specimen-afd': patch
---

`specimen-contract`'s description says that a project with guide files is also held to `component-state@1`, and its output schema takes the contract's `rules` as a list with each finding's `property` and `story` (#4222).

Breaking for a reader of the output: `rules` is now a list of rule sets, `['fastbot-parity@1']` or `['fastbot-parity@1', 'component-state@1']`, where it was the string `'fastbot-parity@1'`.
