---
"lushly-botcore": patch
---

### Fixed

- **The factory lane no longer pauses on a machine that passed its `expiresAt`** in machine mode (#4321). On a `main-moved` re-run it reuses the warm machine only while its `expiresAt` is ahead by the run's longest time (an unused one, held across a refused start, while it has not expired), judged on the clock when it reads the machine, and otherwise destroys it and makes a new one; it treats Loam OS's `MACHINE_EXPIRED` from `run-start` as a reason for a new machine; and it answers `MACHINE_HELD` on an expired machine with an unforced `machine-destroy`, which releases it only once the container is confirmed gone, holding the branch while the removal runs instead of pausing.
