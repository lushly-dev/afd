---
"lushly-botcore": minor
---

### Added

- **`botcore-factory`'s machine-mode `validated` records carry `peakAnonGb` and `oomKills`** beside `peakMemoryGb`, from Loam OS's `machine-get` (`machine.usage`). `peakMemoryGb` there is the machine's `memory.peak`, which counts the page cache and so reads as the whole limit on a full validation; `peakAnonGb` is the most memory the kernel cannot give back, a sampled lower bound on the run's real demand (lushly-dev/afd#4524). A held memory stop's `rerun` record carries them too.

### Changed

- **The lane holds a branch whose Loam OS run was stopped at the machine's memory limit instead of ejecting it** (lushly-dev/afd#4524). It destroys the machine, requeues the branch (`rerun` `memory`) and pauses with `lane-error`, naming the limit and the demand, so the operator raises the lane size's memory or resumes. This applies to a stop in install as well as in validate; a stop in install was ejected as `entry-invalid` before. A second memory stop at the same head, whatever the base, ejects it as before, so a branch that always needs more cannot hold the lane in a loop.
