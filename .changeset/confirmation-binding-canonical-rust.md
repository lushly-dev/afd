---
"afd-rust": minor
---

### Breaking changes

- **`afd::server::confirmations::confirmation_binding` now returns `Result<Vec<u8>, String>`** ([#3170](https://github.com/lushly-dev/afd/issues/3170)): it encodes through `crate::canonical::exact` and refuses numbers that cannot be encoded unambiguously as canonical JSON (such as integers beyond ±2^53 that a 64-bit float cannot hold exactly), matching `afd::input_digest` and `afd::canonical_json`.

### Fixed

- **Confirmation and up-front call bindings use exact shared canonical JSON** ([#3170](https://github.com/lushly-dev/afd/issues/3170)): confirmation state bindings, confirmation question digests and up-front approval call bindings now encode through `crate::canonical::exact`, sorting object keys by UTF-16 code units, spelling numbers as JavaScript does (`1.0` as `1`, `-0.0` as `0`, `1e21` as `1e+21`), and refusing unbindable unsafe integers (`VALIDATION_ERROR` for confirmations; `APPROVAL_UNAVAILABLE` with `input-not-canonical` for up-front approvals) so distinct integers can never collide.
