---
"afd-cpp": minor
---

### Changed

- **Breaking (ABI):** `JournalRange` gained `last`, after `to`, and `CommandRegistry` a private member ([#1597](https://github.com/lushly-dev/afd/issues/1597)). Designated initializers compile unchanged; binary consumers must rebuild.

### Added

- **`JournalRange::last`** ([#1597](https://github.com/lushly-dev/afd/issues/1597), parity with TypeScript's [#663](https://github.com/lushly-dev/afd/issues/663)): `sink->read({.last = n})` returns at most the last `n` entries between `from` and `to`, still in `seq` order, from `MemoryJournalSink`, `FileJournalSink` and `select_journal_range`, so `{.last = 1}` gives the journal's last `seq`. A `last` past the range's length is the whole range; `0` is none. The built-in sinks' `read` fails for a negative one with the message `afd::journal_range_error` (new) gives, which a custom sink can return too; `select_journal_range` selects none for it. A custom `JournalSink` that ignores `last` returns the whole range, whose last entries are the same; select with `select_journal_range` to honour it.
- **A journal middleware is detected for the `journal` profile** ([`spec/tool-strategies.md`](https://github.com/lushly-dev/afd/blob/main/spec/tool-strategies.md#contract-advertisement)): `create_journal_middleware` (also inside `compose_middleware`) is now recognised as approval middleware is, and the new `CommandRegistry::has_journal_middleware()` reports it; `afd::mcp::StdioServer` lists `journal` in `_meta["dev.afd/contract"]` when the registry holds one and `cpp_supported_profiles` lists the profile. It does not yet: `single.journal-secret` stays partial until [#3233](https://github.com/lushly-dev/afd/issues/3233), so C++ does not advertise `journal` 1.0.
