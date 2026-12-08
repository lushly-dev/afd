---
"lushly-botcore": patch
---

### Fixed

- `botcore-factory` `lane-stop` now asks the lane to end with SIGTERM and kills what is left of its process tree only if the lane is still running 10 seconds later, instead of sending SIGKILL at once. A service manager reads a lane that ended on SIGTERM as a clean stop, so a plain stop of an idle lane under systemd no longer leaves the unit `failed`. Every process is killed only while its pid and start time still match what was read before the signal, so a reused pid is never killed (#4627).
- The factory gateway's `branch-push` on the lane and owner routes now replaces a branch that holds only a closed or merged pull request's head, opened by the factory or the owner, when no pull request on that branch is open, instead of refusing `NOT_FAST_FORWARD`. A closed attempt's leftover branch no longer blocks a cell's validated, rebased head after the lane has spent a full validation on it. The gateway reads that branch's own pull requests, however old; GitHub keeps the old head under `refs/pull/<n>/head`, and the result reports it as `replacedAbandoned`. A branch that moved past the closed head, one with an open pull request, or one another person's pull request left is still refused, and the refusal now names the branch's tip to merge (#4626).
- `botcore-factory`'s mypy run now passes when it checks for macOS as well as Linux and Windows (#4415).
