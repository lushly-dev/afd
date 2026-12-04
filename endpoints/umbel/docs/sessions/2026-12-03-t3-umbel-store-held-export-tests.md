# Regression tests for store-held export and import stops

- Date: 2026-12-03
- Area: the `sources` plugin's store-held collections (phase 6 step 10)
- Pull request: [#4069](https://github.com/lushly-dev/afd/pull/4069), on `lush/umbel-store-held-export-tests`

The tests [#3790](https://github.com/lushly-dev/afd/issues/3790) asked for, in the `sources` plugin's
`tests/it/store_held.rs`: an export across a page of documents and its resume at the page's
boundary, documents deleted across a stop and between two pages, what each read is charged against
the call's 64 MiB, and an import resumed after a stop. Nothing in the plugin changed. Each test was
seen to fail (2026-12-03) with the line it pins changed; the pull request lists the changes.

Real commands drive all but three. A document deleted while an export runs, and the two that need a
`max_file_bytes` past the 16 MiB a workspace may declare (the only way to reach "never stop before
the first file"), use host services in memory, as the import's lost race does.
