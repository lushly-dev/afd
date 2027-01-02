---
"afd-rust": patch
---

### Fixed

- **`replay_journal` reports divergence even when `max_differences` is zero** ([#6804](https://github.com/lushly-dev/afd/issues/6804)). Previously, `max_differences = 0` skipped result comparison and treated the empty difference list as `ReplayStatus::Same`. `max_differences` now limits only how many differences are listed per entry, independently of whether the replayed result diverged.
