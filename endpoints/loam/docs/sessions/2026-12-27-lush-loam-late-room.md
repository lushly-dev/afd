# Three parts that load when they are needed

- Date: 2026-12-27
- Area: phase 5's kernel chunks and phase 1's `surfaces` chunk
- Pull request: from `lush/loam-late-room`

The kernel's `late` and `late-settings` chunks and the chrome's `surfaces` were within 1% of their limits. What most
people do not use in their first minutes now loads later. No limit changed, and the first load is the same size.

| Part | Before | Now | Limit |
| --- | --- | --- | --- |
| `late` | 229,988 | 221,330 | 230,000 |
| `late-settings` | 149,762 | 148,239 | 150,320 |
| `surfaces` | 106,258 | 104,777 | 107,510 |

- **Background tasks.** `late/tasks.ts` keeps the definitions of the `task-*` commands, so a list of commands is the same. What they run
  is `late/task-runs.ts`. It loads once instances start and a mounted app is among them, or with the first call. A person with
  no task to see still gets none from `task-list`, as the title bar's watcher asks on each page, and it loads nothing. The answer is
  the same whether or not somebody else has one.
  There is one of it per kernel, so its locks hold for every call.
- **A boot settles old tasks itself.** The rows of the task table and their locks are `late/task-rows.ts`, which stays in `late`. So a
  boot waits for nothing new, and journals the same entries in the same order as before.
- **An agent pack's palette commands.** Their branch of `palette-run` is `settings/pack-run.ts`. It loads once the palette lists one, or
  with the first one run. A palette run made while it loads waits for it, so runs keep their order, and the journal says which
  prompt opened first. A replay opens, fills and refuses these from the record in `palette-run` itself, so it needs neither this part
  nor the pack.
- **The status button.** `loam-status-action` loads while the first app with one opens. Until it is here an item shows its value as text,
  changed in place. When it comes, the items are read again and only those with a command are made again.

## What a wait may meet

`late/on-demand.ts` is the one place a call to the kernel waits for a part. Two reviewers of the first version asked what can change
during such a wait, and it now has these rules. The wait itself asks whether a call is still wanted as that call goes on, so no
caller can leave it out:

- It ends after 10 seconds. The command then answers `LATE_COMMANDS_UNAVAILABLE`, as when the load fails, and an ordinary palette run
  that was waiting its turn goes on. A part that comes later serves the calls after it. Where one was asked for again, the first
  to come lets go of everybody who waits, in order. A hidden tab's timers are late, and a part that comes before one is used.
- A call goes no further once its workspace closed (`KERNEL_DISPOSED`), it was stopped (`CALL_ABORTED`) or somebody else signed in
  (`SESSION_CHANGED`). A palette prompt
  does not open over another project the person went to meanwhile (`SCOPE_MISMATCH`). A task still starts in the project it was
  asked in, whose access and archive are checked after the wait.
- An approval of a task, or a suggestion of one, is used up only once the part is here. Until then both stay as they were, to be
  given again. An approval that expires meanwhile runs nothing: the clock is read again as it is claimed, after its row is.
- A replay answers each refused call from its record.
- A load that failed is cleared once, by itself, and a part that is here is never replaced.

**Found on the way, and older.** A replay with no mounted server refused to open a task's prompt that had opened live, and one without
the pack answered a busy palette with "not found". Both now follow the record. A replay still offers a suggestion again after a
mounted command ran it, which is [#6163](https://github.com/lushly-dev/afd/issues/6163).

**Code held twice.** `palette-run` left out a run's journal sequence in three places and `late/index.ts` read both limit rows in two; each
is one function now. How experiments settle moved from `late/index.ts` to `settings/experiment-host.ts`, beside what it uses.
The inbox table's confirmation rows are read and written in `settings/confirmation-rows.ts`, which keeps `confirmations.ts` under
its 1,500 lines beside [#6126](https://github.com/lushly-dev/afd/issues/6126)'s fix.

`late/on-demand.test.ts`, `late/task-rows.test.ts`, `late/tasks.test.ts`, `late/packs.test.ts`, `chrome/src/apps/status-items.test.ts` and
`chrome/src/elements/status-action.test.ts` hold each of these, and `web/test/browser/apps/second-app.test.ts` the button's focus and name.
