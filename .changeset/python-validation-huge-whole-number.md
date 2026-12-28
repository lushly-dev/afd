---
"afd-python": patch
---

### Fixed

- **Input validation** refuses a whole number too large for a float, such as 1 followed by 320 zeros, with the field's path in `details`. It used to raise `OverflowError`, so the caller got `VALIDATION_ERROR` without `details` and the server logged an exception. A `multipleOf` check whose division passes the float range raised the same way, and is now refused as `not_multiple_of`. An `integer` field given a number past the float range, `1e320` included, now reports `expected: "number"`, as `spec/validation.md` says, not `"int"` (#6331).
