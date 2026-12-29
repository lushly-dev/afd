# Memory writes, confirmations and pack reads in the SDK test host

- Date: 2026-12-29
- Area: the plugin contract, worlds and the component journal
- Pull request: [Find by branch](https://github.com/lushly-dev/afd/pulls?q=head%3At3%2Fready-lushly-dev-afd-6375), on `t3/ready-lushly-dev-afd-6375`

For [#6375](https://github.com/lushly-dev/afd/issues/6375), the in-memory test host accepts
dot segments in pack paths and checks memory batches with the store's validator. It records
creation before invalidation and rejects confirmations of another person's records or of
flagged, transcript or person records. Tests can set writer tokens and allow agents to share
with `TestCxBuilder::memory_sharing`. The default lists no writers and disables agent sharing.

On December 29, temporary synthetic cases and the existing `packs` and `memory_grants` tests
ran against the host and embedded store. Six SDK tests failed before the fix with
`cargo test --locked -p umbel-sdk --features testing --no-fail-fast`.
After the fix, the SDK all-feature suite and Clippy passed, as did the first-party plugins
with `cargo test --locked --no-fail-fast -p 'umbel-plugin-*'`.
