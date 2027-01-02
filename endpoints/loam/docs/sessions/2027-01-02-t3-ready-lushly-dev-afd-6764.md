# Violet editor clears deleted node and token selections in the inspector

- Date: 2027-01-02
- Area: every other area
- Branch: `t3/ready-lushly-dev-afd-6764` for [#6764](https://github.com/lushly-dev/afd/issues/6764)

Deleting the selected node or token in Loam's Violet app left `token-tree-editor` with a stale
`selectedToken` and never published the fallback node or cleared selection to `selection-bus` or
`loam-editor-selection`, so `token-tree-inspector` stayed on the deleted target and showed an error
or old value. `TokenTreeEditor` now tracks node refreshes independently from local view loads
(`#refreshTurn` vs `#viewTurn`), clears `selectedToken` and publishes the fallback node (or `null`
when no nodes remain) when the selected node disappears, verifies `selectedToken` against
`violet-token-resolve` across filtered, truncated, and non-Tokens views after document refreshes
without clearing tokens that are merely hidden by a filter, and invalidates pending requests in
`disconnectedCallback()`.

Verified on 2027-01-02 with Biome, `pnpm check`, `@lushly-dev/loam-app-violet` build/typecheck/
`lint:tokens`/unit tests (44/44), `test:specimen` (including the 7 paired Chromium tests in
`test/inspector-selection.test.ts` proven `failed-as-expected` against base `b5fdbeb91fef`), and
`pack`.
