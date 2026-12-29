# Batch document reads for filesystem sources

- Date: 2026-12-28
- Area: every other area
- Pull request: [branch search](https://github.com/lushly-dev/afd/pulls?q=head%3At3%2Fready-lushly-dev-afd-6291), on `t3/ready-lushly-dev-afd-6291`

For [#6291](https://github.com/lushly-dev/afd/issues/6291), export compares listed metadata
with the folder before opening documents for writes. Staff approved checking **all** sidecar
IDs in batches at the end because an earlier page can lose documents during export.
Import compares summaries and keeps the revision guard. Sync and status check visibility
in batches, before deletion and after writes.

On 2026-12-28 the two 200-file counting tests failed on the base and passed with batching
in `cargo test --locked --test it` in the plugin. The existing deletion-between-pages case
passed unchanged. The pull request records the 2,000-file CLI timings and final checks.
