# Search dates outside the nanosecond range

- Date: 2026-12-29
- Area: every other area
- Issue: [#6377](https://github.com/lushly-dev/afd/issues/6377), on `t3/ready-lushly-dev-afd-6377`

Both `stale_after` and `generated.at` in year 9999 stopped a two-document index run.
Lexical schema 3 indexes signed Unix seconds and keeps the original date strings in
stored documents. Indexing and queries use the same conversion.

Run `knowledge-index` after upgrading. On December 29 the knowledge integration tests
opened a synthetic embedded workspace indexed by schema 2 at `e20f07717`. Search returned
zero hits before indexing and one after a one-document batch, both with `INDEX_STALE`.
A full rebuild returned all three hits and cleared the warning.

The PostgreSQL integration test also opened a populated schema 2 index. A filtered
`store-show` retained its snapshot with or without a local cache. A frozen space
exposed an empty search index until thaw and rebuild. The metadata schema and
locator suffix now identify version 3. Date syntax and second precision are unchanged.
