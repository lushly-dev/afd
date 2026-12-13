---
"@lushly-dev/afd-view-state": minor
---

Add tag-based state-contract loading (`parseControlContracts`, `isStateContractsDocument`, `StateContractsDocument`, `ControlContractsInput`) and `BindControlsOptions.stateContracts` to `@lushly-dev/afd-view-state/controls` so `bindControls(..., { stateContracts })` accepts a library's shipped `state-contracts.json` (version 1) directly, support companion `also` events and `multiple` choice mode (`selectedValues` / `multipleProperty`) on `ControlContract`, latch `secret` on custom elements with `type="password"`, and infer `text` format from custom-element `type` attributes (`email`, `date`, `time`, `color`).
