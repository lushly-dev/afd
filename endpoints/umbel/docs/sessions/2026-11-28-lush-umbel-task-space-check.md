# A task's space, re-checked on every poll

- Date: 2026-11-28
- Area: phase 5, auth and hosted
- Pull request: [#3231](https://github.com/lushly-dev/afd/pull/3231), on `lush/umbel-task-space-refuse`

Both reviews of the #2506 change (GPT-6.2 Astra and Claude, 2026-11-28) found that `tasks/get`
did not re-check the task's own space: the resolver accepts a command the caller may use in any
served space ([#3011](https://github.com/lushly-dev/afd/issues/3011)). AFD's task store now sees
each `tasks/*` caller ([#3067](https://github.com/lushly-dev/afd/pull/3067)), and since
[#3153](https://github.com/lushly-dev/afd/pull/3153) the validated input at creation, with the
power to refuse a task inline. Umbel's shared store uses both:
- it refuses a task in a space its caller cannot read before the task exists, with the access
  check's own answer;
- it refuses a call naming several `spaces` (`TASK_SPACES_UNSUPPORTED`);
- on every poll it hides a task whose space its caller may no longer read, before any write the
  read makes.

A new task at either limit first finishes the working tasks of dead processes as `TASK_LOST`, so
they hold no slot. The phase 5 specification has a section for it (Amendments from #3011).

An earlier version, which kept the space check in Umbel alone, failed five rounds of GPT-6.2
Astra review. Each round's blockers came back to the store guessing the task's space from the raw
input while the runtime resolved it later, so the owner decided to fix it at the source in AFD
(#3153). This version builds on that.

Verified 2026-11-29 on Windows with a private temp folder:
- Umbel's suite (1182 integration, 422 unit and 64 log tests);
- the knowledge plugin's 282;
- clippy with and without default features;
- `pnpm verify` on `main` `6fe5f5090`, all 26 steps.

GPT-6.2 Astra passed it in round 6, every earlier blocker fixed with a regression.
