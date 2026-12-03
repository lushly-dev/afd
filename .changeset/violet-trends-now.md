---
"@lushly-dev/violet-afd": patch
---

`analyze.trends` with no `until` now includes a check or change made in the same millisecond as the call: the range's reads end one millisecond past now instead of at now, which every store treats as exclusive, and the days listed run to the same end, so a call made exactly at midnight lists that day (#3925).
