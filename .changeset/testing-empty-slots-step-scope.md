---
"@lushly-dev/afd-testing": patch
---

A scenario no longer passes on data it did not check (#6249). An empty or inherited array slot fails `every`, matches nothing in `includes`, `containsMatch`, `containsAll` and `notContainsMatch`, and in `equals` equals only another empty slot. `minLength` and `maxLength` no longer format an array or object, which could run its getters, so a failure reports the length instead of the contents. `validateScenario` now refuses an invalid step `scope` and unknown keys on a step's `actor`, by the same rules and with the same messages as the YAML parser.
