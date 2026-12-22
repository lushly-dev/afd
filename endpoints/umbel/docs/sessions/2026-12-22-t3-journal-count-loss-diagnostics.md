# A short journal count in the shared-machines exit prints its evidence

- Date: 2026-12-22
- Area: phase 6, backends
- Pull request: on `t3/journal-count-loss-diagnostics` (Refs [#5413](https://github.com/lushly-dev/afd/issues/5413), slice 1; the issue stays open with `needs:repro`)

Run 5 A of the #5412 evidence counted 32 journal entries fewer than its successful calls. The cause
is unknown: the assertion printed the two heads and nothing else, and no log was kept. A journal
append that fails is logged while the command succeeds (D66), so the servers' logs are where a
cause would show.

When the count in `exit_backends/shared_machines.rs` is short, the test now stops both servers,
reads both logs to their ends and prints, before the unchanged assertion fails: the expected
entries and head delta; the rows above the first head with their lowest and highest sequence; the
rows of the warm-up and of each burst, by `at_ms`; each server's journal errors by phase, and
whether its log is complete; and how the number of logged losses compares with the number of missing
rows. The code is `exit_backends/journal_report.rs`. An error is shown as a fixed kind or its
SQLSTATE and its text is withheld, so no entry, token, key or connection string is printed.

The log reader in `support/hosted.rs` stopped at the first line that was not UTF-8. It now replaces
such bytes and reads on, and says when it did not reach the end.

There is no SQL between bursts, and no product code, assertion, burst count, threshold or refusal
changed. The case with two real servers (a trigger makes PostgreSQL refuse one append) showed that
the logged line carries a span before its target, which the synthetic lines had missed.

Left: slice 2, up to five extended runs, needs its own approval after this merges.
