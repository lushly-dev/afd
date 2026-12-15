---
"lushly-botcore": minor
---

### Added

- **`botcore-factory`** lets the AFD lane retry an unchanged, verified pull request once after a documented PostgreSQL 19 timing failure in the merge queue. The lane records the attempt before sending and checks the queue after a lost reply or restart (#5298).
