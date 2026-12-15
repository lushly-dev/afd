---
"@lushly-dev/afd-testing": patch
---

Align `getValueAtPath` in `step-references.ts` with `evaluator.ts` and share one implementation across both, so step references and expectation paths resolve hyphenated bracket array properties (`line-items[0].name`), numeric dot segments (`line-items.0.name`), bare bracket segments (`line-items.[0].name`), and array `.length` while reading own properties only and rejecting prototype properties and invalid array segments ([#5258](https://github.com/lushly-dev/afd/issues/5258)).
