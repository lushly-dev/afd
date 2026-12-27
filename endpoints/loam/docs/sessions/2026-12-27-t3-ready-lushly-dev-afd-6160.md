# Stabilize two agents' pane mounted tests

- Date: 2026-12-27
- Area: phase 5, the copilot's panel
- Pull request: on `t3/ready-lushly-dev-afd-6160`, for [#6160](https://github.com/lushly-dev/afd/issues/6160)

Two tests in `endpoints/loam/packages/web/test/mounted/agent-log.test.ts` raced page drawing and
redraws:

- **Narrow-window wrap test** ("keeps the project whole in a narrow window, and calls in view in a
  low one"): reproduced `expected +0 to be 1` both when `loam-agents` switched to `mode="drawer"`
  and hid `.frame` before `side-drawer.js` opened `<dialog open>`, and when `.places` redrew via
  `replaceChildren()` between locating the item and measuring it. The test now records `ONE` on an
  earlier day so `placeWords` formats its full date from real data without editing the DOM, waits
  for `loam-agents dialog[open]`, finds and measures `.places li:last-child .at` in one atomic
  `evaluate` inside `expect.poll` until `lines > 0`, and asserts `lines === 1` alongside the real
  project and date text.
- **Person-change test** ("leaves the next person nothing of the last one's"): reproduced
  `expected true to be false` on the pre-#6144 single `.places.isVisible()` read when
  `requestAnimationFrame` was slowed. Confirmed `#forget()` clears `.places` children synchronously
  (no stale agent stays readable; `connection-list` filters by current person and `#titled` guards
  in-flight reads), while `?hidden` applies on FAST's next `rAF`. Commit `f5e72c24e` (#6144)
  already updated line 850 on `main` to poll `.places.isVisible()`.

Verified on 2026-12-27 on Linux (pinned to 4 CPUs with `taskset`): both tests passed 20/20 times
in a row under 4-CPU load and 20/20 times under slowed `rAF`, delayed `side-drawer.js`, and
continuous `.places` redraws; breaking `.places li` `flex-wrap: nowrap` failed with `expected 2 to
be 1`, and leaving `placed` true on sign-in failed with `expected true to be false`.
