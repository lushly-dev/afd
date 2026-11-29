---
"afd-python": patch
---

### Fixed

- **Confirmation and up-front approval call bindings use exact shared canonical JSON** ([#3170](https://github.com/lushly-dev/afd/issues/3170)): `afd.server.confirmations.confirmation_binding` now encodes through `afd.core._canonical_json.canonical_json` instead of `json.dumps(sort_keys=True, default=str)`, so object keys sort by UTF-16 code units, numbers spell as JavaScript writes them (`1.0` as `1`, `-0.0` as `0`, `1e21` as `1e+21`), and unbindable inputs (such as integers beyond ±(2^53 − 1) or non-finite floats) fail closed with `VALIDATION_ERROR` (`reason: "input-not-canonical"`) instead of colliding. Up-front `afd-batch`/`afd-pipe` approval call bindings drop the `json.dumps` fallback and refuse unbindable requests with `APPROVAL_UNAVAILABLE` (`reason: "input-not-canonical"`).
