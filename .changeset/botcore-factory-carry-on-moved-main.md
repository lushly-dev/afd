---
"lushly-botcore": patch
---

### Changed

- botcore-factory: a lane that validates in Loam OS machines and whose adapter sets the new `revalidate` command no longer runs the whole validation again when main moves under a passed branch. It keeps that attempt's last full pass as the anchor. The rerun runs `revalidate` with `{carry_from}`, the anchor's head, and `{moved}`, every file the new merged head differs from it in. The push's verify-record check gets the anchor's record as `--prior`. A refusal, or an anchor whose run cannot be read, requeues the branch `verify-mismatch` for a full validation and never ejects it. Without `revalidate`, reruns are unchanged (lushly-dev/afd#4789).
