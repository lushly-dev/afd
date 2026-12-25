---
"@lushly-dev/afd-testing": patch
---

Fail a scenario's `equals` or `includes` when the result lacks an expected field and holds another field whose value is `undefined`. A field whose value is `undefined` is now left out of the comparison, as JSON leaves it out, so `{ id: 't1', note: undefined }` equals `{ id: 't1' }` (#5730).
