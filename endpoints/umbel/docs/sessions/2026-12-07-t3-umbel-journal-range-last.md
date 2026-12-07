# The workspace journal sink honours `JournalRange.last`

- Date: 2026-12-07
- Area: every other area
- Pull request: [#4581](https://github.com/lushly-dev/afd/pull/4581), on `t3/umbel-journal-range-last`

[#4123](https://github.com/lushly-dev/afd/issues/4123): #1597 gave the `afd` crate's
`JournalRange` a `last`, at most that many of the range's entries, the last ones, in `seq` order.
Umbel's segmented sink, `read_range` in `src/journal.rs`, filtered by `from` and `to` only, so
`read(JournalRange::new().last(n))` returned the whole range. It now keeps at most `last` entries
while the closed segments and the active file stream past, so a tail read holds no more than it
returns; `last(0)` reads none. The host's own sink chain passes its caller's range down to the
same function, so it honours `last` too; no caller passes `last` yet, and a read without it is
unchanged.

The issue also asks the sink to refuse a bad `last`, as the `afd` sinks do. In Rust `last` is an
`Option<u64>`, so there is no bad value to refuse; the `afd` crate's own sinks refuse none either.

`journal_lifecycle`'s monotonic-seq test, whose journal has rotated segments, now reads six ranges
with `last` and checks each against `JournalRange::select` over the full read. Without the change
its first case returned seqs 1 to 10 for `last(3)`.

Verified on macOS 2026-12-07: that test, `cargo fmt --all --check` and
`cargo clippy -p umbel --all-targets`.
