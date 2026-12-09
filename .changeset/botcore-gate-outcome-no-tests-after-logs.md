---
"lushly-botcore": patch
---

### Fixed

- `gate-outcome-collect` reads the failed jobs' logs before the jobs of attempts that ran no tests (`startup_failure`), not only before the passed ones. A 7-day rebuild held over a thousand such attempts ahead of the first passed one, so a collection limited to 1,000 requests took several hourly runs to reach the failed logs (lushly-dev/afd#4799).
