# Phase 6 step 10: store-held collections

- Date: 2026-12-02
- Area: phase 6, backends
- Issue: [#3318](https://github.com/lushly-dev/afd/issues/3318), done in [#3763](https://github.com/lushly-dev/afd/pull/3763)

Configuration version 9 already parsed each collection's `source`. This step makes `source = "store"` act (section
5.8, D146). The approach was posted on the issue first, and the owner answered its two questions on 2026-12-02:
the operator at the command line may reach a store-held collection's folder through the existing content grants, and
`sources-export` writes to the collection's root alone for now. The choices are in the specification's
[Amendments from step 10](../phases/6-backends/spec.md#amendments-from-step-10).

- **Host.** `content_list`, `content_read` and `content_replace` answer `PLUGIN_GRANT_UNAVAILABLE` for a store-held
  collection to anyone but the operator; `content_collections` carries `source` (a new SDK field, defaulted, so
  protocol 1 and the WIT are unchanged). The sidecar at a store-held root has its own 32 MiB bound. Opening refuses
  any other collection, of any space, and any space's `packs` directory overlapping a store-held root, as written or
  through symbolic links, and a store-held collection marked `own`.
- **`sources`.** `sources-sync` and `sources-status` refuse a store-held collection (`SOURCES_STORE_HELD`) and leave
  it out of a whole space, which then succeeds with none. `sources-import` is a mode of the sync's walk that keeps no
  per-file state, removes nothing, refuses a document changed or deleted since the folder last agreed unless `force`
  names it, writes once under compare-and-set, and resumes with `after`. `sources-export` writes to the root, keeps
  a file edited in the folder unless forced, leaves files whose document is gone, skips reserved and unreadable
  paths, and stays within the host's per-call reads, resuming with `after`. Both are CLI-only.
- **`knowledge`.** Applying a proposal to a store-held collection reads and writes the document alone, under
  compare-and-set on the hash checked, with no retry. A concurrent change of access alone is not detected:
  [#3776](https://github.com/lushly-dev/afd/issues/3776).

Review: two Claude Opus 5.5 high passes, then four GPT-6 Astra high passes (GPT-6.2 Astra failed with a provider
error twice); every blocker was fixed but the hash-only compare-and-set, deferred to #3776. The record is in #3763.
CI found an intermittent store-certify crash on `main` too: [#3767](https://github.com/lushly-dev/afd/issues/3767).

Tests: `store_grants.rs` (one case), `config_v9.rs` (three cases), `plugins/sources-filesystem/tests/it/store_held.rs`
(19 cases) and `plugins/knowledge/tests/it/store_held_apply.rs` (two cases).
