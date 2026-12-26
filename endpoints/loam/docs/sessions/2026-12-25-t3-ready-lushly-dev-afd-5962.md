# The editor walk can move to the daily run

- Date: 2026-12-25
- Area: every other area
- Pull request: on `t3/ready-lushly-dev-afd-5962`

Step 1 of [#5962](https://github.com/lushly-dev/afd/issues/5962), which lands switched off. `Editor walk, shard 1 to 3 of
3` in `loam.yml` runs as before until the repository variable `LIGHT_MERGE_TESTS_STEP_1` is `on`.

- **With the switch on,** a pull request or merge group runs the walk only when it changes `packages/web`,
  `packages/chrome`, `packages/kernel`, `packages/sdk`, an app, `loam.yml` or the rule itself. `scripts/policy/moved-tests.json` lists those paths.
- **The daily and manual runs keep it,** so the exit check still finds its titles. The long walk is as it was.
- **A release runs it** on the commit it publishes, through `full-set.yml`.
- **A local `pnpm verify` still runs it,** whatever the switch says.

Verified on 2026-12-25 on Linux by `scripts/moved-tests.test.mjs` and `scripts/repository-contract.test.mjs`.
