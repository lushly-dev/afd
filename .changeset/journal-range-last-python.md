---
"afd-python": minor
---

### Added

- **`JournalRange.last`** ([#1597](https://github.com/lushly-dev/afd/issues/1597), parity with TypeScript's [#663](https://github.com/lushly-dev/afd/issues/663)): `await sink.read(JournalRange(last=n))` returns at most the last `n` entries between `from_seq` and `to_seq`, still in `seq` order, from `MemoryJournalSink`, `FileJournalSink` and `select_journal_range`, so `JournalRange(last=1)` gives the journal's last `seq`. A `last` past the range's length is the whole range; `0` is none. One that is not an `int` (a `bool` included), 0 or more, raises `ValueError`. The field defaults to `None`, so existing ranges read as before. A custom `JournalSink` that ignores `last` returns the whole range, whose last entries are the same; select with `select_journal_range` to honour it.
- **The `journal` 1.0 profile is advertised** ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#contract-advertisement)): with `JournalRange.last`, Python implements every `journal` capability, so `PYTHON_SUPPORTED_PROFILES` gains `"journal": "1.0"`, and a server whose middleware holds a journal middleware (`create_journal_middleware`, also inside `compose_middleware`) lists it in `_meta["dev.afd/contract"]`.
