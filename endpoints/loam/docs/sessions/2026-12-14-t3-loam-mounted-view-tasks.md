# Loam: a mounted view waits for its own long command as a task

- Date: 2026-12-14
- Area: phase 5, bus, copilot and mounted servers
- Issue: [#4944](https://github.com/lushly-dev/afd/issues/4944), part 2 of 2 (part 1 landed in #5119)
- Branch: `lush/mounted-view-tasks`
- Decision: the way to wait was chosen by the Factory Orchestrator, for the Chief of Staff, on 2026-12-14: the
  view's own `tools/call` runs a task-capable command as a task and answers its result, with the original call's
  authorization, the task confined to that instance, and no grant exception or task method for a page.

Changes:

- `endpoints/loam/packages/kernel`: `apps/mounted-view-task.ts` creates the task on the instance's own
  transport and reads it until it ends; `apps/mounted-call.ts` marks its own view's call (`VIEW_TASK`), and
  `apps/mounted.ts` takes that path only for such a call of a command its task host calls eligible. The mailfix
  scenario gained an opt-in MCP Tasks lane and reports a command's `task` in `afd-detail`.
- `endpoints/loam/packages/web`: the view fixture server gained a task-capable `picture-render` that takes as long
  as it is told, MCP Tasks for its one named caller, and the Chromium suite a 61-second case.
- Phase 5's 9.3: the #4944 amendment's item 2 records the way chosen, its limits and its checks.

Review: Claude Opus 5.5 and Gemini 4 Neon (high) on the first commit; their two blockers (a read failure that
offered a running mutation again, and a long task starving a confirmation's hold) and the improvements were fixed,
then a focused Opus re-review found nothing that broadens permissions and five improvements, fixed or recorded in
the pull request's findings.

Verified 2026-12-14: `late/mounted-view-calls.test.ts` and `apps/` (538 tests), kernel `tsc`, and
`web/test/browser/apps/mounted-view.test.ts` in Chromium (8 of 8, the 61-second case in 64 s). The kernel's full
suite passed but for `builder/check.test.ts`'s P7-A5 2 MiB timing case at a host load near 42, outside this change.

Left: no kernel test drives a confirmation's hold, a rediscovery or a hold-wait timeout through a running view task;
the helper's tests cover each end.
