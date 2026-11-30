---
"afd-rust": minor
---

### Breaking changes

- **`JournalRange` is `#[non_exhaustive]`** ([#1597](https://github.com/lushly-dev/afd/issues/1597)), so a struct literal or an exhaustive pattern outside the crate no longer compiles. Build a range with `JournalRange::new()` (the same as `all()` and `Default`) and the chained `const` setters `.from(seq)`, `.to(seq)` and `.last(n)`, or `between(from, to)`: `JournalRange { from: Some(3), to: None }` becomes `JournalRange::new().from(3)`. Reading the public fields still works, and a later field is no longer a breaking change. A custom `JournalSink` that filters with `range.contains` should call `range.select`, which applies `last`.

### Added

- **`JournalRange.last`** ([#1597](https://github.com/lushly-dev/afd/issues/1597), parity with TypeScript's [#663](https://github.com/lushly-dev/afd/issues/663)): `sink.read(JournalRange::new().last(n))` returns at most the last `n` entries between `from` and `to`, still in `seq` order, from `MemoryJournalSink`, `FileJournalSink`, `AsyncFileJournalSink` and `JournalRange::select`, so `.last(1)` gives the journal's last `seq`. A `last` past the range's length is the whole range; `0` is none. It is a `u64`, so no value is refused.
- **The `journal` 1.0 profile is advertised** ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#contract-advertisement)): with `JournalRange.last`, Rust implements every `journal` capability, so `RUST_SUPPORTED_PROFILES` gains `("journal", "1.0")`, and `McpServer` lists it in `_meta["dev.afd/contract"]` when its registry has a recorder (`CommandRegistry::set_journal`).
