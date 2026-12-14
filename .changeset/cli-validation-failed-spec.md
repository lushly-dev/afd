---
"afd-spec": patch
---

[`spec/error-codes.md`](https://github.com/lushly-dev/afd/blob/main/spec/error-codes.md#other-codes-a-result-can-carry) lists the TypeScript CLI's own codes: `afd validate` and `afd validate --surface` fail with `VALIDATION_FAILED` (not retryable) when the inspected server does not pass, with the report in `error.details`. It is distinct from the catalog's `VALIDATION_ERROR`, which refuses the caller's input, and stays outside the shared catalog because only the TypeScript CLI emits it ([#5029](https://github.com/lushly-dev/afd/issues/5029)).
