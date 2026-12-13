---
"@lushly-dev/specimen": patch
---

`contract` no longer counts a story's `parameters.docs.description` or `parameters.a11yException` as present when it is set to `undefined` or is blank, so such a story is reported as `MISSING_DOCS_DESCRIPTION` or `UNDOCUMENTED_A11Y_EXCEPTION` ([#4762](https://github.com/lushly-dev/afd/issues/4762)).
