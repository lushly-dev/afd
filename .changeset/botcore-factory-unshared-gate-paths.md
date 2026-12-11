---
"lushly-botcore": patch
---

### Changed

- botcore-factory: added `unshared_gate_paths` to `FactoryConfig` (`[plugins.factory]`) so a `gate_paths` entry such as `endpoints/botcore/plugins/botcore-factory/**` stays repair-protected (still requiring `gate-allow`) while going through the ordinary `units` comparison when `main` moves instead of invalidating every validated branch. `shared_paths` always wins, unlisted gate paths keep forcing a rerun, and when `main`'s move touches an `unshared_gate_paths` path a waiting branch whose own diff touches `shared_paths` or `gate_paths` still validates again regardless of cached `units` (lushly-dev/afd#4906).
