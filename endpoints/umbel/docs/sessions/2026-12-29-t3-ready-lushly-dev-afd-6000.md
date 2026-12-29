# Saving filesystem sync state in one pass

- Date: 2026-12-29
- Area: every other area
- Pull request: [Find by branch](https://github.com/lushly-dev/afd/pulls?q=head%3At3%2Fready-lushly-dev-afd-6000), on `t3/ready-lushly-dev-afd-6000`

For [#6000](https://github.com/lushly-dev/afd/issues/6000), the filesystem plugin groups
borrowed entries by dirty shard in path order. An unchanged file no longer needs an entry copy.
With 2,000 synthetic files in 256 shards, the release build took 3.10 ms to save to an in-memory
sink, down from 421.70 ms (medians of seven runs). Path hashes fell from 512,000 to 2,000.
The serialized records matched byte for byte. The crate test
`dirty_shards_preserve_bytes_and_hash_each_path_at_most_once` checks the hash count,
access set numbering and the empty record left by a deletion.

On 2026-12-29, seven unchanged CLI syncs in the test host took a median 139.23 ms,
down from 173.57 ms. Each reported all 2,000 files unchanged. Verified with
`cargo test --locked --no-fail-fast -p umbel-plugin-sources-filesystem` in `endpoints/umbel`.
