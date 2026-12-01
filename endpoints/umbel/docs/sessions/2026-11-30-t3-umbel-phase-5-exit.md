# Phase 5's exit confirmed

- Date: 2026-11-30
- Area: phase 5, auth and hosted
- Issue: the exit of [#3196](https://github.com/lushly-dev/afd/issues/3196), on `t3/umbel-phase-5-exit`

Step 12's probes found leaks: #3295, #3296 and #3297 (two cases), and in their reviews #3406, #3415 and #3416. All of
them are fixed or accepted by the owner. The owner asked for a last read of the exit test before confirming the exit.

- **The run.** `cargo test -p umbel-first-party --test it -- exit_hosted:: hosted_leaks:: hosted_not_request_path::`, as
  `umbel.yml`'s `hosted` job runs it, on `main` at `4f283bb9d`, with `umask 077` and a mode-700 `TMPDIR`: 25 passed,
  0 failed, none ignored.
- **The read.** Each of section 14's ten points has its case. Points 1 and 3 are `discovery_and_token_rules`; 2 is
  `results_are_filtered_for_their_users`; 4 is `scopes_and_spaces`; 5 and 9 are `person::approval_over_mcp` and
  `person::forget_at_a_terminal_still_holds_after_the_person_page`, as step 12 amended point 9; 6 and 7 are the two
  `tasks::` cases; 8 is `gateway::gateway_mode_on_a_pinned_channel`; 10 is `local::`. The leak probes (15 cases) and
  `the_curator_is_not_in_the_hosted_request_path` run with them, and no case under them is ignored.
- **On `main`**, `umbel.yml`'s push [run 46518194724](https://github.com/lushly-dev/afd/actions/runs/46518194724) at `7273973a8` passed with its "Umbel hosted exit" job green: section
  14's evidence. (The merge queue's run at `4f283bb9d` skipped the hosted job, so the local run above is beside it.)
- **The owner confirmed** the exit on 2026-11-30. Phase 5's row, its overview line, step 12's line and the
  specification's status block say so. Phase 7 now waits on phase 6's exit alone, and D234's preview binary and image
  on the first hosted install plan's steps.
- **D233** now records the cost the owner accepted on keeping #3415's rule in local mode (`auth.mode = none`): a
  second local agent, or a library call with no principal, no longer reads another's old plugin events through the
  space.
