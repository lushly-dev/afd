---
"@lushly-dev/afd-testing": patch
---

Clamp `setTimeout` delays to `2,147,483,647` ms (~24.8 days) in `CliWrapper`, `runScenario`, and `scenarioEvaluate`, so timeouts above 24.8 days count as that maximum instead of overflowing and expiring after 1 ms (#6218).
