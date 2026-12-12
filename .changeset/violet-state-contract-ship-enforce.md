---
"@lushly-dev/violet-elements": minor
---

Ship `state-contracts.json` and enforce `component-state@1` by default across `@lushly-dev/violet-elements` (Controls phase C6, #4227 / #2489).

- **New export `./state-contracts.json`:** generated from `src/**/*.guide.json` via `pnpm state-contracts:build` (`scripts/state-contracts.mjs`), containing the 33 components with declared `state` entries (`version: 1`, `library: "violet-elements"`, keys sorted alphabetically) for consumers such as `@lushly-dev/afd-view-state`'s `bindControl` and `bindViewState`. Checked for drift in `pnpm build` and `pnpm test:stories`, and verified in packed exports (`verify:exports`).
- **Full `component-state@1` enforcement:** `specimen.config.json` sets `contract.state.default` to `"error"`, holding every component on the state contract list to the rules.
- **Remaining `stateless` declarations and guides:** `violet-tooltip`, `violet-progress`, `violet-color-swatch`, `violet-data-grid` and its six cell editors, `violet-gantt` and `violet-file-explorer` declare `stateless` (composite widgets and tree expansion tracked in #4977; fields' popups in #4978; overlay `toggle` rename in #4979; combobox `value` in #4980).
