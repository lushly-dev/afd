---
"lushly-botcore": patch
---

### Changed

- **The gate-outcome collector reads a proof's `timed-out` result**: a check that `findings.mjs prove` stopped at its step time limit. It is counted under `proofs` by result and, like any result but `failed-as-expected`, leaves a `check-added` decision `check-unproven` (#3665).
