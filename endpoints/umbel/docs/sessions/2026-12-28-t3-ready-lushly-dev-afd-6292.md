# Fewer archive reads during Ideas export

- Date: 2026-12-28
- Area: the ideas plugin and its host records
- Pull request: on `t3/ready-lushly-dev-afd-6292` for [#6292](https://github.com/lushly-dev/afd/issues/6292)

`ideas-export` hashes the canonical array one entry at a time. It checks the size of a
possible last page with placeholder counts before reading the archive. If the width of
the counts can decide the fit, it measures the real manifest to preserve page boundaries.

On 2026-12-28 a release-mode handler benchmark exported 10,000 synthetic ideas with a
1,000-item limit and a 100,000-byte budget. Three trailing pages needed shortening.
Across five interleaved runs per variant, deferring the scan alone cut median time from
2,287 to 1,753 ms. Streaming alone cut median peak RSS from 37,588 to 25,724 KiB.
All variants produced the same digest. The scan regression test counted six scans on
the base. The digest test compares against the original canonical array for an empty
archive and after adding each kind in turn.
The plugin check is `cargo test --locked -p umbel-plugin-ideas --no-fail-fast` in `endpoints/umbel`.
