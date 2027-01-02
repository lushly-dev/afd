---
"@lushly-dev/specimen": minor
"@lushly-dev/specimen-afd": minor
---

Record `absent: true` on `ExpectationRecord` for absent event expectations so coverage claims on `event:<name>` stay `asserted` when only an `absent: true` expectation ran, and record the matching capture's own checkpoint in event coverage evidence (#6732).
