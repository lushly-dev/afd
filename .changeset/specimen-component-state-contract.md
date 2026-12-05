---
'@lushly-dev/specimen': minor
---

The story contract gains a second rule set, `component-state@1`, for projects with guide files (Controls phase C1, #4222). A guide file declares a component's `state`, one entry per property (`binds`, `event`, `also`, `personMethods`, and `lifecycle` with `reasons` for an overlay's `open`), or says why it has none in `stateless`, and `specimen-validate` checks each property, event and method against the manifest. `person()` and `script()` join `claim()` in `@lushly-dev/specimen/evidence`: a play changes a declared property as a person would, or assigns it from script, and the evidence's new `state` channel records the events from the host. Nine codes, from `MISSING_STATE_DECLARATION` to `STATE_WRITE_NOT_QUIET`, report at `"warning"` unless `specimen.config.json`'s `contract.state` sets a default or lists tags held at `"error"`. Findings gain `property` and `story`.

Breaking for a reader of the contract's output: `ContractRun.rules` is now a list of rule sets, `['fastbot-parity@1']` or `['fastbot-parity@1', 'component-state@1']`, where it was the string `'fastbot-parity@1'`.
