---
"afd-spec": patch
---

Add the `atomic-batch` 1.0 profile ([`spec/atomic-batch.md`](./atomic-batch.md)) and shared test vectors ([`spec/vectors/atomic-batch.json`](./vectors/atomic-batch.json)) ([#276](https://github.com/lushly-dev/afd/issues/276)):

- **Opt-in semantics**: `BatchOptions.atomic` (default `false`), up-front validation, sequential execution, reverse-order undo rollback as ordinary calls, read-only skipping (`mutation: false`), stop-at-first-undo-failure reporting (`summary.atomic`, `summary.rolledBack`, `summary.notRolledBack`), `<key>:undo:<j>` idempotency keys, and deadline/cancellation uncertain-outcome reporting.
- **Support signal and compatibility**: hosts advertise `"atomic-batch": { "version": "1.0" }` in `_meta["dev.afd/contract"].profiles` and `options.properties.atomic` on `afd-batch`; clients refuse `atomic: true` locally with `UNSUPPORTED_OPTION` against older hosts. Ordinary batches and unknown batch options stay unchanged.
