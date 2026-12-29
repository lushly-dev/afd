# Phase 6 specification: backends

Epic: [#4912](https://github.com/lushly-dev/afd/issues/4912) (closed). See the [Umbel status](../../STATUS.md) for current phase epics. File work outside a phase under [#4913](https://github.com/lushly-dev/afd/issues/4913).

| Field | Value |
| --- | --- |
| Phase | 6, backends ([architecture section 9](../../architecture.md#9-phases)) |
| Owner | Repository owner approves; the phase 6 owning agent writes and implements |
| Read first | [STATUS.md](../../STATUS.md), then the [architecture](../../architecture.md), the [decision log](../../decisions.md), the [phase 2 specification](../2-knowledge/spec.md) (the store traits, section 3; access, section 6), the [phase 3 specification](../3-memory-context/spec.md) (the memory store and forget, sections 5 and 7) and the [phase 5 specification](../5-auth-hosted/spec.md) (`memory-erase` and the erasure outbox, sections 8.4 and 8.5; exact filtering, section 9; shared state, section 10.2; threats, section 13.2; its step 7 amendments) |
| Elevation | Exact shapes, names, files, tests and pull requests. An implementing agent needs no further design decision; where it finds one, it stops and amends this document by pull request, as the earlier phases' steps did |

> **What the versions named here became (2026-12-09).** The configuration and manifest versions this
> document names are history: configuration versions 1 to 9 and manifest versions 1 to 8 each read
> as configuration version 10 or manifest version 9 with no change of meaning, the one version the
> host reads since phase 7 step 1 (D259, [#1931](https://github.com/lushly-dev/afd/issues/1931)).
> `umbel workspace migrate` and `umbel plugin manifest-upgrade` move an older file
> ([README](../../../README.md)). One exception: version 9 checks the exposure of a manifest version 1
> to 3 pipeline at seal, as version 4 began to (D105), so one wider than a step is refused there.
>
> Events (versions 0 to 4), provenance envelopes (0 to 4) and proposals (1 to 4) became version 5,
> memory records (1 and 2) version 3 and the store traits version 5, in the step's second pull
> request: each new version holds every old value as written, and the stricter rules apply to what
> the host writes from then on (owner, 2026-12-09). `umbel workspace migrate` moves a workspace's
> journal, event streams and stores; D233's version 3 plugin event at `["space"]` becomes its
> writer's alone.
>
> Principals (versions 0 and 1) became version 2, cursors (0 and 1) version 2, cursor files (0)
> version 1 (D234) and locators (1 and 2) version 3, in the step's third pull request. A principal
> version 2 is version 1's shape, which the host writes alone; a cursor and a locator each hold both
> of their old forms: a cursor is `v2:<space>:<seq>` in the clear or `v2.<token>` sealed, and a
> locator's `indexVersion` is `<space>@<rev>/<schema>` or a sealed `r1.` revision. A cursor string a
> client still holds from before is refused with `INVALID_CURSOR`, whose suggestion says it predates
> the upgrade, and is not translated; `umbel workspace migrate` moves a workspace's cursor files to
> version 1 and its event-line cursors to version 2 (owner, 2026-12-09 and 2026-12-10).

## Status

- **State:** **approved 2026-11-09**, under the owner's 2026-10-31 delegation (D24), with the owner's answers of
  2026-11-09 to section [12](#12-for-the-owner): written and revised the same day after its independent review.
  - It decides [D131 to D149](../../decisions.md). The owner answered the three questions with the recommendations:
    PostgreSQL first (D131), several servers behind one address in this phase (D145), and a 30-day default recovery
    window (D138). D146 and D149, settled as the strongest choices and stated inside question 2, stand with the answer.
  - Phase 5 is not done: its steps 6 and 8 to 12 are in progress on other branches. Steps 2 and 4e of this plan wait
    for phase 5's steps 8 to 11 (tasks, usage, `memory-erase` and the erasure sweep), so that store traits version 3
    and its suite cover them once; step 11 (the exit) waits for phase 5's exit (section [11](#11-implementation-plan)).
- **Last verified:** 2026-11-09 against `main` at `8258e0fc`.
  - Read in the code: `store/src/traits.rs`, `store/src/memory.rs`, `store/src/lib.rs`, the conformance suite
    (`store/src/conformance/`: its groups, `Stores`, `Report`, skipping), `store-embedded/src/` (connection pragmas,
    `secure_delete`, the index's `MmapDirectory` and `INDEX_WRITER_LOCK`, memory ranking, the `record_keys` table of
    one key per record, the `records` and `versions` columns), `src/store/mod.rs` (the concrete embedded types the
    `store-*` built-ins need), `src/shared/` (`NonceStore` at `nonces.rs:50`, `LimitStore` at `limits.rs:50` and
    `PersonStore` at `person.rs:253`, all `pub(crate)`; the person store's `verifier` and `nonce` columns,
    `person.rs:470-471`, in plain text with `secure_delete`), `src/events/` (no trait: `ProjectingSink` over AFD's
    `FileJournalSink`, `projector.rs:66-74, 312-323`; the `Event` shape with `actor` and the `provenance` envelope,
    `event.rs:110-140`), `src/workspace/layout.rs` (`state/spaces/<space>/events.jsonl` and `cursors/`),
    `plugins/knowledge/src/graph.rs:125, 142, 204` and `traverse.rs:22` (node ids `doc:`, `heading:`, `dir:`,
    `tag:`, `owner:` and `symbol:` carry text), `schemas/workspace-config.v5.json` (the reserved `backend` key); AFD's
    `JournalEntry` (`packages/rust/src/journal.rs:126-163`: the validated `input` and the whole `result`).
  - Read in the documents: the architecture's phase 6 row, components, versioning and glossary; the proposal's
    pluggable backends and scale profiles; D10, D26, D28, D29, D51 to D55, D66, D70 to D73, D81 to D83, D89 and D123
    to D130; the phase 5 specification's sections 8.4, 8.5, 9, 10.2, 12, 13, 15 and its follow-ups; STATUS.md's
    follow-ups.
  - External facts are dated in the [trajectory refresh](#trajectory-refresh). Library facts come from the crates'
    published sources and crates.io (tantivy 0.27.0's `Directory`, `tokio-postgres` 0.7.18's `ChannelBinding`,
    `tokio-postgres-rustls` 0.14.0's `tls-server-end-point`, `cryptoki` 0.12.1). No Rust was built or run.
- **Done:** nothing; this is the specification.
- **Not done:** every step of section 11.
- **Follow-ups:** the [table at the end](#follow-ups).

### Review response

The independent review of 2026-11-09 raised six blockers, sixteen improvements and five nits. Each was checked
against the code and the documents; all hold. The coordinator's decision on each is recorded with the finding.

| # | Finding | Verdict | Change made |
| --- | --- | --- | --- |
| B1 | Shared host state leaks: journal entries hold the input and the whole result, events carry the provenance envelope, the person store keeps the PKCE verifier and nonce in plain text | Holds (`journal.rs:126-163`, `event.rs:110-140`, `person.rs:152-155, 470-471`) | Every host-state value is sealed under the state backend's epochs except sequence numbers, trace ids and times; the space and every other key column is a lookup value (5.3). `canary.rs` and exit point 6 cover the state backend. The person row's erasure bound replaces `secure_delete` (5.3) |
| B2 | Identifiers and memory's search tables expose content and allow frequency and chosen-word analysis | Holds (`graph.rs:125, 142, 204`, `traverse.rs:22`) | Document ids, record ids, graph node ids and edge endpoints, memory scope values and tags, access tokens and owners are sealed with lookup values; ordering happens in the host (4.6). Memory lookup values are keyed per access partition, so a writer can correlate only with records it can already read; prefixes are capped at six characters and padded; positions are not stored, and phrases are confirmed in the host (4.9). Section 4.12 lists what the database still sees; 8.2 states each residual leak |
| B3 | Erasure with a PostgreSQL keyring was not bounded: dead rows, WAL, archives, replicas and backups keep "destroyed" epoch keys under a root key that never rotates | Holds | **D149, decided under the delegation, revisable by the owner:** `shared` requires a key service that can truly destroy keys, behind a `KeyService` trait; the keyring holds only wrapped material the key service must unwrap; epoch keys are wrapped under per-period keys that the key service destroys. Root-key rotation and a compromise procedure (4.7). The horizon is stated as the window plus the key service's own deletion delay; single machines keep local key files with their horizon stated (4.7) |
| B4 | Rotation raced and broke search while it ran | Holds | The epoch switches on the `head` row under its lock first; every row records its epoch; lookups are computed under every epoch with live rows; an epoch is destroyed only after a check finds no row referencing it, else refused; a `rotation` suite group; rotation lands in steps 4b and 4e, before certification (4.7, 3.3, 11) |
| B5 | Retiring a moved source was unsafe | Holds | A durable retired mark in the source's own store, checked inside every read and write transaction; then keys destroyed, then data deleted; every open rolls an unfinished retire forward; the target's content digest and `check` re-run before retiring; a suite case with another process's handle; the crash order and a revert after a crash (6.3) |
| B6 | The plan's dependencies and 3.1's code claim were wrong | Holds | Steps 2 and 4e wait for phase 5's steps 8 to 11, chosen over a later suite version so that certification covers the whole contract once (11). PostgreSQL tables and suite cases for `erase_targets`, `erase_requests` and the erasure outbox, committed with key destruction (4.9, 3.3). 3.1 corrected: only three `src/shared/` traits exist; the journal is a JSON Lines file with no trait |
| I1 | Collation, non-ASCII ids, `jsonb`, times | Holds | Every key column is `bytea` or `text COLLATE "C"`; the differential corpus adds non-ASCII and mixed-case ids; nothing is `jsonb`; times are `bigint` milliseconds (4.3) |
| I2 | PostgreSQL side channels | Holds | Stated in 8.2 (timeouts, pool waits, cross-owner work, plan choices); phase 5's prefix-timing follow-up carried here; SQL work per query bounded; generic plans forced (4.9, 4.2) |
| I3 | Certification under the admin role; unsigned reports | Holds | Certification runs as the runtime role; the admin role only creates and drops the scratch schema. Reports and move records carry an HMAC under a keyring key (4.11, 6.3) |
| I4 | Archive memory keys and restore across backends; the plaintext claim | Holds | Each archived memory record names its wrapped key and epoch, or the key file's store; restore rewraps in process across kinds; exit point 4 reads memory after the restore; the claim is qualified: archives and the index cache hold document plaintext (2.2, 6.2, 4.8) |
| I5 | `meta` writes, tantivy's `.managed.json` and `META_LOCK`, large segments | Holds | Compare-and-set on `generation`; every `atomic_write` file under it; `META_LOCK` in process; segments in sealed 1 MiB chunks (4.8) |
| I6 | Tables without an access set; a missing setting; name resolution | Holds | A policy per table (4.5); `current_setting(…, true)` so a missing `umbel.reader` admits nothing; every name schema-qualified and `search_path` set to `pg_catalog, pg_temp` (4.2) |
| I7 | Keyring separation proven once, under the admin role | Holds | Re-checked at every start under the runtime role, since PostgreSQL 18 grants `pg_control_system()` to everyone; what equal and different identifiers prove is stated (4.7) |
| I8 | Schema names and catalog statistics | Holds | Schema names are an HMAC under a deployment key; `pg_class` and `pg_stat_*` row counts are stated; one database per deployment is recommended and checked (4.3, 4.12) |
| I9 | Associated data; tag filters | Holds | Every plain column is mirrored inside the row's seal and compared on read, so expiry, validity, invalidation, owner and access are bound; tags have lookup values and filter in the query (4.6, 4.9) |
| I10 | The unit of a memory key | Holds | One key per record, as D82 and the embedded `record_keys` table; every version of a record is sealed under it; forget, rotation and archives follow it (4.6, 4.9, 2.2) |
| I11 | Backups by freeze; forget during a freeze | Holds | Backups read one snapshot on both backends; a forget during a move's freeze is `SPACE_MOVING`; a freeze ends after `max_freeze_minutes` by aborting the move (6.2, 6.3) |
| I12 | The journal head row's throughput | Holds | Stated (every command, reads included, appends under one row lock) and measured by exit point 5 against a floor (5.3, 9) |
| I13 | Exit point 5 and `hosted_leaks.rs` | Holds | Exit point 5 re-runs it with the spaces on PostgreSQL (9) |
| I14 | Step 4a too large | Holds | Split into 4a (connections, roles, migration), 4b (encryption, keyring, rotation) and 4c (documents and graph) (11) |
| I15 | The rotation lease and pooling proxies | Holds | The lease holds a dedicated connection; the doctor's `backends.pooling` fails a transaction-pooling proxy (4.2, 4.7) |
| I16 | Root-key procedures; destroyed epoch keys in memory | Holds | Both procedures written; instances drop a destroyed epoch key within 30 seconds (4.7) |
| N1 | How a call from a runtime worker is refused | Holds | A thread-local guard set by the host's blocking helper; `Handle::try_current()` also succeeds in `spawn_blocking`, so it cannot decide alone (3.1) |
| N2 | Exit point 3's files | Holds | `events.jsonl` and `cursors/` stay (9) |
| N3 | Where the moved marker lives on PostgreSQL | Holds | The source schema's `head` row and the `umbel_meta` registry (2.3, 6.3) |
| N4 | The group count | Holds | The draft's groups were 32, not 31; with `rotation` and `memory_erase` the suite has 34 (2.4, 3.3) |
| N5 | `pg_catalog` first | Holds | `search_path` is `pg_catalog, pg_temp` (4.2) |

The owner questions were rewritten: question 2 states what a shared deployment costs people, with no argument from
saving work; the draft's question 3 is settled (D146); the recovery-window question states each option's true
horizon.

## What this phase serves

The phase 6 row of the architecture:

> Store traits finalized, conformance suite, embedded reference backend certified, a second backend selectable per
> space.

Its exit criterion: *the second backend passes the suite; a workspace moves one space to it by configuration while
another stays embedded.*

The row asks this specification to settle three things:

| Item | Where |
| --- | --- |
| Trait boundaries | 3 |
| Suite contents | 3.3, 3.4 |
| Migration between backends | 6 |

It also takes up what earlier phases deferred to it:

| Deferred item | From | Where here |
| --- | --- | --- |
| Several machines behind one URL | Phase 5 section 15, D126 ("traits for phase 6") | 5 (owner question 2) |
| Restore from `store-backup` | Phase 2 specification, STATUS follow-up | 6.2 |
| The shared-state traits in `src/shared/` | Phase 5 section 10.2 | 3.1, 5 |
| A second backend that proves itself against the suite | D10, D51 | 3.4, 4 |
| "Shared backend, permission filters in the index" at the enterprise profile | Proposal, scale profiles | 4, 5 |
| The suite's "phase 6's second backend runs the same function" | `store/src/conformance/mod.rs` | 3.3 |
| `spaces.<id>.backend`, reserved | D52, configuration versions 3 to 5 | 2.1 |
| The manifest's reserved `backends` key | D37 | 1 (D132) |
| A prefix's expansion time grows with hidden terms | Phase 5 follow-up of 2026-11-08 | 4.8, 8.2 |

| Principle | How phase 6 serves it |
| --- | --- |
| 1. Empty host | Backends are storage only; they hold no domain logic. Because a backend sees every space's content and keys, it is part of the host's trusted base, not a plugin (D132) |
| 5. Content lives in the workspace | The backend choice is the deployer's, per space, in `umbel.toml`; the binary ships the embedded default |
| 7. Provenance on everything | Every backend stores the envelope whole; archives and moves carry it byte for byte (6) |
| 9. Stored content is untrusted input | Unchanged; the database is also treated as untrusted for confidentiality and for widening access (4.6) |
| 10. Permission-aware | The reader filter stays inside every query, and every exactness guarantee of phase 5 becomes a conformance obligation every backend proves (3.2) |
| 11. Stateless and horizontal | With owner question 2, several machines share one deployment's state through PostgreSQL (5) |
| 13. Same interface at every scale | Moving a space changes no command, result shape, ranking or position (3.4, 6.3) |
| 14. Every mutation is an event | The journal and its events are appended in one transaction on the shared state backend (5.3) |
| 15. AFD first | Checked: nothing here is a generic AFD server feature. Umbel implements AFD's existing `JournalSink`; no AFD step is needed (5.3) |
| 16. Spaces do not mix | Each space has its own PostgreSQL schema, keys, epochs and lookup keys; a move moves one space (4.3, 6.3) |

Decisions served: D10, D26, D28, D29, D36, D51, D53, D54, D55, D66, D70, D71, D72, D73, D82, D83, D85, D89, D103,
D118, D120, D123, D125, D126, D127 and D128, and the new D131 to D149. O1 and O4 are untouched.

## Trajectory refresh

Refreshed 2026-11-09 against primary sources. **Nothing found changes the architecture.** Two findings set dates in
the design: PostgreSQL 14 reaches its end of life on 2026-11-12, and PostgreSQL 19 is planned for 2026-11-19. Three
set the key service's design: every key service checked delays real destruction, and one documents that its own
backups keep deleted material until the deployer deletes them.

| Row | Checked against | Finding on 2026-11-09 | Effect on phase 6 |
| --- | --- | --- | --- |
| PostgreSQL releases (new W19) | [Versioning policy](https://www.postgresql.org/support/versioning/); [PostgreSQL 19 RC 1](https://www.postgresql.org/about/news/postgresql-19-rc-1-released-3409/) | Supported: 18 (18.6; end of life 2030-11-14), 17 (17.11; 2029-11-08), 16 (16.15; 2028-11-09), 15 (15.19; 2027-11-11), 14 (14.24; 2026-11-12). 19 RC 1 on 2026-10-15; general availability planned 2026-11-19 | Supported servers are 16, 17 and 18, and 19 once released and green in CI (4.1). The doctor fails a major past its end of life (D135) |
| Sequences | [Sequence functions, PostgreSQL 18](https://www.postgresql.org/docs/18/functions-sequence.html) | `nextval` is never rolled back; "sequence objects cannot be used to obtain 'gapless' sequences". The page says nothing about commit order | Revisions and event sequence numbers come from a locked head row, never a sequence (4.4) |
| Row security | [Row security policies, PostgreSQL 18](https://www.postgresql.org/docs/18/ddl-rowsecurity.html) | Superusers and `BYPASSRLS` roles "always bypass" it; table owners do unless the table has `FORCE ROW LEVEL SECURITY`; only the owner may change policies | The runtime role is neither superuser, `BYPASSRLS` nor owner, and every table forces row security (4.5) |
| Cluster identity | [System information functions, PostgreSQL 18](https://www.postgresql.org/docs/18/functions-info.html); [`system_functions.sql`, `REL_18_STABLE`](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/catalog/system_functions.sql) | `pg_control_system()` returns `system_identifier`, cluster-wide. The documentation states no privilege; the catalog script revokes `EXECUTE` from `PUBLIC` on many functions but on no `pg_control_*` function, so every role may call it by default | The keyring's separation is re-checked at every start under the runtime role (4.7) |
| Search path | [CREATE FUNCTION, PostgreSQL 18](https://www.postgresql.org/docs/18/sql-createfunction.html), "Writing SECURITY DEFINER functions safely" | The temporary schema "is searched first by default, and is normally writable by anyone"; writing `pg_temp` last forces it to be searched last | `search_path` is `pg_catalog, pg_temp`, and every Umbel name is schema-qualified (4.2) |
| Limits | [Appendix K, PostgreSQL 18](https://www.postgresql.org/docs/18/limits.html) | Field size 1 GB; identifier length 63 bytes | Index segments in 1 MiB chunks (4.8); fixed-length schema names (4.3) |
| Pooling proxies | [PgBouncer features](https://www.pgbouncer.org/features.html) (newest release listed 1.26.1) | Transaction pooling "Never" supports `SET`/`RESET` or session-level advisory locks | The doctor's `backends.pooling` fails a transaction-pooling proxy; settings are `SET LOCAL` (4.2) |
| Connections | [libpq connection parameters, PostgreSQL 18](https://www.postgresql.org/docs/18/libpq-connect.html); `tokio-postgres` 0.7.18 (MSRV 1.85, MIT or Apache-2.0) source, `src/config.rs`; `tokio-postgres-rustls` 0.14.0 source, `src/lib.rs` | libpq: `verify-full` checks the certificate's issuer and that the host name matches; channel binding "is only supported over SSL connections with PostgreSQL 11 or later servers using the SCRAM authentication method", and `require` refuses a connection without it. `tokio-postgres` takes `channel_binding` (`disable`, `prefer`, `require`); `tokio-postgres-rustls` 0.14.0 supplies `tls-server-end-point` from the server certificate, with an `aws_lc_rs` feature. `deadpool-postgres` 0.14.2 (MSRV 1.85) and `postgres-types` 0.2.14 | 4.2 |
| AWS KMS (new W20) | [Deleting an AWS KMS key](https://docs.aws.amazon.com/kms/latest/developerguide/deleting-keys.html) | A waiting period of 7 to 30 days, default 30, "might be up to 24 hours longer"; a key pending deletion cannot be used; after it, deletion is "irreversible". For keys in a CloudHSM key store, "AWS KMS does not delete the key material from cluster backups" | A key service's deletion delay is part of the erasure horizon, and its own backups count (4.7, D149) |
| Google Cloud KMS (W20) | [Destroy and restore key versions](https://docs.cloud.google.com/kms/docs/destroy-restore) | Scheduled for destruction 30 days by default; "key material can remain in Google systems for up to 45 days from the scheduled destruction time", including "data center backups" | As above |
| Azure Key Vault (W20) | [Soft-delete overview](https://learn.microsoft.com/en-us/azure/key-vault/general/soft-delete-overview) (updated 2026-06-12) | A deleted key stays recoverable for 7 to 90 days, default 90; with purge protection it cannot be purged before then | As above |
| HashiCorp Vault transit (W20) | [Transit API](https://developer.hashicorp.com/vault/api-docs/secret/transit) | Deleting a key needs `deletion_allowed`; afterwards "it will no longer be possible to decrypt any data encrypted with the named key"; `exportable` "cannot be disabled" once set | A key service whose keys were ever exportable is refused (4.7) |
| PKCS#11 | `cryptoki` 0.12.1 on crates.io (2026-09-16, Apache-2.0, MSRV 1.77); SoftHSM 2.7.0 (Homebrew, BSD-2-Clause) and 2.6.1 (Ubuntu 24.04) | A maintained Rust binding; a software token packaged on both CI platforms | The first `KeyService` implementation is `pkcs11`, tested against SoftHSM (4.7, D147) |
| tantivy | 0.27.0 source, `src/directory/directory.rs` | `Directory` is a public trait: `get_file_handle`, `delete`, `exists`, `open_write`, `atomic_read`, `atomic_write`, `sync_directory`, `acquire_lock` and `watch`; `meta.json` and `.managed.json` are written through `atomic_write`; `INDEX_WRITER_LOCK` and `META_LOCK` through `acquire_lock` | The index on PostgreSQL is the same tantivy code over a new `Directory` (4.8) |
| W1, W2, W5, W7 | Not re-checked | Phase 5's refresh of 2026-11-03 stands; no row bears on storage | None |

Rows W3, W4, W6 and W8 to W18 were not re-checked.

## Terms

These enter the [glossary](../../architecture.md#12-glossary).

| Term | Meaning |
| --- | --- |
| Backend kind | The implementation behind the store traits: `embedded` or `postgres`. A host build feature, never a plugin (D132) |
| Backend instance | One `[backends.<id>]` entry of `umbel.toml`: a kind and its connection settings. Spaces name it in `spaces.<id>.backend` |
| Certification | A passing run of the whole conformance suite, with no failure and no skip, against one backend kind, recorded with what it was run against (3.4, 4.11) |
| Sealed value | A value encrypted by the host before it reaches PostgreSQL; the database never sees the plaintext (4.6) |
| Lookup value | An HMAC-SHA256 of a sealed value under a lookup key, stored beside it so that equality and membership can be tested in SQL without the plaintext (4.6) |
| Data key | The random key that seals one stored row version (knowledge, records, graph, index files, host state) or one memory record (D82), kept wrapped beside it (4.6) |
| Epoch | A period, one day by default, during which one space key wraps a space's new data keys and derives its new lookup values (4.7) |
| Access partition | The set of memory records with the same access set; memory's lookup values are keyed per partition (4.9) |
| Recovery window | How long a retired epoch's key is kept before it is destroyed (owner question 3) |
| Key service | A KMS or HSM, behind the `KeyService` trait, that holds keys it never exports and can destroy them (4.7, D149) |
| Period key | A key-service key that wraps every epoch key of one backend instance and one period; destroying it ends that period's recoverability (4.7) |
| Root key | The key-service key that wraps the keyring's long-lived entries; rotated by `store-root-rotate` (4.7) |
| Erasure horizon | How long anything deleted or forgotten in a PostgreSQL space can still be recovered from any copy, stated per space (4.7) |
| Keyring | The store of wrapped epoch keys and host keys, kept apart from the content database (4.7) |
| Space archive | The portable, backend-neutral copy of one space that `store-backup` writes and `store-restore` and `store-move` read (6.1) |
| Move | Copying a space from one backend instance to another, verifying it, switching by configuration and retiring the source (6.3) |
| Retired store | A space's former store after a move: marked retired, its keys destroyed and its data deleted, leaving only the mark (6.3) |
| Deployment mode | `deployment.instances`: `single` (one machine, today's) or `shared` (several machines behind one URL) (5) |
| State backend | The backend instance holding a shared deployment's host state: the journal, events, cursors, shared stores and usage (5.2) |
| Store-held collection | A collection whose documents live in the document store as their source, imported from and exported to files only at the CLI (5.8) |

## 1. Crate layout

```text
endpoints/umbel/
├── store/src/                    # umbel-store: store traits version 3
│   ├── admin.rs                  # StoreAdmin: show, check, digest, snapshot, freeze, export, import, retire, keys
│   ├── backend.rs                # Backend, BackendDescriptor
│   ├── blocking.rs               # the blocking-call guard (3.1)
│   ├── archive.rs                # space archive version 1 items, the archive and content digests
│   ├── state/                    # host-state traits: events, cursors, nonces, limits, person, tasks, usage, keys
│   └── conformance/              # + exactness, memory_exactness, memory_erase, admin, archive, instances, crash,
│                                 #   rotation and state_* groups
├── store-lexical/                # umbel-store-lexical (new): the tantivy index of phase 2 and phase 5 step 7,
│                                 #   moved from store-embedded and made generic over tantivy's Directory
├── store-embedded/src/           # implements version 3 and the state traits (moved from src/shared/ and src/events/)
├── store-postgres/               # umbel-store-postgres (new)
│   └── src/
│       ├── connect.rs            # TLS, SCRAM with channel binding, the two roles, the pool, session settings
│       ├── migrate.rs            # the versioned database schema; the admin role only
│       ├── seal.rs               # sealed values, data keys, lookup values, row mirrors, padding
│       ├── keyring.rs            # epochs, rotation, the keyring, the root key
│       ├── keyservice/           # KeyService: pkcs11, and test (testkit feature only)
│       ├── documents.rs, graph.rs, admin.rs
│       ├── index/                # PgDirectory, the local cache
│       ├── memory/               # memory records, partition-keyed lookups, BM25 per reader filter, erase
│       └── state/                # host state for shared deployments
├── testkit-pg/                   # umbel-testkit-pg (new): throwaway PostgreSQL clusters and a SoftHSM token
├── src/backends/                 # configuration version 6, opening per space, certification records, doctor
├── src/archive/                  # store-backup (archive), store-restore
├── src/moves/                    # store-move, store-move-abort, the switch and the retire step
├── src/shared/                   # selects the files and SQLite stores or the PostgreSQL ones (5)
├── plugins/sources-filesystem/   # store-held collections: sources-import, sources-export
├── plugins/knowledge/            # applying a proposal to a store-held collection
└── schemas/                      # + the shapes of section 2
```

| Crate | Depends on | New third-party dependencies | Notes |
| --- | --- | --- | --- |
| `umbel-store` | as before | none | Traits version 3, the suite version 3 and the state traits. Still builds for `wasm32-wasip2` without the `conformance` feature |
| `umbel-store-lexical` | `umbel-store`, tantivy 0.27 (moved) | none | The index code of `store-embedded/src/index/`, unchanged in behaviour, generic over `Directory` (D139) |
| `umbel-store-embedded` | + `umbel-store-lexical` | none | Implements version 3; the SQLite stores of `src/shared/` and the journal and event files of `src/events/` move here behind the new traits |
| `umbel-store-postgres` | `umbel-store`, `umbel-store-lexical` | `tokio-postgres` 0.7.18, `tokio-postgres-rustls` 0.14.0 (feature `aws_lc_rs`), `deadpool-postgres` 0.14.2, `cryptoki` 0.12.1; `chacha20poly1305`, `hmac`, `hkdf` and `zeroize` already in the lock | Behind the host's new `store-postgres` feature, off by default until phase 7 decides the distributed binaries |
| `umbel-testkit-pg` | `rcgen` (dev, in the lock) | none | Test-only, `publish = false`, quarantined with no route; runs the system's `initdb`, `postgres` and `softhsm2-util`, never downloads a server (D147) |
| `umbel` (host) | + the two store crates by feature | none | Sections 5 to 7 |

**Backends are not plugins (D132).** Principle 2 lists backends among a plugin's contributions, and D37 reserved the
manifest's `backends` key. A backend holds every document, record, memory record and key of the spaces it serves, and
the host's own state in a shared deployment; no grant or instance allow list could bound what it sees, so it is part
of the trusted base, like the host itself. A backend is therefore a host build feature (`store-embedded`,
`store-postgres`), chosen per space by configuration. The manifest's `backends` key stays reserved, and a plugin
declaring it is refused as today.

## 2. Versioned shapes

Every new shape is a closed JSON Schema 2020-12 file with examples (D36). Nested shapes take a new version with their
parent.

| Shape | File | Was | Section |
| --- | --- | --- | --- |
| Workspace configuration version 6 | `workspace-config.v6.json` | 5 (D107) | 2.1 |
| Space archive version 1: the manifest and its item lines | `space-archive.v1.json`, `archive-item.v1.json` | new | 2.2, 6.1 |
| Move record version 1 | `store-move.v1.json` | new | 2.3, 6.3 |
| Certification report version 1 | `certification.v1.json` | new | 2.4, 3.4 |
| Store traits version 3 | `STORE_TRAITS_VERSION = 3` (code) | 2 (D70) | 3 |
| PostgreSQL schema version 1 | `umbel_meta.schema_version` (database) | new | 4.10 |

`workspace-show`'s `versions` gains `config: [1, …, 6]`, `store: 3`, `archive: 1`, `move: 1` and
`certification: 1`. The plugin protocol stays **1**, the manifest stays at version 5 and WIT world 1.0.0 is unchanged.
No record, envelope, event, cursor or locator shape changes: a moved space answers with the same bytes (6.3).

### 2.1 Workspace configuration, version 6 (D142)

> **Amended 2026-11-29 (step 1, [#3197](https://github.com/lushly-dev/afd/issues/3197)).** Under D170 this
> version is **9**: versions 6, 7 and 8 went first to D170's records, D180's `[person]` and D212's quota.
> The file is `workspace-config.v9.json`, the key is `config_version = 9`, and "versions 1 to 5 read as 6"
> below is versions 1 to 8 read as 9. The text below is kept as approved; the
> [amendments from step 1](#amendments-from-step-1) say what step 1 settled.

```toml
version = 6

[backends.main]                       # a backend instance; "embedded" is built in and needs no entry
kind = "postgres"
host = "db.internal.example"          # or socket = "/run/postgresql" (a Unix socket directory)
port = 5432
database = "umbel"
user = "umbel_runtime"
password_file = "/run/secrets/umbel-runtime"   # or password_env; never a literal (phase 5 section 10.4)
admin_user = "umbel_admin"
admin_password_file = "/run/secrets/umbel-admin"
ca_file = "certs/db-ca.pem"           # optional: only these roots, never the platform's, for this instance
pool_size = 16
statement_timeout_ms = 15000

[backends.main.epochs]
rotate_hours = 24                     # 1 to 168
recovery_days = 30                    # owner question 3; 1 to 90

[keyring]
kind = "postgres"                     # or "files" (state/keys/keyring/), allowed only when instances = "single"
host = "keys.internal.example"
port = 5432
database = "umbel_keys"
user = "umbel_keys_runtime"
password_file = "/run/secrets/umbel-keys"
admin_user = "umbel_keys_admin"
admin_password_file = "/run/secrets/umbel-keys-admin"

[keyring.key_service]                 # required when kind = "postgres" (D149)
kind = "pkcs11"
module = "/usr/lib/pkcs11/vendor-pkcs11.so"   # the key service vendor's PKCS#11 library
token_label = "umbel"
pin_file = "/run/secrets/umbel-hsm-pin"                      # or pin_env
deletion_delay_days = 0               # required: the service's own delay, backups included, before destroyed
                                      #   material is gone from it (4.7); 0 to 365

[deployment]
instances = "shared"                  # "single" (default) or "shared"
state = "main"                        # the state backend; required when shared, a postgres instance

[store]
max_freeze_minutes = 60               # 5 to 1440 (6.3)

[spaces.alpha]
backend = "main"                      # default "embedded"

[spaces.alpha.collections.guides]
root = "content/guides"
kind = "markdown"
source = "store"                      # "files" (default) or "store"; "store" is required when shared
```

Rules, each refused at load with `CONFIG_INVALID` naming the key:
- A backend id matches the space id grammar; `embedded` is reserved and always present.
- `kind` is `postgres`; exactly one of `host` and `socket`; `port` 1 to 65535.
- Every secret is `*_file` or `*_env`, under phase 5 section 10.4's rules; a literal `password` or `pin` key does not
  exist.
- `ca_file` and `module` follow phase 5's file-path rules (inside the workspace or absolute, readable).
- `pool_size` 1 to 256; `statement_timeout_ms` 1 000 to 600 000; `max_freeze_minutes` 5 to 1 440.
- `rotate_hours` 1 to 168; `recovery_days` 1 to 90; `deletion_delay_days` 0 to 365 and required, with no default, so
  the horizon shown is the deployer's statement and never Umbel's guess.
- `[keyring]` is required when any space or the state names a `postgres` instance. `kind = "files"` is refused when
  `instances = "shared"` (D149). `kind = "postgres"` requires `[keyring.key_service]`.
- `key_service.kind` is `pkcs11`. The `test` kind exists only in builds with the `testkit` feature and is refused
  elsewhere.
- `instances = "shared"` needs `state`, naming a `postgres` instance; every space's `backend` naming a `postgres`
  instance (D145); every collection `source = "store"` (D146); `[keyring]` of kind `postgres`; and `auth.mode`
  `oauth` or `gateway`, since the HTTP token of mode `none` is a single machine's loopback secret.
- `spaces.<id>.backend` names a declared instance or `embedded`.
- `source = "store"` is admitted for `markdown` and `code` collections; `root` stays required, as the default folder
  for `sources-import` and `sources-export` (5.8).

Versions 1 to 5 read as 6 with every space `embedded`, no backends, no keyring, `instances = "single"`,
`max_freeze_minutes = 60` and every collection `source = "files"`. `umbel init` writes version 6.

### 2.2 Space archive, version 1 (D143)

A directory: `manifest.json` (`space-archive.v1.json`) and one JSON Lines file per kind of item
(`archive-item.v1.json`, one schema with a `kind` discriminator). `store-backup` writes it mode 0600 in a 0700
directory.

```json
{ "version": 1, "space": "alpha", "createdAt": "2026-11-09T10:00:00.000Z",
  "source": { "kind": "postgres", "storeTraits": 3, "storeId": "…" },
  "heads": { "documents": 4120, "memory": 812 },
  "files": [ { "name": "documents.jsonl", "items": 1180, "sha256": "…" }, … ],
  "memoryKeys": { "kind": "epochs", "epochs": [ 41, 42 ] },
  "digest": "sha256:…", "keys": "excluded" }
```

| File | Items |
| --- | --- |
| `documents.jsonl` | Each stored document at its current revision: id, bytes (base64url), metadata, envelope, access, sensitivity, flags. **Plaintext** |
| `records.jsonl` | Each plugin record: namespace, kind, id, body, envelope, version. **Plaintext** |
| `changes.jsonl` | Every change, in revision order, with its revision, kind, target, hash (or none where forgotten), trace id and time |
| `graph.jsonl` | Each origin document's contribution and the applied revision |
| `memory.jsonl` | Each memory record version with its metadata and its **sealed** fields as stored, under the record's own key (D82), with the associated-data version each was sealed under (4.9); tombstones; destroyed markers; capture prefixes erased |
| `memory-keys.jsonl` | One line per memory record: its id and **where its key is**, never the key: `{ "kind": "wrapped", "epoch": 42, "wrapped": "…" }` (the record key wrapped under that epoch's key) from a PostgreSQL source, or `{ "kind": "keyfile", "storeId": "…" }` (the embedded key file with that `store_id`) from an embedded one |
| `memory-changes.jsonl` | Every memory change in revision order |

The index is never archived: it is derived, and rebuilt from the documents on restore. `keys` is always `"excluded"`
in a backup (D82): a backup's memory opens only with key material the deployer keeps apart, the keyring holding
`memoryKeys.epochs` or the embedded key file named by `storeId`. A move carries keys on a separate channel (6.3) and
never writes them into an archive. `digest` is section 6.1's archive digest.

**An archive holds knowledge in plaintext.** Documents, records and the graph are as readable in an archive as in the
embedded store; only memory stays sealed. An archive of a PostgreSQL space therefore does not keep 4.6's guarantee,
and the deployer must protect it as they protect the embedded store's files. `store-backup` says so in its result,
and 8.2 lists it.

### 2.3 Move record, version 1 (D144)

```json
{ "version": 1, "id": "mv-…", "space": "alpha",
  "from": { "backend": "embedded", "storeId": "…" }, "to": { "backend": "main", "storeId": "…" },
  "digest": "sha256:…", "heads": { "documents": 4120, "memory": 812 },
  "state": "verified", "frozenAt": "…", "copiedAt": "…", "switchedAt": null, "retiredAt": null,
  "mac": "hmac-sha256:…" }
```

`state` is `copying`, `verified`, `switched`, `retired` or `aborted`. `mac` is an HMAC-SHA256 over the canonical JSON
of every other field, under the keyring's `attest` key (4.7); a record whose `mac` does not verify is
`STORE_CORRUPT`.

Where it is kept:
- **In the target**, from `copying` on: `umbel_meta.moves` on PostgreSQL, the store's `meta` table on embedded.
- **In the source**, from the freeze on: the freeze mark names the move id and the target backend; from the retire
  step on, the retired mark does too (6.3). On PostgreSQL both marks are the source schema's `head` row and its
  `umbel_meta.spaces` registry row, which survive the data's deletion. On embedded they are the documents and memory
  databases' `meta` rows and, after the data is deleted, `state/spaces/<space>/moved.json`, which holds the record.

### 2.4 Certification report, version 1 (D134, D141)

```json
{ "version": 1, "backend": { "kind": "postgres", "crate": "umbel-store-postgres", "crateVersion": "0.1.0",
    "schema": 1 },
  "server": { "product": "PostgreSQL", "major": 18, "version": "18.6", "systemIdentifier": "…" },
  "role": "runtime",
  "suite": { "storeTraits": 3, "suiteVersion": 3, "groups": 34, "cases": 448 },
  "outcome": "passed", "failures": [], "skipped": [], "at": "2026-11-09T10:00:00.000Z",
  "mac": "hmac-sha256:…" }
```

`outcome` is `passed` only when `failures` and `skipped` are both empty. `role` is the role the suite ran as, always
`runtime` for a report the host accepts. `cases` is the count at the time of writing and is checked against the
suite's own count, never typed by hand. `mac` is as in 2.3; a report whose `mac` does not verify is not a report.

## 3. Store traits, version 3 (D133, D134)

> **Amended 2026-11-29 (step 2, [#3284](https://github.com/lushly-dev/afd/issues/3284)).** Under D170 the
> store traits and conformance suite are **version 4** (`STORE_TRAITS_VERSION = 4`, `SUITE_VERSION = 4`),
> because the records lane (step B1) took `STORE_TRAITS_VERSION = 3` first. Phase 5's `ErasureOutbox`
> folds directly onto `MemoryStore`, `StoreError` adds `Unsupported(String)`, and the suite holds 38 groups
> (adding step B1's four records-lane groups to the 34 counted below). The text below is kept as approved;
> [amendments from step 2](#amendments-from-step-2) record what step 2 settled.
>
> **Amended 2026-12-14 ([#4543](https://github.com/lushly-dev/afd/issues/4543), D245, D249, D250).**
> The conformance suite is now **version 5** (`SUITE_VERSION = 5`), keeping 38 groups (30 space groups /
> 223 cases; 8 `state_*` groups / 45 cases; 268 cases total) and adding the #4539 refusal tables, the
> `TaskStore::keeps_input` cases, and behaviour cases for `StoreAdmin::memory_change_traces`,
> `SearchIndex::indexed_docs`, and `DocumentStore::unmark_document_own_by`, while removing trait default
> bodies that meant "not supported" without raising `STORE_TRAITS_VERSION`. See
> [amendments from #4543](#amendments-from-4543-conformance-suite-version-5).

### 3.1 The boundary

**What exists today.** `umbel-store` has `DocumentStore`, `SearchIndex`, `IndexWriterSession`, `GraphStore` and
`MemoryStore`. The host's own state has three traits, all `pub(crate)` in `src/shared/`: `NonceStore`, `LimitStore` and
`PersonStore`, each with a SQLite implementation. The journal is AFD's `FileJournalSink`, a JSON Lines file, wrapped by
`src/events/`'s `ProjectingSink`, which appends each event to a per-space JSON Lines file; there is no trait for
either, nor for cursors, which are files under `state/spaces/<space>/cursors/`. Phase 5's steps 8 and 9 add the task
and usage stores, and its steps 10 and 11 add `erase_targets`, the `erase_requests` table and the erasure outbox; none
is merged.

**What does not change.** The five store traits keep every method, signature and meaning of version 2 as phase 5 step
7 left them, and as phase 5's steps 10 and 11 extend `MemoryStore`. In particular these stay as they are: the reader
filter applied inside each query before ordering and limits; derivation reads only inside a store write;
`last_readable_document`; recall's BM25 per reader filter and its 50 000-match refusal; the memory query syntax parsed
in `umbel-store`. The traits stay **synchronous**, per space, `Send + Sync` and object-safe, and are always called from
a blocking thread (D51).

**How a call from the runtime is refused.** A backend whose client is asynchronous drives it on its own runtime and
blocks the calling thread. Blocking a runtime worker thread would stall every request on it, so such a call is
refused with `StoreError::Invalid("store called from an async task")`, never a panic and never a stall.
`tokio::runtime::Handle::try_current()` cannot decide it alone: it succeeds on a worker thread and also inside
`spawn_blocking`, where blocking is correct. So `umbel_store::blocking` holds a thread-local guard that the host's one
helper for store calls, `store_blocking(f)`, sets around `f` inside `spawn_blocking`. A backend call proceeds when
`try_current()` fails (a plain thread: the CLI, a conformance child, a test) or when the guard is set; otherwise it is
refused. `store/tests/conformance_v3.rs` calls a store from an `async` task and expects `Invalid`.

**What version 3 adds:**

| Item | Purpose |
| --- | --- |
| `Backend` | Opens a space's stores (`open_space`, `provision_space`), describes itself (`descriptor`: kind, crate version, schema version, server product and major, whether it keeps epochs), and lists the spaces it holds. The host holds one per backend instance |
| `StoreAdmin` (per space) | Backend-neutral maintenance, replacing the host's reach into the embedded types (`src/store/mod.rs`): `show` (operator statistics), `check` (integrity: every seal opens, every mirror matches, revisions are dense and ordered, the change log matches the documents, applied revisions are not past the head), `digest` (the archive and content digests, 6.1), `snapshot` (one consistent read view for `export` and `digest`), `freeze` and `thaw` (6.3), `export` and `import` (streams of archive items in canonical order, 6.1, which import requires (D253); import only into an empty space), `retire` and `retire_resume` (6.3), `keys` (`KeyAdmin`: the epoch state, `rotate_step`, `destroy_epoch`; a backend without epochs answers `Unsupported`) |
| `umbel_store::state` | Host-state traits. Three move from `src/shared/` unchanged in meaning: `NonceStore`, `LimitStore`, `PersonStore`. New: `EventLog` (the journal append and its events in one unit, reads, heads; replaces `ProjectingSink`'s files), `CursorStore`, `TaskStore` and `UsageStore` (phase 5's steps 8 and 9 shapes, made traits here), and `KeyStore` (host keys). The embedded implementations move to `umbel-store-embedded`, unchanged in behaviour: the same files, locks and formats (5.2) |
| `MemoryStore` additions | Phase 5's `erase_targets(space, principal, ids?)`, the erase request rows and the erasure outbox, as phase 5's steps 10 and 11 define them, become trait methods with suite cases (`memory_erase`, 3.3) |
| `StoreError` variants | `Unavailable { retryable }` (a lost connection; the request fails closed), `Frozen` (`SPACE_MOVING`), `Retired` (`SPACE_MOVED`), `SchemaMismatch { found, supported }`, `EpochMissing`, `EpochInUse` |
| `KeyStatus` | Gains an `epochs` form (the current epoch, the live epochs, the oldest kept, whether rotation is overdue or in progress) beside the key file's |

**What version 3 retires.** `MemoryStore::backup` writes an embedded-shaped copy; it stays for the embedded backend's
old backups, but the suite no longer calls it and the host no longer uses it: backups go through `StoreAdmin::export`
(6.2). The suite's `memory_restore` hook becomes `StoreAdmin::import`.

### 3.2 Exactness is part of the contract

Phase 5 step 7 made filtering exact in the embedded backend and proved it there (`partitioned_stats.rs`,
`exact_filtering.rs`). Version 3 makes each property an obligation of **every** backend, stated on the trait and
proven by the suite (3.3):
- statistics (`doc_freq`, document count, token totals) over readable, live chunks only, from exact token counts;
- ties broken by a total key (score at four places, document id, ordinal), never by storage layout;
- a prefix expanding into the first 256 terms, in byte order, that a readable chunk holds;
- snippet weights from readable, live chunks;
- memory BM25 over the reader's statistics with FTS5's formula, and the tier, time and id order after it;
- `last_readable_document` counting document changes only;
- every count, total and head shown to a plugin computed under the reader filter;
- every ordering of ids by byte order of their UTF-8, never by a collation.

The rule the suite applies to each: **adding, changing or deleting rows a reader cannot read changes no byte of that
reader's results**, scores and positions included.

### 3.3 The conformance suite, version 3

| Group | Holds | New |
| --- | --- | --- |
| `documents`, `records`, `changes`, `envelope`, `access`, `graph`, `index`, `concurrency`, `durability` | Phase 2's, as they are, with non-ASCII and mixed-case ids added to the fixtures | |
| The nine `memory_*` groups | Phase 3's and phase 5 step 7's, as they are | |
| `memory_erase` | Phase 5's 8.4 and 8.5 at the store: `erase_targets` selects by owner through equivalents whatever the access set; an erase request holds only the plan's hash and expires; the erasure outbox row commits in the same transaction as the key destruction, or neither does (a child killed between them) | Yes |
| `exactness` | 3.2 for knowledge, as differential probes: each read run before and after unreadable documents are written, indexed, changed and deleted, compared byte for byte; moved here from `store-embedded/tests/partitioned_stats.rs` | Yes |
| `memory_exactness` | 3.2 for memory, the same way | Yes |
| `admin` | `check` finds each seeded fault (a damaged row, a mirror that disagrees with its column, a revision gap, an applied revision past the head) and passes a clean store; `digest` is stable across reopen and differs after any write; `freeze` refuses writes, forget included, with `Frozen` and keeps reads; `retire` leaves nothing readable; **a second process holding an open handle** answers `Retired` to its next read and its next write; a retire killed after the mark is finished by the next open | Yes |
| `archive` | `export` then `import` into a fresh store gives equal archive and content digests and byte-identical reads for three readers; `export` under concurrent writes gives one snapshot's items; import refuses a non-empty space, a damaged file (its `sha256`) and a digest mismatch, writing nothing | Yes |
| `instances` | The `concurrency` cases with each writer holding its own backend handle (its own process, connections and caches): readers on one handle see another's commits on their next call, revisions stay dense and in commit order, and one index writer at a time | Yes |
| `crash` | A writer child killed (`SIGKILL`) inside a document write, a graph apply, an index commit, a memory write, a forget and an erase: on reopen nothing is partial, and a forget's key destruction is either complete or rolled forward by the next writer (D83) | Yes |
| `rotation` | For a backend with epochs: reads for three readers stay byte-identical while a rotation is in progress (interleaved batch by batch); writes during a rotation land in the new epoch; a rotation killed part-way is finished by the next rotation; destroying an epoch a row still references is refused with `EpochInUse`; after destruction nothing references it. For a backend without epochs: `keys` answers `Unsupported`, which the group checks and counts as passed | Yes |
| `state_events`, `state_cursors`, `state_nonces`, `state_limits`, `state_person`, `state_tasks`, `state_usage`, `state_keys` | The state traits: dense event sequences per space with the journal and events appended together or not at all; one `consume` winning among processes; limit counters exact under contention; person and task rows' expiry and leases; usage append and owner-only reads; keys created once under a race | Yes |

That is 34 groups: nine of phase 2, nine of memory, and sixteen new.

**Certification (D134).** A backend kind is certified for store traits version 3 when `run_all` reports **no
failure and no skip**. A backend without an index or a memory store cannot be certified, and the host refuses to
open a space on an uncertified kind (4.11). `Report::assert_certified` is new beside `assert_passed`, and writes
section 2.4's report.

**Across backends.** `store-postgres/tests/differential.rs` (not part of the suite, because it needs two backends)
loads one seeded corpus of 2 000 documents and 5 000 memory records into both backends and runs 5 000 seeded queries
for each of five readers: knowledge search ids, scores to four places and snippets, and memory recall orders, must be
**identical**. The corpus includes non-ASCII ids (`Ünïcödé`, CJK and combining sequences) and ids differing only in
case, so an ordering by any collation instead of bytes fails it. It runs once with a rotation in progress on the
PostgreSQL side. The knowledge eval gate runs on both and must give equal reports. This holds because the index is
the same tantivy code (4.8) and memory matching uses `umbel-store`'s FTS5-equivalent tokenizer (4.9).

### 3.4 The embedded reference backend, certified

Step 2 implements version 3 in `umbel-store-embedded` and certifies it on Linux and macOS: `StoreAdmin` over the
existing files, the state stores moved from `src/shared/` and `src/events/`, and the new groups. Its physical
`store-backup` directories of phases 2 and 3 stay readable by `store-restore` (6.2). Nothing it does today changes.

## 4. The PostgreSQL backend

### 4.1 Which servers (D135)

PostgreSQL 16, 17 and 18, and 19 once it is released and green in CI. The doctor's `backends.server` check fails a
major whose upstream end of life (a dated table compiled into the binary, from the versioning policy) has passed by
the host's clock, and a major below 16. A server that reports another product in `version()` (a service that speaks
PostgreSQL's protocol) is served only if certification passes on it (4.11); nothing is assumed from compatibility
claims.

Why 16 and not 15: a deployment set up during this phase on 15 would reach end of life on 2027-11-11 and the doctor
would then fail it. CI tests the oldest and newest supported majors (D147).

### 4.2 Connections and roles (D135)

- **Transport.** A TCP connection always uses TLS 1.2 or 1.3 through rustls with the `aws-lc-rs` provider, with the
  certificate verified and the host name checked (libpq's `verify-full`). The roots are the platform's, or only
  `ca_file`'s when it is set. Pools cache the validated TLS configuration (with TLS session resumption disabled so
  every reconnect runs a full verified handshake), so changes to `ca_file` or the platform trust store take effect
  only after the pool is rebuilt or the process restarts. There is no setting that weakens this. A `socket` connection
  uses the Unix socket.
- **Authentication.** On TCP, SCRAM-SHA-256 with **channel binding required** (`tls-server-end-point`), so a server
  holding a misissued certificate still cannot relay the login. `trust`, `password` (cleartext) and `md5` answers are
  refused by the client. On a socket, SCRAM or peer authentication.
- **Two roles.** The *runtime* role serves requests and runs certification. The *admin* role is used only by CLI
  commands that change the database's schema: `store-init`, `store-move` provisioning a new space, and
  `store-certify`'s creation and removal of its scratch schema. `serve` never holds it. The doctor fails when the
  runtime role is a superuser, has `BYPASSRLS`, has `CREATEROLE` or `CREATEDB`, owns any Umbel table, or may `CREATE`
  in an Umbel schema.
- **Session settings.** Each connection sets `application_name = 'umbel'`, `statement_timeout`,
  `lock_timeout`, `idle_in_transaction_session_timeout` and `plan_cache_mode = force_generic_plan` (8.2). Each
  transaction sets, with `SET LOCAL`: `search_path = pg_catalog, pg_temp`, with `pg_catalog` named first and the
  temporary schema named last so it is searched last; its access mode (`umbel.mode`, 4.5); and its reader
  (`umbel.reader`). `default_transaction_read_only = on` for read paths.
- **Names.** Every Umbel table, function and operator in SQL is schema-qualified (`us_….documents`,
  `OPERATOR(pg_catalog.&&)`), so no name depends on `search_path`. The only identifiers built into SQL are schema
  names from 4.3's mapping, which are base32 of an HMAC and never the space id.
- **SQL.** Every value is a bound parameter.
- **Pooling.** Rotation leases and the index writer hold session-level advisory locks on a dedicated connection,
  outside the pool (4.7, 4.8). A transaction-pooling proxy between Umbel and the server would release those locks and
  `SET` values between transactions, so the doctor's `backends.pooling` check sets a random session value on one
  connection, reads it back in a second transaction, and takes and re-checks a session advisory lock; it fails when
  either did not survive.
- **Failures.** A lost or refused connection is `Unavailable`; a pool wait past `store.lock_timeout_ms` is `Busy`.
  Either way the request fails closed and nothing is cached as an answer.

### 4.3 Layout (D136)

- `umbel_meta` holds the schema version, the space registry (lookup value of the space id, schema name, its retired
  or frozen mark), certification reports, move records, epoch metadata (never keys) and the index's file registry.
- Each space has its own schema: `us_` followed by the first 26 base32 characters of HMAC-SHA256 under the
  deployment's naming key (4.7, a keyring entry) over the space id. It is fixed-length, fits the 63-byte identifier
  limit, and does not reveal the space id to anyone without the keyring.
- A space's tables: `head` (one row: document revision, memory revision, frozen and retired marks, the current epoch,
  the live epochs); `documents`; `records`; `changes`; `graph_nodes`, `graph_edges`, `graph_applied`; `index_meta`,
  `index_atomic`, `index_files`, `index_chunks`; `memory_records`, `memory_versions`, `memory_keys`,
  `memory_partitions`, `memory_terms`, `memory_changes`, `memory_markers`, `memory_erase_requests`,
  `memory_erasure_outbox`.
- **Key columns** are `bytea` (lookup values, sealed values) or `text COLLATE "C"` (namespaces, kinds); integers for
  revisions and epochs. No column is `jsonb`: envelopes and metadata are canonical JSON inside seals. Times are
  `bigint` milliseconds since the epoch. Nothing is ordered by a collation (3.2).
- **One database per deployment** is recommended: `pg_class` and the statistics views show every role each schema's
  tables, their row estimates and sizes (4.12). The doctor's `backends.database` warns when the database holds
  schemas that are not Umbel's.
- Several backend instances may share one database; spaces never share a schema.

### 4.4 Transactions and revisions (D136)

- **Writes serialise per space on the `head` row.** Every write transaction begins with `SELECT … FROM head FOR
  UPDATE`, then takes the next revision from it. Revisions are therefore dense and in commit order, so a reader
  paging `changes` after a revision can never miss a change that commits later with a lower number. A sequence is
  never used for a revision (trajectory refresh).
- The memory store has its own revision on the same row, under the same lock; a document write and a memory write
  are never one transaction.
- **Reads that take several statements** (a page and its count, a recall's matches and statistics, an export) run in
  one `REPEATABLE READ READ ONLY` transaction, so they see one snapshot.
- Lock order is `head`, then rows in id-lookup order; nothing else locks, so writers cannot deadlock. A rotation batch
  takes the same locks in the same order (4.7).
- Compare-and-set (`Expect`) is checked inside the locked transaction, after opening the current seal (4.6).
- Uniqueness of an id is checked by the host inside the locked transaction, against the id's lookup value under every
  live epoch (4.7), because one id has different lookup values in different epochs.
- Advisory locks are used only for the index writer (4.8) and the rotation lease (4.7), keyed by a fixed namespace and
  the schema name.

### 4.5 Access inside the query, and row security behind it (D136)

- Access sets are `bytea[]` columns of lookup values (4.6) with GIN indexes; the reader's tokens, as lookup values
  under every live epoch, are a bound `bytea[]` parameter, and every read's `WHERE` holds `access && $reader` (and,
  for edges, both endpoints' and the origin's).
- **Defence in depth:** every table has row security enabled and forced. Each transaction declares its mode with
  `SET LOCAL umbel.mode` and, for reads, `umbel.reader`, from the same filter it binds into the query. Every policy
  reads them with `current_setting(name, true)`, which is `NULL` when unset, so a transaction that declared nothing
  sees no row.

| Table | Policy admits a row when |
| --- | --- |
| `documents`, `records`, `changes`, `graph_nodes`, `graph_edges`, `memory_records`, `memory_versions`, `memory_partitions`, `memory_terms`, `memory_changes` | `access && current_setting('umbel.reader', true)::bytea[]`, or `umbel.mode` is `derivation`, `admin`, `rotation` or `erase` |
| `memory_keys` | as above, through the record's access set, which the row carries |
| `head`, `graph_applied`, `index_meta`, `index_atomic`, `index_files`, `index_chunks` | `umbel.mode` is any declared mode (these hold no per-row access; every reader of the space needs them) |
| `memory_markers`, `memory_erase_requests`, `memory_erasure_outbox` | `umbel.mode` is `derivation`, `admin`, `rotation` or `erase` (amended in step 4b so `KeyAdmin` rotates and reference-counts their `epoch`/`wrapped_key` columns; `read` stays closed) |

- A derivation transaction is opened only inside a store write, as the host allows today (D54); `erase` only by
  phase 5's `erase_targets` and the erase itself; `admin` only by `StoreAdmin`; `rotation` only by `KeyAdmin`. A
  query that forgot its filter therefore still returns only readable rows. This guards against Umbel's own bugs, not
  against a compromised host, which holds the role's credentials.
- `tests/rls.rs` runs a deliberately unfiltered `SELECT` on every table under each conformance reader, and under no
  declared mode, and must see only readable rows, and none respectively.

### 4.6 Sealing: the database never sees content (D137)

**Every content-bearing value, and every identifier that carries text, is sealed by the host before it reaches
PostgreSQL.** The database, its write-ahead log, its replicas, its backups and its operators see what section 4.12
lists, and no content.

| Sealed, with a lookup value where SQL must find or filter by it | Sealed only | Plain |
| --- | --- | --- |
| Document ids (collection paths), record ids, change targets; graph node ids (`doc:`, `heading:`, `dir:`, `tag:`, `owner:`, `symbol:`) and edge endpoints and origins; access tokens; owners and principals; memory scope values (`project`, `agent_id`, `agent`, `session`, `capture_key`) and `tags`; memory content hashes; the space id | Document bytes, frontmatter, title; record bodies; envelopes whole; every content hash not looked up; graph node labels and edge attributes; index files; memory `subject` and `text`; memory invalidation reasons; every mirror (below) | Revisions and versions, epochs, times (`bigint` milliseconds), collection and type names, plugin namespaces and kinds, record and change kinds, edge kinds, memory class, status and lifecycle flags, sensitivity, padded sizes, token counts, trace ids |

- **Data keys.** Each stored row version of knowledge, records, graph and index files gets a fresh random 256-bit key
  from the operating system; each **memory record gets one key for all its versions**, as D82 decided and as the
  embedded `record_keys` table holds. Values are sealed with XChaCha20-Poly1305 (`chacha20poly1305`, as D82) under
  the data key, with a random 192-bit nonce. The data key is stored in the row (`memory_keys` for memory), wrapped
  under the space's epoch key with the space, table, row identity and epoch as associated data, and deleted with the
  row version or, for memory, by forget.
- **Lookup values** are HMAC-SHA256 under a lookup key derived (HKDF-SHA256) from the epoch key: one per epoch for
  knowledge, graph and records; one per epoch **and access partition** for memory (4.9). Each row records the epoch
  its lookup values were computed under. Queries bind the lookup value of each wanted id or token under every live
  epoch (4.7).
- **Ordering happens in the host.** No order over a sealed value is possible in SQL. A listing ordered by id reads
  the readable rows' sealed ids under the reader filter, opens them and sorts by UTF-8 bytes, then pages; it caches the
  sorted id list per (space, document revision, reader filter, live epochs) in the instance's memory, for at most 60
  seconds. `show` reports the cache's size.
- **Every plain column is bound to its row.** Each row's seal contains a mirror: the canonical JSON of the row's plain
  and lookup-bearing columns as plaintext (its owner, access tokens, sensitivity, expiry, validity and recorded
  times, invalidation status, flags, revision or version, and for memory its scope values and tags). A read opens the
  seal, recomputes each lookup value from the mirror under the row's epoch, and compares every column with the
  mirror. Any difference is `STORE_CORRUPT`: the read fails closed and `store.check` reports it. A database that
  widens an access set, revives an expired or invalidated record, changes an owner, moves a value to another row or
  space, or swaps two rows' keys yields a row that does not open or does not match. A write that changes a plain
  column re-seals the mirror (memory: under the same record key). The database can withhold or roll back rows
  (availability), but it cannot read content or widen who reads it.
- **Associated data** of every seal is the space id, table, row identity (the plaintext id inside the seal, and the
  version or revision) and the associated-data version (4.9).
- **Padding.** Content values are padded to the next multiple of 256 bytes before sealing; identifiers and other
  short values to the next multiple of 64 bytes, so lengths reveal only those buckets.
- **What it costs in function, stated:** a deployer cannot read or report on content or identifiers with SQL tools;
  content is reached only through commands, under the reader filter, as principle 10 intends.

### 4.7 Epochs, the keyring and the erasure horizon (D138, D149, owner question 3)

PostgreSQL cannot erase bytes: a deleted or updated row stays in dead tuples until vacuumed, in the write-ahead log
until recycled, and in archives, replicas and backups for as long as they are kept. SQLite's `secure_delete`, which
phases 3 and 4 rely on (D73, phase 4 section 9.1), has no equivalent. Sealing turns erasure into key destruction,
and this section bounds every place a key can survive.

#### The key hierarchy

| Key | Wraps or derives | Where it lives | Destroyed |
| --- | --- | --- | --- |
| Data key | One row version's values, or one memory record's | In the row, wrapped under an epoch key | With the row version; for memory, by forget (D82) |
| Epoch key | The space's data keys written or rewrapped during the epoch; its lookup keys (HKDF) | The keyring, wrapped under a period key (`postgres` keyring) or as a file (`files` keyring) | After the recovery window, once no row references it |
| Period key | Every epoch key of one backend instance and one period of `rotate_hours` | The key service, never exportable | When every epoch key it wraps is destroyed |
| Root key | The keyring's long-lived entries: host keys (5.5), the naming key (4.3), the `attest` key (2.3), the state lookup key (5.3) | The key service, never exportable | Retired by `store-root-rotate` |

#### The key service (D149)

`shared` deployments, and any deployment with a `postgres` keyring, need a key service that can truly destroy keys:

```rust
pub trait KeyService: Send + Sync {
    fn descriptor(&self) -> KeyServiceDescriptor;          // kind, product, deletion_delay_days as configured
    fn create(&self, label: &str) -> Result<KeyHandle, KeyServiceError>;
    fn wrap(&self, key: &KeyHandle, secret: &[u8; 32], aad: &[u8]) -> Result<Vec<u8>, KeyServiceError>;
    fn unwrap(&self, key: &KeyHandle, wrapped: &[u8], aad: &[u8]) -> Result<Zeroizing<[u8; 32]>, KeyServiceError>;
    fn destroy(&self, key: &KeyHandle) -> Result<Destroyed, KeyServiceError>;
    fn state(&self, key: &KeyHandle) -> Result<KeyState, KeyServiceError>;   // active, destroying, destroyed
}
```

- **`pkcs11`** is the implementation in this phase, through `cryptoki`. `create` makes an AES-256 token object with
  `CKA_TOKEN`, `CKA_SENSITIVE` and `CKA_EXTRACTABLE = false`; `wrap` and `unwrap` are `CKM_AES_GCM` encryption with
  the associated data; `destroy` is `C_DestroyObject`. `serve` refuses a key whose attributes show it was ever
  extractable (`CKA_NEVER_EXTRACTABLE` false). A PKCS#11 library reaches hardware security modules and the cloud
  services that ship one; which vendors' libraries meet these calls is a follow-up, checked per vendor before the
  doctor admits it.
- **`test`** is an in-process service compiled only with the `testkit` feature. SoftHSM, which CI uses through
  `pkcs11`, keeps its token as files, so the doctor's `keyring.key_service` fails a SoftHSM token outside `testkit`
  builds: a software token on the instance's disk destroys no better than the `files` keyring.
- **The keyring holds only wrapped material.** Its database stores each epoch key wrapped under its period key, and
  each long-lived entry wrapped under the root key, with associated data naming the entry. A stolen keyring database,
  any of its backups or its dead rows open nothing without the key service.
- **Instances hold unwrapped keys in memory only**, zeroized when dropped. Each instance reads the keyring's
  `generation` at most every 30 seconds, and before every rotation step; a changed generation makes it drop every
  epoch key the keyring no longer lists as live and re-read the rest. A destroyed epoch key therefore leaves every
  instance's memory within 30 seconds of the destruction's commit. The key service also refuses to unwrap a destroyed
  key, so no instance can load it again.

#### Epochs and rotation

- **Each space has one current epoch.** Every `rotate_hours` (default 24) a new epoch begins. A period key is created
  for the backend instance's new period on first use, under the rotation lease.
- **Rotation, step by step,** each step its own transaction, so a rotation killed at any point is finished by the next
  one:
  1. *Create.* A fresh epoch key `E+1` is written to the keyring, wrapped under the period key, state `created`.
  2. *Switch.* In the space, under the `head` row's lock: `current_epoch = E+1`, and `E+1` is added to `live_epochs`.
     From this commit on, every write seals and wraps under `E+1` and computes lookups under `E+1`. The keyring entry
     becomes `current`.
  3. *Rewrap in batches.* Under the `head` lock, at most 256 rows still on epoch `E`, locked in id-lookup order: each
     data key is unwrapped under `E` and rewrapped under `E+1`; each lookup value is recomputed under `E+1` from the
     opened mirror; the row's epoch becomes `E+1`. The `head` lock is held for one batch only, so writes wait at most
     one batch. Index files and their chunks, memory keys and memory terms (4.9) are batches like any row.
  4. *Retire.* When no row on `E` remains, `E` leaves `live_epochs` (under the `head` lock) and its keyring entry
     becomes `retired` with its retirement time.
- **Reads during a rotation** read `live_epochs` in their own snapshot and bind lookup values under each, so every row
  matches under the epoch it is on; reads are byte-identical before, during and after (suite `rotation`).
- **Who rotates.** `serve` rotates when an epoch is due, in batches between requests, under a session-level advisory
  lock held on a dedicated connection outside the pool (the lease), so one instance does it; `store-rekey` (CLI,
  operator) does the same on demand, and `store-rekey --now` starts a new epoch at once. Rotation is never in a
  request's path. The doctor's `store.epochs` warns when rotation is more than one epoch late and fails at four.
- **Destroying an epoch.** After `recovery_days`, a retired epoch is destroyed by the lease holder: in one transaction
  per space it counts every row on that epoch across every table; any count above zero refuses the destruction with
  `EpochInUse` and the doctor fails `store.epochs`. When every space's count is zero the keyring entry is deleted,
  the keyring's `generation` is bumped, and, once no live entry is wrapped under it, the period key is destroyed in
  the key service. A destruction killed part-way is resumed by the next lease holder from the keyring's state.
  One the content side committed (`umbel_meta.epochs` says `destroyed`) but the keyring has not caught up with is
  replayed only once the keyring's own `retired_at` plus `recovery_days` has passed, even after a confirmed
  `store-rekey --destroy-before`: until then the replay is skipped, not failed, and an entry the keyring does not yet
  hold as retired is marked retired when the replay finds it. The content side's timestamps never shorten the window,
  and only the lease holder's maintenance and `store-rekey`, which know the window, replay (#3939).

#### What a delete, forget or replace does

The row version, or the memory record's key, is deleted at once, so nothing reaches it through Umbel. Copies outside
the live database (dead tuples, the write-ahead log, archives, replicas, backups) hold that key only wrapped under the
epoch key of the time; that epoch key is held only wrapped under its period key; and once the period key is
destroyed in the key service, no copy of either database, from any time, can be opened by anyone.

#### The erasure horizon, stated honestly

| Keyring | The horizon of a delete or forget | What Umbel cannot bound |
| --- | --- | --- |
| `postgres`, with a key service (required for `shared`) | Up to one epoch (until the next rotation rewraps the live rows away from the epoch the deleted key's copies are under), **plus the recovery window, plus the key service's own deletion delay** (`deletion_delay_days`, which the deployer takes from their service: for example AWS KMS's 7 to 30 days plus up to 24 hours, or Google Cloud KMS's up to 45 days from the scheduled destruction, or a hardware module's backup retention) | Copies of plaintext made outside the database: archives (2.2), the index cache (4.8), what agents copied elsewhere; and the key service's own honesty about its deletion |
| `files` (single machine only) | Up to one epoch, plus the recovery window, **plus the life of any file-level copy of `state/keys/`** (filesystem snapshots, machine backups), which Umbel cannot see | As above, and every file-level copy of the keyring |

`workspace-show` and `store-show` state the horizon per space in these terms, from the configuration, with the
`files` row's unbounded part named, never a single number of days. No document, result or message says that anything
is "beyond recovery after N days" without the key service's delay and the stated exceptions.

#### The keyring's separation

- **The keyring must be on another cluster** than every content database, so its backups and operators can be kept
  apart. At every start, `serve` and the doctor's `keyring.separate` read `pg_control_system()`'s
  `system_identifier` from the keyring and from every content database, **under the runtime role**, which PostgreSQL
  18 lets every role call by default; `store-init` records the values. Start fails when they are equal, or when
  either cannot be read (a server that revoked the function), naming the grant to restore.
- **What the check proves.** Equal identifiers prove the two are one cluster or a physical copy of one (a replica, a
  restored base backup), which is refused. Different identifiers prove only that they are different clusters by
  lineage. They do not prove that the clusters' backups, disks or operators are separate, which the deployer
  arranges and the documentation tells them to. A server that lies about its identity defeats the check; it is a
  check against mistakes, not against a hostile database.

#### The root key: rotation and compromise

- **`store-root-rotate`** (CLI, operator, keyring admin role): creates a new root key in the key service, rewraps
  every long-lived keyring entry under it in one keyring transaction, records the new key's handle, then destroys the
  old root key in the key service. Instances reload at their next generation check. Run yearly at least; the doctor's
  `keyring.root_age` warns at 400 days.
- **The first root key** is created by whichever instance opens a keyring that has none, behind the same durable
  allocation intent as a rotation: a `root_alloc` row in `pending_key_destructions`, committed before the key service
  creates the key and deleted in the transaction that publishes it, so a crash between the two leaves a key that
  `resume_pending_destructions` destroys. The runtime role writes that row, and `state`, only through two
  `SECURITY DEFINER` functions that act only while the keyring has no root key; the first makes the key's random
  label itself and holds its allocation lock, so a caller never names the key an intent would later destroy (#3940).
- **Compromise of the key service's credentials, or of a host holding unwrapped keys:**
  1. Revoke the leaked credentials in the key service; give the instances new ones.
  2. `store-root-rotate`, so the old root key is destroyed.
  3. Rotate every host key (`store-rekey --host-keys`): confirmations, cursors, relays and person decisions in flight
     become invalid and are asked for again.
  4. `store-rekey --all --now`: every space starts a new epoch under a new period key and rewraps away from the old
     ones.
  5. Decide on the old epochs: destroying them at once (`store-rekey --destroy-before <time>`) ends recoverability
     from every backup taken before; keeping them to the end of the window keeps backups usable but leaves the
     exposed keys alive for that long. The command asks the operator to name the choice; it has no default. A
     destruction interrupted after the content side commits it is replayed only after the window, as **Destroying
     an epoch** says, and `store-rekey` reports `destructionCompleted: false` while it still holds a key it was
     asked to destroy or one the content side already counts destroyed.
  6. A deployment whose `files` keyring was copied off the machine follows the same steps with the copy treated as a
     leaked credential: rekey everything and destroy the old epochs.

#### Losing the keyring

Losing the keyring or the key service's keys loses every PostgreSQL space's content, as losing `memory.keys` loses
memory today. The doctor's `keyring.backup` check reports the age of the keyring's last verified copy when the
deployer records one with `store-keyring-verify`, and warns when none is recorded.

### 4.8 The index on PostgreSQL (D139)

The index is **the same tantivy code** as the embedded backend (index schema 3, per-filter statistics, readable
prefix expansion and snippets, the total tie order), moved to `umbel-store-lexical` and made generic over tantivy's
`Directory`. The PostgreSQL backend supplies `PgDirectory`:
- **Segment files** are rows of `index_files` (name lookup value, sealed name, size, epoch, deletion time) with their
  bytes in `index_chunks`: sealed chunks of 1 MiB each, so no value approaches PostgreSQL's 1 GB field limit and no
  read holds a whole segment in one value. Segment files are immutable once written.
- **Every `atomic_write` file** (`meta.json` and `.managed.json`) is a row of `index_atomic`, sealed. A commit
  replaces them in one transaction with a compare-and-set on `index_meta.generation`: `UPDATE … SET generation =
  $g + 1 … WHERE generation = $g`; zero rows updated means another writer committed, and the session fails with
  `Busy` without writing.
- **Locks.** `INDEX_WRITER_LOCK` is a session-level advisory lock held on a dedicated connection for the writer
  session's life; waiting past `store.lock_timeout_ms` is `Busy`; one writer at a time across every machine.
  `META_LOCK` is an in-process lock only: on another machine, a reader is protected by deferred deletion.
- **Readers** keep a local cache under `state/cache/index/<backend>/<schema>/`, mode 0700: each file is fetched,
  opened, checked against its seal and written once. **Every search first reads `generation`** and reloads when it
  moved, so a commit on one machine is seen by the next search on any machine.
- **Deletion is deferred.** A file tantivy deletes is marked and purged, with its chunks and data key, after ten
  minutes, so a reader on another machine that read the previous generation can still fetch it.
- **The cache is plaintext on the instance's disk**, as the embedded index is: it holds every indexed document's
  terms and stored fields. A retired or moved space's cache is deleted; at start, a cache whose schema is no longer
  registered is removed. 4.6's claim does not cover the cache, and 8.2 says so.
- **Prefix timing (phase 5's follow-up, carried here).** A prefix's expansion walks each segment's dictionary until
  it has 256 readable terms, so its time grows with the hidden terms it passes. Cutting the walk off at a fixed count
  would let hidden terms push readable ones past the cut and change a reader's results, which 3.2 forbids. So the walk
  stays exact, the channel is stated in 8.2, and step 4d measures it on the exit's and the eval's corpora; if it is
  measurable there, step 4d adds per-filter term lists, built at index commit for each distinct reader filter seen,
  which keep results exact and make the walk's length independent of hidden terms, on both backends alike.

Ranking, snippets and every exactness property are therefore identical across backends, which `differential.rs` and
the eval gate hold (3.3).

### 4.9 Memory on PostgreSQL (D140)

- **Rows.** `memory_records` and `memory_versions` hold 4.6's sealed and plain columns; `memory_keys` holds one
  wrapped key per record. Every access, bitemporal, expiry, flag, scope and tag condition is in the matching
  statement, as D70 requires: scope values and tags by their lookup values.
- **Seals.** Every version's fields use D82's construction under the record's key. D82's associated data (space, id,
  owner, part, version) is extended by 4.6's mirror; each row records its associated-data version (1, D82's; 2,
  extended). A restored row keeps the version it was sealed under and opens with it; a move re-seals under the
  target's version.
- **Access partitions.** Records with the same access set form a partition, a row of `memory_partitions` (its id, its
  access lookup values, its epoch). Every memory lookup value (terms, prefixes, tags, scope values, the content hash) is
  an HMAC under a key derived from the epoch's lookup key and the partition's canonical access set. A query computes
  its lookup values for each partition the reader can read (read from `memory_partitions` under the reader filter, in
  the same snapshot), at most 512 partitions per statement, in as many statements as needed. **So a writer who chooses
  a word and watches the database can correlate it only with records in partitions it wrote to**, which a writer can
  only do for access sets its own records may carry; it learns nothing of records in other partitions. Someone who watches the queries rather than the data sees one recall's lookup values for all of its reader's partitions at once, and so links them (4.12, D239).
- **Terms.** The memory tokenizer of `umbel-store` (FTS5's `porter unicode61 remove_diacritics 2`, ported in phase 5
  step 7) tokenizes each record version at write. `memory_terms` holds **one row per record version and column**:
  `terms bytea[]`, the lookup values of its distinct tokens, and `prefixes bytea[]`, the lookup values of each token's
  prefixes of one to six characters; both arrays are padded with random values to the next power of two of at least
  16. GIN indexes serve `&&` and `@>`. No positions are stored.
- **Matching.** The query, parsed in `umbel-store` as today, is tokenized the way FTS5 tokenizes a query. A term
  matches on `terms`; a prefix of up to six characters on `prefixes`; a longer prefix on its first six characters,
  then is confirmed in the host. Phrases match all their terms in SQL and are confirmed in the host. Confirmation opens
  the candidate's text and re-tokenizes it, which is exact: FTS5's own definitions decide. `+` and `-` as D70 defines
  them.
- **Ranking.** Phase 5 step 7's: FTS5's `bm25()` formula over the reader's statistics, then tier, recorded time and
  id. Document counts and token totals come from SQL counts of plain token counts under the reader filter; term
  frequencies from the host's re-tokenization of each readable match it ranks, which phase 5 step 7 already opens.
- **Bounded SQL work.** A recall runs at most `ceil(partitions / 512) × 3` statements, each with its candidate count
  capped at 50 001, so the refusal of phase 5 (50 000 matches) is decided without reading more; each statement is
  under `statement_timeout`.
- **Forget** deletes the record's key, versions, terms and partition reference in one transaction, writes the
  tombstone and the `Erased` change, and keeps D83's marker discipline, so an interrupted forget is rolled forward by
  the next writer. A forget during a move's freeze is `SPACE_MOVING` (6.3). The erasure horizon (4.7) bounds every
  other copy.
- **Erase (phase 5's 8.4 and 8.5).** `erase_targets` runs under `umbel.mode = erase`, selecting by the owner's lookup
  value under every live epoch and every partition, through equivalents, whatever the access set. `memory_erase_requests`
  holds phase 5's request rows (id, the space, the target's lookup value, the plan's hash, the first eraser sealed,
  times). `memory_erasure_outbox` holds phase 5's outbox rows, sealed, **inserted in the same transaction that deletes
  the record keys**; each named instance's row is marked done after its sweep commits.
- **Rotation** recomputes each version's `terms` and `prefixes` under the new epoch from the opened text (4.7, step
  3), and rewraps the record key.
- `differential.rs` holds recall orders identical to the embedded backend's (3.3).

### 4.10 Schema versions and migration (D148)

- `umbel_meta.schema_version` is 1 in this phase. The host refuses a database whose version is newer than it knows
  (`STORE_SCHEMA_TOO_NEW`) and one that is older (`STORE_SCHEMA_OUTDATED`, naming `store-init`).
- `store-init` (CLI, operator, admin role) creates `umbel_meta`, the roles' grants, each declared space's schema and
  the row security policies, and upgrades an older schema version, each upgrade in one transaction. It is idempotent.
- `serve` and every other command never change the database's schema.

### 4.11 Certification on the deployer's own server (D141)

The CI certifies the backend kind against PostgreSQL 16 and 18. A deployer's server may still differ: a managed
service's isolation, locking or extension behaviour, or a protocol-compatible product. So:
- `store-certify --backend <id>` (CLI, operator) creates a scratch schema and grants the runtime role exactly what
  `store-init` grants on a space, **under the admin role**, then runs the whole suite **under the runtime role**, with
  writer children that re-run the CLI (`--child`), then drops the schema under the admin role. A suite that passed only
  with the admin role's rights would prove nothing about `serve`.
- It records section 2.4's report in `umbel_meta`, with its `mac` under the keyring's `attest` key, so the database's
  operator cannot write a passing report.
- A space is served on a backend instance only when a passing, verified report exists for its server's product and
  major, the crate's version and schema version, and the suite version. Otherwise every call to the space is
  `STORE_BACKEND_UNCERTIFIED` and the doctor's `backends.certified` fails, naming the command to run. A minor update of
  the server needs no new report; a major upgrade or an Umbel upgrade that changes the suite does.

### 4.12 What the database still sees

Sealing hides content and identifiers. It does not hide the shape of the data or how it is used. Anyone who can read
the content database, its log, replicas or backups learns the following, and nothing in this phase hides it:

| Seen | From | What it can tell |
| --- | --- | --- |
| That a deployment exists and how many spaces it has | Schema names in the catalog | Not the space ids (4.3) |
| Row counts and sizes per table and space | `pg_class` (`reltuples`, `relpages`), the `pg_stat_*` views, the files | How many documents, records, edges, memory records and versions each space has, and how fast they grow |
| Padded sizes of every sealed value | The columns | Each document's size within 256 bytes; each id's length within 64 |
| Token counts per memory column; padded term and prefix array sizes | `memory_versions`, `memory_terms` | Each record's length in tokens; its distinct-token count within a power of two |
| Which records share a term, within one partition and epoch | Equal lookup values in `memory_terms` | Frequency analysis inside a partition (for example, the most common lookup value is probably a common word), and which records mention the same thing. Not across partitions or epochs at rest (but see the next row) |
| That one recall's lookup values stand for the same words across the reader's partitions | Statement logs, `pg_stat_statements`, a captured connection's bound parameters: one recall sends each query word's lookup value for every partition the reader can read, together | Which lookup values in different readable partitions are the same word, so frequency analysis can join those partitions. Only partitions that reader can read, and only within an epoch. Accepted by the owner (D239) rather than a costlier query scheme |
| Which documents link to which, and node degrees | Lookup values of edge endpoints | The graph's structure, never its labels |
| Which records share an access set, owner, scope or tag | Equal lookup values within an epoch | Groupings, not names; a writer who controls a principal's name and can write a record for it can recognise that principal's lookup value |
| Times | Plain `bigint` columns | When each row was written, changed, valid, recorded, expired; the bitemporal history's timing |
| Revisions, versions, kinds, class, flags, sensitivity, collection and type names, namespaces | Plain columns | The space's structure and its plugins |
| Trace ids | Plain columns | Which rows one call wrote; trace ids are random and carry no content |
| Access patterns | Statement logs, `pg_stat_statements`, timing | Which rows are read when, how often, by how many queries |
| The epoch of every row | Plain column | Rotation progress |
| Record-lane structure, declarations, token counts, postings, dimensions and decision polarity | `record_kinds`, `record_lane` (`n0..n3`, `affirmed_seq`), `record_terms` (`field`, `tf`), `record_keys` (`key_pos`), `record_vectors` (`model`, `dims`), `record_evidence` (`verbatim`), `record_decisions` (`decision`, `at`), `record_charges` (`postings`), `doc_standing` | Which declared kinds exist and their schema JSON (`decl_json`), record/posting counts per kind, per-field token counts and term frequencies, vector model/dimensions, whether a record is affirmed or has verbatim evidence, and when decisions occurred — never record text, key values, match strings, document ids, speakers, rules, principals or vector floats |
| Record-lane term, key-value, match-digest and principal equality within one space and epoch | Space-epoch-keyed HMAC lookup values in `record_terms`, `record_keys`, `record_lane.match_digest_lookup`, `record_evidence.doc_lookup`, `record_decisions.by_lookup` and `record_charges.principal_lookup` | Which declared records share a term (per field), key value (per key slot), normalised match digest, cited document, decider or charged principal within an epoch (and frequency distribution inside a kind). Lookup values are domain- and epoch-separated (never correlated across domains, spaces or epochs), and a writer who can write to a declared kind can recognise lookup values of strings it writes within the current epoch |

On the state backend (5.3) the same applies:

| Seen on `@state` | From | What it can tell |
| --- | --- | --- |
| Sequence numbers, store id, epochs, trace ids and times | `head.{journal_seq, current_epoch, live_epochs, store_id}`, `epoch` on all 13 epoch-bearing tables, `journal.seq`, `events.seq`, `event_heads.{last_event_seq, last_journal_seq}`, `limit_hits.id`, `limit_bytes.id`, `usage_events.seq`, `trace_id` (`journal`, `events`), and millisecond `bigint` timestamps (`at_ms`, `created_ms`, `updated_ms`, `expires_ms`, `decided_ms`, `lease_until_ms`, `minute_ms`, `started_at`, `heartbeat_at`) | Ordering, retention/expiry timing, rotation progress, and which journal/event rows came from one call — never command inputs, payloads, byte counts (`limit_bytes.amount` and `usage_drops.count` are sealed inside mirrors), or journal space attribution (`journal` carries no `space_lookup`) |
| Person approval workflow states | `person_decisions.status`, `person_logins.status` | Lifecycle state transitions (`pending`, `approved`, `denied`, `expired`, `used`) for pending/completed approvals and browser logins — never call arguments, subjects, verifiers, or browser cookies |
| Shared deployment membership, authority intent, and migration receipts | `deployment_instances.{instance_id, binary_version, config_digest}` | Which live host instances (or `move:<id>` / `move-receipt:<id>` / `authority:fence` / transient pre-epoch `authority:init` rows) are registered, their Umbel version, and their canonical SHA-256 config digest (or non-secret 128-bit bootstrap fence nonce on transient `authority:init` before `authority:fence` replaces and deletes it) — never secrets or raw config |
| Per-row event access sets | `events.access` | Keyed reader-token HMAC array enforced by forced RLS (`umbel.reader`), never plaintext principal names |
| Keyed lookup equality | `state_lookup` (+ `state_lookup_prev`) lookups on `nonces.key_lookup`, `limit_hits.key_lookup`, `limit_bytes.key_lookup`, `person_decisions.id_lookup`, `person_logins.{id_lookup, decision_lookup, browser_lookup}`, `tasks.id_lookup`, `usage_events.{id_lookup, task_lookup}`; epoch-keyed lookups on `event_heads.space_lookup`, `events.space_lookup`, `cursors.{space_lookup, key_lookup}`, `person_decisions.{call_lookup, subject_lookup}`, `person_logins.kind_lookup`, `tasks.{owner_lookup, status_lookup}`, `usage_events.owner_lookup` | Equality grouping within each domain (and within an epoch for epoch-keyed lookups) without revealing keys, spaces, owners, login kind (`list` vs `decision`), or task status (`working` / `completed` / etc.) in plaintext |

## 5. Several machines behind one URL (D145, owner question 2)

### 5.1 Deployment modes

`deployment.instances = "single"` is today's model: every process on one machine, sharing `state/` under the
workspace lock (D29) and `state/shared/` (D126). `"shared"` lets any number of machines serve one deployment behind
one URL. Each machine runs the same `umbel.toml` and the same plugin set from its own workspace directory; nothing
mutable lives on its local disk except caches.

### 5.2 Where each piece of state lives

| State | `single` | `shared` |
| --- | --- | --- |
| Space stores | The space's backend instance, `embedded` or `postgres` | A `postgres` instance (required) |
| Journal and events (D29) | `state/journal.jsonl` and `state/spaces/<space>/events.jsonl` | The state backend's `EventLog` (5.3) |
| Cursors | `state/spaces/<space>/cursors/` | The state backend |
| Nonces, relay evidence, gateway `jti`s, spent decisions | `state/shared/nonces.sqlite3` | The state backend |
| Person decisions and logins, tasks, limit counters | `state/shared/*.sqlite3` | The state backend |
| Usage events | `state/usage/` | The state backend |
| Confirmation, approval, cursor, relay, person and limits keys | `state/keys/` | The keyring, under the root key (5.5) |
| Epoch keys | The keyring | The keyring, under period keys |
| Index cache | — (embedded indexes live with their store) | `state/cache/` (derived, per machine) |

The PostgreSQL implementations keep each trait's phase 5 semantics: `consume` is `INSERT … ON CONFLICT DO NOTHING`
answered by the affected row count; limit windows and leases are computed in SQL.

### 5.3 Host state on PostgreSQL: sealed, in one transaction

**What is sealed.** The state backend is a backend instance with its own schema (`us_` and the HMAC of the reserved
name `@state`), its own epochs, period keys and rotation, exactly as a space's (4.6, 4.7). Only these stay plain:
sequence numbers (journal and event), trace ids, and times (`bigint` milliseconds). Everything else is sealed:

| Store | Sealed | Lookup values |
| --- | --- | --- |
| Journal | The whole entry except `seq`, `traceId` and the time: command, input, actor, context digest and fields, output budget, the result with its metadata, the tape | None |
| Events | The whole event except `seq`, `journalSeq`, `traceId` and the time: command, actor, record, changes, the provenance envelope with its `sources` and `constraints`, the cursor | The space id; the event's access tokens, so `event-list` filters inside the query and row security stands behind it (4.5) |
| Cursors | The cursor's name and value | The consumer's name |
| Nonces, relay evidence, `jti`s, spent decisions | Any payload | The key |
| Person decisions and logins | Everything but times and status: the PKCE verifier, the `nonce`, the preview's hash, the declared ids, the decision | The decision and login ids, the browser hash |
| Tasks | Request, progress, result and owner | Task id, owner |
| Usage | Every field but the time | Owner |
| Limit counters | The counter's key | The counter's key |

Lookup values for keys that are random (nonces, `jti`s, decision, login and task ids) and for limit counters use the
**state lookup key**, a long-lived keyring entry under the root key, because those rows hold no content and must be
found across epochs by a value Umbel cannot recompute; `store-root-rotate` replaces it and keeps the old one until the
longest-lived row under it has expired. Every other lookup value is epoch-keyed.

**The person row's erasure bound replaces `secure_delete`.** On one machine the person store relies on SQLite's
`secure_delete` to remove a login's verifier and nonce from the file when the row is purged, one hour after expiry.
On PostgreSQL the purged row stays in dead tuples, the log and backups, sealed under its row's data key, which is
wrapped under the state backend's epoch of the time. So a purged person row is recoverable by anyone holding the
database copy, the keyring and the key service until that epoch's period key is destroyed: up to one epoch plus the
recovery window plus the key service's deletion delay after the purge. A PKCE verifier and a `nonce` are useless
once their login has expired, so what the bound protects is the record of who logged in when.

**The journal and its events in one transaction.** The host's projecting sink implements AFD's `JournalSink` over
`EventLog`. In a shared deployment, one transaction locks the journal's head row, appends the sealed journal entry
with the next journal sequence, and appends each projected event with its space's next event sequence. Sequences are
dense and in commit order (4.4). There is no `projection.pending` window, because the entry and its events commit
together; `event-rebuild` still rebuilds every stream from the journal. D66 stays as decided: a journal failure does
not change a command's result, and `store-check` reports a store change with no journal entry.

**The head row's throughput, stated.** Every command is journaled, reads included (D29), so every command of the
whole deployment takes the journal's head row lock for one short transaction. The deployment's command rate is
therefore bounded by how many such commits the state backend makes per second on one row: roughly the inverse of its
commit latency, typically hundreds to a few thousand per second, and fewer on a remote or synchronously replicated
server. Exit point 5 measures it with 64 concurrent callers over two instances and records the figure in STATUS.md;
the target is at least 300 journaled commands per second on the CI runner. On Linux runners CI fails the step below
200 and warns below 300 (D243, #4390, #4476).

**Rate-limit writes do not wait for the disk (D244).** Every request also passes two rate limits, by address and by
principal, and each admission holds its key's advisory lock across both instances until it commits. Admissions and
byte samples therefore commit with `synchronous_commit = off` for their own transaction: other instances see them at
commit as before, but a database crash can lose the counted calls not yet flushed (about three times
`wal_writer_delay`), and a failover the calls not yet replicated (these commits no longer wait for a synchronous
standby), so a caller can briefly exceed its limit after either. The journal keeps at least `local` (D242) and every
other state write the server's setting. Crash recovery can reuse the lost transactions' ids and repeat
`limit_delete_gen` values, which the hosts' verified window caches trust, so each rate-limit transaction reads a
server start marker and a new marker replaces the caches.

### 5.4 One clock for shared decisions

Every comparison that several machines must agree on (a nonce's expiry, a limit window, a task lease, a person
decision's expiry) uses the state backend's clock (`clock_timestamp()`), never the instance's. The command context's
recorded clock is unchanged for everything that is journaled. The doctor's `deployment.clock` warns when an
instance's clock differs from the database's by more than five seconds.

### 5.5 Host keys

In a shared deployment the host keys are keyring entries under the root key, created once under a race by the first
instance (an `INSERT … ON CONFLICT DO NOTHING`, then a read), and every instance holds them in memory. `state/keys/`
must not exist; the doctor's `deployment.local_state` fails when `state/keys/`, `state/shared/`,
`state/journal.jsonl` or any `state/spaces/<space>/` is present, so a machine cannot silently serve from local state.
`store-move --state` (6.4) carries a single-machine deployment's existing state into the state backend.

### 5.6 What each machine checks at start

`serve` refuses to start, naming the failing check, unless: the configuration is version 6 and loads; the state
backend and every space's backend are reachable, not behind a transaction-pooling proxy, at the supported schema
version and certified (4.11); the keyring opens through the key service and is separate (4.7, checked now, under the
runtime role); and the local state is empty (5.5). Each machine also records itself in the state backend (instance id,
binary version, configuration digest), and the doctor's `deployment.config` fails when two live instances report
different configuration digests or binary versions outside one minor release.

Of `[auth]` and `[access]`, the digest covers every setting, with these local differences left out: the path of a
certificate or key file (its contents count), the name of a secret's variable, and the order of a group's members, a
service rule's clients, an issuer's algorithms, a login's scopes and `uv_amr`, and the gateway's scopes and certificate
pins ([#6256](https://github.com/lushly-dev/afd/issues/6256)). Any other list counts in the order written. The
principal's `policyVersion` hashes both tables as written, so it is left out.

### 5.7 Authentication under `shared`

`auth.mode` must be `oauth` or `gateway` (2.1). Every phase 5 rule holds unchanged; only where its state lives moves.

### 5.8 Content under `shared`: store-held collections (D146)

A collection's files are the source of its documents today: `sources-sync` reads them, and applying a proposal writes
the file through `content_write` before the document. On several machines each would read and write its own copy of
the folder, and nothing in Umbel can prove that every machine sees the same folder at every moment: a machine that
sees an older copy serves stale knowledge, and a sync from it overwrites newer knowledge. **So under `shared` every
collection is store-held** (`source = "store"`). This is settled as a correctness choice under the delegation (D146),
not asked of the owner:
- The document store is the source. Applying a proposal writes the document under compare-and-set on its revision and
  hash; no file is written, and `content_write` is not used.
- `sources-import` (CLI, operator) reads a folder (the collection's `root` by default) and writes each changed file
  as a document, under compare-and-set, with origin `import`. It refuses to overwrite a document changed since the
  folder's last import or export unless `--force` names it; the person decides.
- `sources-export` (CLI, operator) writes the collection's documents to a folder, so it can be kept in git or
  reviewed; exported files carry their revision in a sidecar `.umbel-export.json`.
- `sources-sync` refuses a store-held collection (`SOURCES_STORE_HELD`), and the `content` and `content_write` grants
  answer `PLUGIN_GRANT_UNAVAILABLE` for one.

A single-machine deployment may use `source = "store"` too, and keeps `files` as its default.

## 6. Moving, backing up and restoring (D143, D144)

### 6.1 The archive and its digest

Two digests, each SHA-256 over a space's items in a fixed order (documents by id, records by namespace, kind and id,
each id compared by UTF-8 bytes; changes and memory changes by revision; graph contributions by origin; memory
versions by record and version), each item serialised as canonical JSON (`umbel-store`'s `canonical_json`):
- **The archive digest** takes memory's sealed fields and `memory-keys.jsonl` as stored. It needs no key, so a backup
  and its restore into the same backend kind with the same key source are checked with it.
- **The content digest** takes memory's sealed fields as their plaintext's content hash, computed inside the store
  that holds the keys, and omits `memory-keys.jsonl`. It is equal across backends whatever their seals, and the
  plaintext never leaves the store. A move, and a restore across kinds, are checked with it.

Two stores with equal content digests answer every read identically.

### 6.2 `store-backup` and `store-restore`

- `store-backup` (CLI, operator) writes a space archive (2.2) for **every** backend kind, through `StoreAdmin::export`
  inside one `StoreAdmin::snapshot`, with no write freeze: on PostgreSQL one `REPEATABLE READ READ ONLY` transaction
  per store (documents, memory); on embedded one SQLite read transaction per database, held for the export. Each
  store's head is recorded in the manifest. Documents and memory are never one transaction (4.4), so each is
  consistent with itself, as they are in use.
  **Amended 2026-12-12 ([D270](../../decisions.md), [#4251](https://github.com/lushly-dev/afd/issues/4251)):**
  `store-backup` reports `live.servers` (`atStart` and `atEnd` server presence: `running`, `none`, `unknown`, or
  `notApplicable` in a shared deployment) in the command result only (leaving the closed `space-archive.v1` manifest
  unchanged), emits `BACKUP_SERVERS_RUNNING` or `BACKUP_PRESENCE_UNKNOWN` warnings when applicable, and accepts
  opt-in `requireQuiet: true` (refusing with retryable `WORKSPACE_LIVE` whenever `atStart` or `atEnd` is not `none`,
  including `notApplicable` in a shared deployment, and removing any backup directory on end refusal).
- `store-restore` (CLI, operator) imports an archive into a space that is empty on its configured backend, checks
  each file's `sha256` and the archive digest, rebuilds the index and graph from the documents, and **rewraps every
  memory key in process**:

  | From \ into | Embedded | PostgreSQL |
  | --- | --- | --- |
  | Embedded (`keyfile`) | The key file with the archive's `storeId` is restored by the deployer beside the store, as today (D82) | `--keys <path>` names that key file; each record key is read from it and wrapped under the target's current epoch |
  | PostgreSQL (`wrapped`) | Each key is unwrapped under its epoch from the keyring and written to the new key file | Each key is unwrapped under its epoch and rewrapped under the target's current epoch |

  A restore never writes memory it cannot open and never invents keys. An archive whose live memory record has no
  key descriptor is refused (`STORE_RESTORE_INVALID`), and so is one whose descriptor has no key material at restore
  time: no `keys=` and no `memory.keys` in place (`MEMORY_KEYS_MISSING`), a key file without the record's entry
  (`MEMORY_KEY_ABSENT`), or an epoch missing or past its window (`KEYRING_EPOCH_MISSING`, naming the epochs). Each
  refusal says how to supply the keys, and nothing is written, documents included. A D83 destroyed marker counts as
  the record's key: that record restores erased. Keys never touch a temporary file. A restore across kinds is then
  checked by the content digest.
  **Amended 2026-12-08 ([D251](../../decisions.md), [#4539](https://github.com/lushly-dev/afd/issues/4539) row 26):**
  such a record used to stay unreadable, reported by `memory-reindex` (D89), and its key could be bound afterwards;
  both stores now refuse it, through one rule in `umbel-store` (D245). See the amendments from #4539 row 26.
  **Amended 2026-12-28 ([#6259](https://github.com/lushly-dev/afd/issues/6259)):** when an embedded archive holds
  memory history but no live memory records, and neither `keys=` nor a local `memory.keys` file is present,
  `store-restore` creates an empty `memory.keys` carrying the archive's `storeId` so the restored space is healthy
  and accepts new memory writes; any archive with a live memory record still refuses with `MEMORY_KEYS_MISSING`.
- `store-restore` also reads the embedded backend's physical backup directories of phases 2 and 3, into an embedded
  space only. This closes phase 2's restore follow-up.
  **Amended 2026-11-26 (D214, [#1772](https://github.com/lushly-dev/afd/issues/1772)):** this half landed before
  phase 6, as `store-restore` on the embedded backend reading `schemas/store-backup.v1.json`, along with
  `workspace-backup` and `workspace-restore` and a copy of each SQLite store before it is migrated. Step 6 adds the
  archive half to the same command: it tells the two formats apart by the manifest (an archive's `source` and
  `digest`).
  **Amended 2026-12-27 ([#6275](https://github.com/lushly-dev/afd/issues/6275)):** `workspace-restore` also refuses
  (`STORE_RESTORE_NOT_EMPTY`) while any folder under `state/spaces/`, declared or not, holds an `events.jsonl`: its
  events name journal entries the restore would renumber. A physical `store-restore` checks the version its stores
  record before it opens them. Stores from before the collapse (D259) stay for `umbel workspace migrate`, with a
  `WORKSPACE_MIGRATION_REQUIRED` warning and no `healthy`; any other version is an error and nothing stays.
  `workspace-backup` copies a space frozen for a move, through an index lock that cannot write, once it has asked
  the move's target whether the source still serves: with no `[backends]`, in a build without PostgreSQL, with the
  target out of reach or once the freeze has passed `max_freeze_minutes` it is still refused.

### 6.3 `store-move`

`store-move <space> --to <backend>` (CLI, operator):
1. **Freeze.** The source's `freeze` writes a freeze mark in the source's own store (the move id, the target, the
   time) and from its commit refuses every write to the space with `SPACE_MOVING` (retryable), **forget and erase
   included**, and keeps reads. A forget refused this way is retried by its caller after the move.
2. **Copy.** It `provision_space`s the target (refusing a target that already holds the space), writes the move
   record `copying` in the target, streams `export` into `import`, and carries memory keys on a separate channel inside
   the process, rewrapped for the target as 6.2's table does; keys never touch an archive or a temporary file.
3. **Verify.** Both content digests are computed and must be equal, and the target's `check` must pass; else the
   target space is retired (below), the record is `aborted`, and the source is thawed.
4. **Record.** The move record (2.3) becomes `verified`, with its `mac`.

**A freeze has a maximum length.** When a freeze has lasted `store.max_freeze_minutes` (default 60) and the record is
not `switched`, the next open of the source or the doctor aborts the move: the target is retired, the record
`aborted`, the source thawed. `store-move` reports the freeze's length when it finishes.

**The switch is the configuration.** The deployer then sets `spaces.<space>.backend` to the target. At the next open
of the target, the host:
1. checks that the target holds a `verified` record whose `mac` verifies and whose source is still frozen for this
   move with an unchanged content digest; otherwise it refuses the space with `SPACE_BACKEND_UNSYNCED`;
2. **re-computes the target's content digest and runs its `check`**, both of which must match and pass;
3. marks the record `switched`, and only then serves the target;
4. **retires the source**, in this order, each step durable before the next:
   1. *Mark.* A retired mark (the move id and the target) is written in the source's own store, in the same place as
      the freeze mark (2.3). From its commit, every read and write on every handle to the source, in every process,
      checks the mark inside its own transaction and answers `SPACE_MOVED`. On embedded, every read and write
      transaction of the documents and memory databases reads the `meta` mark, and every `SearchIndex` read reads it
      in the documents database before touching the index; on PostgreSQL, every transaction reads the `head` row.
   2. *Destroy keys.* The source's memory keys are destroyed exactly as a forget does (D82, D83, with markers). On
      PostgreSQL the source schema's epoch keys are destroyed at once, without the recovery window, after the same
      check that no row still needs them, since the target holds the space.
   3. *Delete data.* Every table or file of the source is deleted, except the mark: on PostgreSQL the schema keeps
      only its `head` row and the `umbel_meta.spaces` row; on embedded, `state/spaces/<space>/moved.json` holds the
      record, and the store's files are removed. The index cache of the source is deleted.
   4. *Complete.* The mark records completion; the move record becomes `retired`.
5. **Every open rolls an unfinished retire forward.** An open of a source carrying a retired mark without completion
   finishes steps 2 to 4 under the source's write lock, then answers `SPACE_MOVED`. An open of a target whose record
   is `switched` but not `retired` resumes the retire of the source.

**Crash order and revert.** A crash may leave the move at any point; each case resolves to one outcome:

| Crash after | The source on its next open | The target on its next open |
| --- | --- | --- |
| Freeze, before `verified` | Frozen; reads served, writes `SPACE_MOVING` until the move finishes, is aborted, or its freeze passes `max_freeze_minutes` | Not served (`copying`): `SPACE_BACKEND_UNSYNCED` |
| `verified`, before the switch | As above | Switches on its first open (above) |
| `switched`, before the retired mark | Frozen for a move whose target is `switched`: the host checks the target's record, writes the retired mark and finishes the retire, then answers `SPACE_MOVED`. **If the target cannot be reached, the source answers every read and write `STORE_UNAVAILABLE`**: it cannot know whether the target already serves newer writes, so it serves nothing | Served; resumes the retire |
| The retired mark, at any later step | Finishes the retire; `SPACE_MOVED` | Served; resumes the retire |

So a configuration reverted to the source after a crash never serves the source once the target may have taken a
write: either the move had not switched, and the frozen source is still the truth, or it had, and the source retires.

**Why the source is not kept.** A kept copy would still hold every memory record that is forgotten after the move,
so a forget would no longer be true (D73). A move back is another move, always possible because the target holds
everything.

- **Revert is refused.** If the configuration names a retired source again, the host finds its mark and refuses the
  space with `SPACE_MOVED`, naming the move and the backend it went to.
- **Abort.** Before the switch, `store-move-abort` retires the target's copy (the same four steps) and thaws the
  source.
- **Events and cursors do not move.** They are host state (5.2): a moved space's event stream, positions and sealed
  cursors are unchanged, and so are its answers, which the exit test compares byte for byte.

### 6.4 Moving host state

`store-move --state --to <backend>` carries a single-machine deployment's journal, events, cursors, shared stores and
usage into a state backend, sealed (5.3), and its host keys into a `postgres` keyring under the root key, with the
workspace lock held throughout. It verifies counts and digests, then deletes the local copies, keys last, and any `moved.json` (each move's record is held by its target). It also
deletes what finished work leaves beside them: a space's `move.json` (only one that records a completed, non-aborted retirement; any other refuses the move),
`move.lock` and `handle.lock` (D240), and `state/keys/`'s `http.token`, `http.token.generation` and `.rekey.lock`, none of which enters the keyring
([#6273](https://github.com/lushly-dev/afd/issues/6273)). After it,
the deployer sets `deployment.instances = "shared"`. It is the only way local state reaches a shared deployment.

## 7. Host services and commands

### 7.1 Built-ins

| Command | Exposure | Effect | Notes |
| --- | --- | --- | --- |
| `store-init` | CLI only, operator | `workspace-write` | 4.10; the admin role |
| `store-certify` | CLI only, operator | `workspace-write` | 4.11; the runtime role, the admin role for the scratch schema only |
| `store-backup` | CLI only, operator | `workspace-write` | 6.2; now an archive for every kind, from a snapshot |
| `store-restore` | CLI only, operator | `store-write` | 6.2 |
| `store-move`, `store-move-abort` | CLI only, operator | `store-write`, `workspace-write` | 6.3, 6.4 |
| `store-rekey` | CLI only, operator | `store-write` | 4.7; `--now`, `--all`, `--host-keys`, `--destroy-before` |
| `store-root-rotate` | CLI only, operator | `workspace-write` | 4.7 |
| `store-keyring-verify` | CLI only, operator | `inspect` | Opens every key of a keyring copy the deployer names, through the key service, and records the copy's age (4.7) |
| `store-show`, `store-check` | CLI only, operator, as since phase 5 step 7 | `inspect` | Now through `StoreAdmin` for every backend; `store-show` adds the backend instance, server, certification, epochs and the erasure horizon in 4.7's terms |
| `sources-import`, `sources-export` | CLI only, operator (`sources` plugin) | `store-write`; `workspace-write` | 5.8 |

None is exposed over MCP, none is a task, and each refuses any caller but the operator (`COMMAND_NOT_EXPOSED`), as
phase 5 step 7 made the existing `store-*` built-ins do. **No plugin grant is new.**

### 7.2 Doctor checks

| Check | Fails when |
| --- | --- |
| `backends.reachable` | A configured instance cannot be connected to under 4.2's rules |
| `backends.server` | A major below 16 or past its end of life |
| `backends.roles` | The runtime role is a superuser, `BYPASSRLS`, `CREATEROLE` or `CREATEDB`, owns an Umbel table or may create in an Umbel schema |
| `backends.pooling` | A session setting or advisory lock does not survive between transactions (4.2) |
| `backends.database` | Warns when the database holds schemas that are not Umbel's (4.3) |
| `backends.schema` | The schema version is not this binary's |
| `backends.certified` | No passing, verified report matches (4.11) |
| `backends.rls` | A table without forced row security or its policy |
| `keyring.opens`, `keyring.separate` | The keyring cannot be opened; the separation cannot be proven, under the runtime role (4.7) |
| `keyring.key_service` | No key service for a `postgres` keyring; a key that was ever extractable; a software token outside `testkit` builds |
| `keyring.root_age` | Warns when the root key is older than 400 days |
| `keyring.backup` | Warns when no keyring copy has been verified |
| `store.epochs` | Warns one epoch late, fails four epochs late, fails when a due destruction was refused (`EpochInUse`) |
| `deployment.local_state`, `deployment.config`, `deployment.clock` | 5.5, 5.6, 5.4 (the clock warns) |
| `spaces.moves` | A space whose configured backend does not match a switched move; a freeze past `max_freeze_minutes` (and aborts it); an unfinished retire (warns) |

### 7.3 `workspace-show`

To the operator: each space's backend instance and kind, the deployment mode, the erasure horizon per PostgreSQL
space in 4.7's terms, and the certification in force. To every other caller nothing about backends changes: backend
names, servers and epochs are operator information, and a hosted caller sees phase 5's answer.

### 7.4 Error and warning codes

| Code | When | Retryable | Details |
| --- | --- | --- | --- |
| `STORE_UNAVAILABLE` | A backend connection is lost or refused; a frozen source whose switched target cannot be reached (6.3) | Yes | `backend` (operator only) |
| `STORE_BACKEND_UNCERTIFIED` | 4.11 | No | `backend`, `command: "store-certify"` (operator only) |
| `STORE_SCHEMA_TOO_NEW`, `STORE_SCHEMA_OUTDATED` | 4.10 | No | `found`, `supported` |
| `STORE_CORRUPT` | A seal that does not open, a mirror that disagrees, a move record or report whose `mac` does not verify (4.6) | No | None to non-operators |
| `KEYRING_UNAVAILABLE` | The keyring or the key service cannot be reached | Yes | None |
| `KEYRING_EPOCH_MISSING` | A row's epoch key is destroyed or absent (a restored copy older than the window) | No | `epoch` (operator only) |
| `KEYRING_EPOCH_IN_USE` | A destruction refused because a row still references the epoch (operator commands only) | No | `epoch`, `rows` |
| `SPACE_MOVING` | A write, forget or erase during a move's freeze | Yes | None |
| `SPACE_MOVED` | A retired source | No | `to` (operator only) |
| `SPACE_BACKEND_UNSYNCED` | The configured target holds no matching verified move | No | `move` (operator only) |
| `STORE_RESTORE_INVALID` | A damaged archive file, a digest mismatch or a non-empty target | No | `file` |
| `STORE_INDEX_NOT_REBUILT` | `store-restore` committed the space, but `knowledge-index` is not registered to rebuild the lexical index and graph (warning) | No | None |
| `STORE_INDEX_REBUILD_FAILED` | `store-restore` committed the space, but `knowledge-index rebuild=true` failed (warning; see `indexRebuildError`) | No | None |
| `SOURCES_STORE_HELD` | `sources-sync` on a store-held collection | No | `command: "sources-import"` |

To a non-operator, every one of these that would name a space it cannot read is phase 5 section 5.4's one answer.

## 8. Security

### 8.1 What earlier phases decided, and how it holds

| Guarantee | How phase 6 keeps it |
| --- | --- |
| **Forget** (D73, D82, D83, D103, D120) | One key per record remains the unit of erasure; a forget deletes the key, rows and terms at once and keeps D83's markers. Every copy PostgreSQL keeps is bounded by the erasure horizon (4.7), now including the keyring's copies through the key service. A move retires the source after a durable mark, keys first (6.3). Archives never hold keys (2.2). The cache holds documents only, never memory. A forget during a move's freeze waits for the move |
| **Erase and the outbox** (D118, D120) | `erase_targets`, erase requests and the outbox on PostgreSQL, the outbox committed with key destruction (4.9); suite `memory_erase` |
| **Access and exactness** (D53, D125) | The filter stays inside every query; row security stands behind it on every table; every exactness property is a suite obligation for every backend (3.2, 4.5) |
| **Phase 4's redaction** (section 9.1) | Embedded: `secure_delete`, unchanged. PostgreSQL: the redacted version's data key is deleted, and the horizon bounds every copy (4.7) |
| **Shared state** (D126) | The same traits and atomicity, on the state backend, sealed, with one clock (5.3, 5.4) |
| **Journal** (D29, D66) | Entry and events in one transaction, sealed; D66 unchanged |
| **Spaces do not mix** (D26) | A schema, epochs, data keys and lookup keys per space; associated data binds the space (4.6) |
| **Host-owned authority, attestation, person** | Untouched: no backend sets them |

### 8.2 Threats

| Threat | Control | Test |
| --- | --- | --- |
| The database's operators, a replica, a backup or a hosting provider reads content or identifiers | Every content value and text-bearing identifier sealed before it leaves the host (4.6); host state too (5.3) | `store-postgres/tests/canary.rs`: canaries in document text, ids, node ids, scope values, tags, journal inputs and results, event envelopes, actor labels, a PKCE verifier and nonce, task and usage payloads never appear in the data directory, the write-ahead log or a `pg_dump`, of the content or the state backend |
| Frequency analysis of memory terms | Partition- and epoch-keyed lookup values; padded arrays; no positions (4.9) | `canary.rs` (no plaintext), `memory_lookup.rs` (equal words in two partitions give unequal lookup values) |
| Record-lane text, terms, key values, match strings, vectors, evidence, decisions, own-marks and charges | Sealed lane/vector/evidence/decision/attestation payloads with canonical mirrors; domain- and epoch-keyed lookup values (`LaneTerm`, `LaneKeyValue`, `LaneMatchDigest`, `DocId`, `Owner`); forced RLS plus explicit `access && $reader` on every reader query (4.5, 4.6, #3655) | `canary.rs` (12 record-lane canaries absent from `PGDATA`, `pg_wal` and `pg_dump`), `rls.rs` (all 30 space tables), `lane.rs` (tamper, rotation and archive round-trip) |
| A chosen-word attack by someone who can write memory and read the database | Lookup keys per access partition: a writer correlates only within partitions it writes to (4.9) | `memory_lookup.rs` |
| A stolen database, keyring or backup, in any combination without the key service | Epoch keys only wrapped under period keys in the key service; root key there too (4.7) | `canary.rs`, `keyring.rs` |
| A forgotten memory or deleted document recovered from an old backup | Epochs, period keys destroyed after the recovery window and the service's delay (4.7) | `erasure_horizon.rs` |
| A "destroyed" key surviving in the keyring's dead rows, log or backups | The keyring holds only wrapped material; the period key is destroyed in the key service (4.7) | `erasure_horizon.rs`: an old keyring copy opens nothing after the period key's destruction |
| A root key that never changes | `store-root-rotate`; the doctor's age warning (4.7) | `keyring.rs` |
| An instance keeping a destroyed epoch key in memory | Generation checks every 30 seconds; zeroized; the key service refuses to unwrap it (4.7) | `keyring.rs` |
| A rotation that breaks search or races a write | Switch under the `head` lock first; per-row epochs; lookups under every live epoch (4.7) | Suite `rotation`; `differential.rs` during a rotation |
| An epoch destroyed while a row still needs it | The reference check; `EpochInUse` (4.7) | Suite `rotation` |
| The database widens access, revives an expired record, changes an owner, moves a row or swaps keys | The mirror in every seal and the associated data (4.6) | `tamper.rs` |
| The database serves another space's or an older row (the revision check: against the runtime role and races, D238) | Associated data; dense, checked revisions (`check`) | `tamper.rs` |
| A query that forgets the reader filter | Forced row security on every table; a missing setting admits nothing (4.5) | `rls.rs` |
| A connection intercepted, or a misissued server certificate | `verify-full` TLS; SCRAM with channel binding required | `connect.rs` (with testkit-pg's CA and a wrong-host certificate) |
| A runtime role with too much power | Doctor's `backends.roles`; admin role never in `serve`; certification under the runtime role | `doctor_backends.rs`, `certify.rs` |
| A forged certification report or move record | `mac` under the `attest` key (2.3, 2.4) | `certify.rs`, `moves.rs` |
| Search-path or SQL injection | Schema-qualified names; `search_path = pg_catalog, pg_temp`; bound parameters; HMAC schema names | `connect.rs`, `migrate.rs` (a `pg_temp` table shadowing a name) |
| A transaction-pooling proxy dropping locks and settings | `backends.pooling` (4.2) | `doctor_backends.rs` |
| A Postgres-compatible service that differs in semantics | Certification on the server itself (4.11) | `certify.rs` |
| A revision missed by a reader because of commit order | Head-row serialisation (4.4) | Suite `instances` |
| A machine serving from stale local state | `deployment.local_state` refuses start (5.5) | `deployment.rs` |
| Two machines with different configurations | `deployment.config` (5.6) | `deployment.rs` |
| Clock skew between machines deciding expiry | The database's clock (5.4) | Suite `state_*` with a skewed instance clock |
| A file sync overwriting a newer document | Store-held collections under `shared` (5.8) | `store_held.rs` |
| A move losing or altering data | Freeze, digest equality, `check`, then switch, then digest and `check` again (6.3) | Suite `archive`; `moves.rs` |
| A retired source still answering a process that held it open | The retired mark read inside every transaction (6.3) | Suite `admin` |
| A revert or crash serving a stale source | Marks in the source; the crash table; `STORE_UNAVAILABLE` when the target is unreachable (6.3) | `moves.rs` (a child killed at each step) |
| A kept source defeating a later forget | Retire at switch, keys first | `moves.rs` with canaries |
| Losing the keyring or the key service | Stated: it loses content, as `memory.keys` does; doctor's `keyring.backup` | `doctor_backends.rs` |
| Denial of service through the pool | Bounded pool, timeouts, phase 5's limits first | `connect.rs`, `limits.rs` |

**Residual leaks, stated.** These remain, and no test claims otherwise:
- **Shape and usage**, as section 4.12 lists: row counts and sizes per space in the catalog, padded sizes, token
  counts, term sharing inside one partition and epoch (for memory) and space-epoch-keyed term/key/match-digest/principal
  equality within a space and epoch (for declared record lanes, plus plain `decl_json`, `n0..n3`, `tf`, `dims`,
  `model`, `verbatim`, `decision` and `postings`), the graph's structure, times, kinds and access patterns.
- **Archives hold knowledge in plaintext** (2.2), and **the index cache holds every indexed document's terms in
  plaintext** on each instance's disk (4.8). 4.6's guarantee covers the database, its log, replicas and backups, not
  these.
- **Timing.** A query's time depends on data it cannot read in four ways: (1) the statement timeout, where hidden rows
  push a query past it, turning a result into `STORE_UNAVAILABLE` (one bit per query; the timeout is set far above the
  measured worst case, and exit point 5 records it); (2) pool waits, which reveal other callers' load; (3) work across
  owners: knowledge's prefix walk passes hidden terms (4.8) and its statistics read
  every chunk's fast fields, while memory's partition-keyed lookups touch only readable partitions' rows, apart from
  GIN pages shared with others; (4) plan choices, where the planner's statistics over all rows could pick a different
  plan for a different hidden population, which `plan_cache_mode = force_generic_plan` reduces but does not remove.
  None changes a result's bytes; each is a timing channel to a caller who can time many queries.
- **The key service's own deletion** is trusted as its vendor documents it; Umbel cannot verify it.
- **Recall links partitions in the query log** (D239): one memory recall sends each query word's lookup value for every
  partition its reader can read, so whoever sees the statements or their parameters learns which of those values are
  the same word. It never links a partition the reader cannot read.

**Who is trusted with the database (D238, the owner's decision of 2026-12-02).** The database's administrators, the
schema's owner and anyone holding their powers (DDL, triggers, rules, `ALTER`, superuser) are outside the integrity
boundary for the database's plain bookkeeping, meaning the columns no seal or `mac` covers: the keyring's state and
generation columns, the plain columns of move and reservation rows (state, the freeze and retired marks, reservations),
the state backend's plain columns and sequence numbers, revision numbers, and the behaviour of statements against them.
Such a person can already delete or corrupt every row, so Umbel does not try to detect a trigger that fakes a result, a
delete that is suppressed, or such a column edited by hand. Fields a seal or a `mac` covers are still checked. What still holds against them: confidentiality (every sealed value
and lookup value, 4.6, 4.12), erasure (4.7: a destroyed period key opens nothing, whatever they kept), the seals' own
tamper evidence (a sealed value changed, moved or swapped fails its associated data, as the threats above test), and
the `mac` on certification reports and move records, which the host checks at open and at switch (D144). What is
defended in full: the runtime role (forced row security, grants, the doctor's `backends.roles`), crashes at any step,
and races between instances. A finding that needs DDL or the schema owner's powers to reproduce is out of scope; one
that the runtime role, a crash or a race can reproduce is not.

Not defended, and stated: a compromised host process holds every credential and key it uses, as it does today; a
database that withholds or rolls back rows can deny service or show an older state, which `store-check` and the
revision checks detect but cannot prevent.

## 9. Exit criterion and tests

The exit criterion is met when `umbel.yml` is green on `main` with every test below, and
`first-party/tests/exit_backends.rs` passes in it against PostgreSQL 16 and 18.

**Setup:** two throwaway clusters from `umbel-testkit-pg` (a content cluster and a keyring cluster, each with TLS from a
test CA, SCRAM, a runtime and an admin role), a SoftHSM token as the key service, and `umbel-testkit-idp` as phase 5's
exit uses it.

It asserts:

1. **Certified.** `run_all` on the embedded backend and on the PostgreSQL backend: no failure, no skip, 34 groups; the
   two reports are stored. `store-certify` on the test cluster records a passing report run as the runtime role, a
   report with a changed byte does not verify, and a space on an uncertified instance answers
   `STORE_BACKEND_UNCERTIFIED`.
2. **The same answers.** `differential.rs`'s corpus gives identical knowledge and memory results on both backends,
   also during a rotation, and the eval gate gives equal reports.
3. **One space moves by configuration, another stays.** A workspace with spaces `alpha` and `beta` on `embedded`,
   with documents, proposals, memory for two principals and events.
   - A write and a forget to `alpha` during `store-move alpha --to main` are `SPACE_MOVING`.
   - After the move and the configuration change, for three readers, every knowledge and memory read, `event-list`,
     `space-list` and sealed positions on `alpha` are byte-identical to before; `beta` still answers from `embedded`.
   - Under `state/spaces/alpha/`, only `moved.json`, `events.jsonl` and `cursors/` remain; no memory canary is in any
     file under `state/`.
   - Setting `alpha` back to `embedded` is `SPACE_MOVED`; moving it back with `store-move` works.
   - A second move killed after `switched` and before the retired mark, with the configuration reverted: the source
     finishes its retire and answers `SPACE_MOVED`.
4. **Backup and restore.** `store-backup` of `alpha` on PostgreSQL restores into an empty embedded workspace, and back,
   with equal content digests; **after each restore, Ada's and Ben's memory recalls are byte-identical to before**; an
   altered archive file is `STORE_RESTORE_INVALID` and writes nothing.
5. **Several machines** (with owner question 2). Two workspace directories standing for two machines, one
   configuration, `instances = "shared"`, every collection store-held, behind phase 5's balancer in mode `oauth`:
   - phase 5's exit points 2 (results filtered, byte-identical before and after hidden writes), 5 (approval through
     the person page on one instance, retry through the other), 6 (tasks, `TASK_LOST` when an instance dies) and 7
     (usage) pass with the state in PostgreSQL;
   - **phase 5's `first-party/tests/hosted_leaks.rs` runs again with every space on PostgreSQL** and passes unchanged;
   - an approval nonce spent on one machine is refused on the other;
   - a third machine with leftover local state, or another configuration digest, or behind a transaction-pooling
     proxy, refuses to start;
   - the journal head row's throughput with 64 concurrent callers over the two instances is recorded and reaches at
     least 300 journaled commands per second (5.3; on Linux CI runners it fails below 200 and warns below 300, see D243).
6. **Erasure.** Ada's memory record and a document are written, and a person login completes, then a `pg_dump` of the
   content and state backends and a keyring copy are taken. The record is forgotten, the document deleted, and the
   login purged. With the test clock past one epoch and the recovery window, and the test key service's deletion
   delay passed: the old dumps with the current keyring open none of them, and **the old dumps with the old keyring
   copy open none of them either**, because the period key is destroyed. Before that point, the old dumps with the
   old keyring copy still open (the stated window). At no point does a canary (document text, ids, memory text, a
   journal input or result, an event envelope, a PKCE verifier or nonce) appear in either cluster's data directory,
   write-ahead log or a dump. A `files` keyring run shows the stated difference: an old keyring copy still opens the
   old dump.
7. **Unchanged locally.** Phase 5's exit tests pass unchanged on an all-embedded `single` workspace.

| Test file | Crate | Covers |
| --- | --- | --- |
| `store/tests/conformance_v3.rs` | store | The suite's own cases against a deliberately faulty in-memory backend: each new group detects its fault; the blocking guard (3.1) |
| `store-embedded/tests/conformance.rs` (extended) | embedded | `run_all` with `assert_certified` |
| `store-postgres/tests/conformance.rs` | postgres | `run_all` with `assert_certified`, against 16 and 18 |
| `store-postgres/tests/differential.rs` | postgres | 3.3 across backends |
| `store-postgres/tests/connect.rs`, `migrate.rs`, `rls.rs` | postgres | 4.2, 4.10, 4.5 |
| `store-postgres/tests/canary.rs`, `tamper.rs`, `keyring.rs`, `erasure_horizon.rs`, `memory_lookup.rs`, `cache.rs` | postgres | 4.6 to 4.9, 5.3 |
| `tests/config_v6.rs`, `tests/schemas.rs` (extended) | host | 2 |
| `tests/doctor_backends.rs` | host | 7.2 |
| `tests/certify.rs` | host | 4.11 |
| `tests/archive.rs`, `tests/moves.rs` | host | 6 |
| `tests/deployment.rs` | host | 5.5 to 5.7 |
| `plugins/sources-filesystem/tests/store_held.rs`, `plugins/knowledge/tests/store_held_apply.rs` | plugins | 5.8 |
| `first-party/tests/exit_backends.rs` | first-party | The exit criterion |

**CI (D147).** `umbel.yml` gains a `backends` job on Linux with PostgreSQL 16 and 18 from the PostgreSQL project's
apt repository and SoftHSM from Ubuntu's, started by `umbel-testkit-pg` from the installed binaries; no container, no
external service and no credential. The macOS daily leg runs it with Homebrew's PostgreSQL 18 and SoftHSM.
`scripts/affected/suites.mjs` gains its local entry, which needs `initdb`, `postgres` and `softhsm2-util` on the path,
and fails, never skips, without them.

## 10. Out of scope, and the seams reserved

| Out of scope | When | Seam |
| --- | --- | --- |
| A git-backed knowledge store, where a proposal becomes a pull request (the proposal's "second backend") | Its own specification, with owner question 1 | `Backend`; store-held collections' `sources-export` |
| Dedicated search engines as backends (the proposal's "beyond" profile) | When a deployment needs past one PostgreSQL index | `SearchIndex`, certification |
| Vector lanes, including `pgvector` | Optional lanes after phase 2, gated by the eval (O4) | None here |
| Native key-service adapters (cloud KMS APIs) beside `pkcs11` | When a deployer needs one whose PKCS#11 library does not meet 4.7's calls | `KeyService` |
| Sealed archives | When a deployer needs archives that keep 4.6's guarantee | Space archive version 2 |
| Sharding one space across databases | The "beyond" profile | One schema per space |
| Read replicas for queries | When load needs it | Reads are snapshot transactions already |
| Online moves without a write freeze | Later, if a freeze's length matters | `freeze`, the move record |
| Windows | Phase 7 | |

## 11. Implementation plan

Each step is one pull request, green on the repository's checks and `umbel.yml`, and updates STATUS.md and this
file. A step that finds a design decision stops and amends this document. Steps changing host code carry the
`Plugin-isolation-exempt:` line.

| Step | Pull request | Contents | Tests | Size |
| --- | --- | --- | --- | --- |
| 1 | Shapes | Section 2's schemas and examples; configuration version 6 parsing and its rules; constants. Nothing acts on the new keys | `schemas.rs`, `config_v6.rs` | M |
| 2 | Traits version 3 and the embedded backend certified | `Backend`, `StoreAdmin`, `KeyAdmin`, the blocking guard; the state traits, the three existing ones moved from `src/shared/` and the new `EventLog`, `CursorStore`, `TaskStore`, `UsageStore` and `KeyStore` over today's files and stores; `MemoryStore`'s erase methods; `umbel-store-lexical` extracted; suite version 3 with its 34 groups and `assert_certified`; the embedded backend passing it with no skip; the host's `store-*` built-ins through `StoreAdmin` | `conformance_v3.rs`, `store-embedded/tests/conformance.rs` | L |
| 3 | Test clusters | `umbel-testkit-pg` with the SoftHSM token; the `backends` job and its `suites.mjs` entry, running only the testkit's own tests | Its own suite | M |
| 4a | PostgreSQL: connections, roles, migration | 4.1 to 4.5 and 4.10: TLS, SCRAM, the roles, the pool, session settings, `backends.pooling`; `store-init`'s schema and policies | `connect.rs`, `migrate.rs`, `rls.rs` | M |
| 4b | PostgreSQL: encryption and the keyring | 4.6 and 4.7: seals, mirrors, lookup values, padding; `KeyService` with `pkcs11` and `test`; the keyring, period and root keys, epochs, **rotation and destruction** with the lease, generation checks; the `rotation` group for the rows 4c adds | `keyring.rs`, `tamper.rs`, the `rotation` group | L |
| 4c | PostgreSQL: documents and graph | `DocumentStore`, `GraphStore`, `StoreAdmin`, with host-side ordering | The suite's document, record, change, envelope, access, graph, `admin` and `archive` groups; `canary.rs` for these tables | L |
| 4d | PostgreSQL: index | `PgDirectory`, chunks, compare-and-set, the cache; the prefix walk's timing measured (4.8) | The `index` and `exactness` groups, `cache.rs` | L |
| 4e | PostgreSQL: memory | 4.9: partitions, terms, host confirmation, ranking, forget, erase and the outbox, **memory rotation** | The `memory_*` groups, `memory_erase`, the `rotation` group for memory, `memory_lookup.rs` | L |
| 4f | PostgreSQL: certified | The `instances`, `crash` and `state_*` groups; `differential.rs`; the backend certified on 16 and 18 | `conformance.rs`, `differential.rs` | M |
| 5 | Host: backends per space | Opening spaces by configuration; `store-init`, `store-certify` with `mac`s; the doctor's backend and keyring checks; `workspace-show` and `store-show` with the horizon | `doctor_backends.rs`, `certify.rs` | M |
| 6 | Archives | `store-backup` from a snapshot for every kind; `store-restore` with key rewrapping across kinds, and phases 2 and 3's physical backups | `archive.rs` | M |
| 7 | Moves | `store-move`, `store-move-abort`, the switch, the retire step and its roll-forward, the freeze limit | `moves.rs` | M |
| 8 | Operations | The rotation scheduler in `serve`, `store-rekey`, `store-root-rotate`, `store-keyring-verify`; `erasure_horizon.rs` | `erasure_horizon.rs` | M |
| 9 | Shared deployments | 5.1 to 5.7: the state backend's sealed stores, the event log in one transaction, the host keys, the start checks, `store-move --state` | `deployment.rs`, the `state_*` groups on PostgreSQL, `canary.rs` for the state backend | L |
| 10 | Store-held collections | 5.8 in `sources` and `knowledge` | `store_held.rs`, `store_held_apply.rs` | M |
| 11 | Exit | `exit_backends.rs`; STATUS.md marks phase 6 done | The exit | L |

**Order:**
- 1 first. 3 needs nothing and may run beside 1.
- **2 needs 1 and phase 5's steps 8 to 11**, so that the task and usage stores and the erase and outbox methods are
  in store traits version 3 from the start. A later suite version for them would certify the embedded backend twice
  and leave version 3 certifying less than the host uses; waiting is the cleaner contract.
- 4a needs 2 and 3. 4b needs 4a. 4c needs 4b. 4d needs 4c. **4e needs 4c and phase 5's steps 10 and 11**, and may run
  beside 4d. 4f needs 4d and 4e.
- 5 needs 4f. 6 and 8 need 5. 7 needs 6.
- 9 needs 5. 10 needs 5.
- 11 needs every step and phase 5's exit.

Steps 9, 10 and the exit's point 5 are built only if the owner answers question 2 with "yes".

**Build cost.** One new dependency family (`tokio-postgres`, `tokio-postgres-rustls`, `deadpool-postgres`) and
`cryptoki`; TLS and the cipher are already in the lock. Share `CARGO_TARGET_DIR`, use `-p <crate>` and `-j4`, and
build only under load 20. The `backends` job needs the PostgreSQL server and SoftHSM packages, not Docker.

## 12. For the owner

### Owner decisions, 2026-11-09

The owner answered all three questions with the recommendation:

1. **Which second backend comes first:** PostgreSQL. A git-backed knowledge store gets its own specification later
   (D131); the proposal's sentence is amended to match.
2. **Several servers behind one address:** yes, in this phase (D145), with its three requirements: every space in
   PostgreSQL, knowledge changed through proposals or an operator import (D146), and a key service that can truly
   destroy keys (D149).
3. **The default recovery window:** 30 days (D138), plus the key service's own deletion delay.

The questions as they were asked follow.


Three questions change what people can do, or what phase 6 delivers. Everything else is settled in the sections above
as the strongest choice and recorded as decisions. Two of those settled decisions shape question 2's answer, and are
stated inside it so you can revisit them there: D146 (in a deployment on several servers the knowledge base lives in
the database) and D149 (such a deployment needs a key service that can truly destroy keys).

1. **Which second backend comes first** (D131; 4, 10).
   - **Recommendation: PostgreSQL now; a git-backed knowledge store later, in its own specification.**
     - Only a shared database lets several servers serve one deployment (question 2), which phase 5 left to this
       phase.
     - PostgreSQL can hold every store: knowledge, memory, history and shared state. A git repository can hold
       knowledge documents only.
     - A git-backed store changes **who approves knowledge and where**: approval would move into the git host's
       reviews, outside Umbel's verified approvals and audit. That deserves its own analysis and your decisions, not a
       corner of this phase.
   - Options:
     - (a) PostgreSQL: organisations can keep any space's knowledge, memory and history in their own database, and run
       several Umbel servers on it.
     - (b) A git-backed knowledge store: knowledge changes become pull requests that people review in their git host,
       but memory stays on one machine and servers cannot share a deployment.
     - (c) Both in this phase: both outcomes, with the git store's approval questions answered inside this
       specification.
   - **Whichever you choose, the proposal's sentence naming a git-backed store as the second backend is amended to
     match your answer**: with (a), it names PostgreSQL and keeps the git store as a later backend; with (b) or (c),
     it stays and gains what this phase delivers.

2. **Several servers behind one address in this phase** (D145; 5).
   - **Recommendation: yes.**
     - A hosted deployment on one machine stops for everyone whenever that machine restarts or fails.
     - Several servers let people keep working through one server's restart or failure, and let a deployment grow by
       adding servers.
   - **What it asks of the people who run and use such a deployment:**
     - **Every space lives in PostgreSQL.** None can stay in the embedded files on one machine.
     - **Nobody edits knowledge files directly.** People change knowledge through proposals, as today; an operator
       loads a folder into the database, or writes the knowledge out to files for git or review, at the command line.
       Editing a file on a server changes nothing by itself. This is settled (D146): with files as the source, a
       server that sees an older copy of the folder can serve stale knowledge or overwrite newer knowledge, and
       nothing in Umbel can prove that every server sees the same folder.
     - **The deployer must run a key service that can truly destroy keys** (a hardware security module, or a cloud key
       service reached through its PKCS#11 library), so that when someone forgets a memory or deletes a document, every
       copy of it, in every database backup and every copy of the keyring, becomes unreadable once the recovery
       window (question 3) and the key service's own deletion delay have passed. Without one, a copy of the keyring
       could bring forgotten things back for as long as that copy is kept. This is settled (D149).
     - A deployment on one machine is unaffected by any of this: it keeps its files, its local keys and today's
       editing.
   - Options:
     - (a) Yes: a hosted deployment can run several Umbel servers behind one address, so one server's restart or
       failure does not interrupt people, with the three requirements above.
     - (b) In a later phase: spaces can live in PostgreSQL, but each deployment still runs on one machine, and a
       restart interrupts everyone until it is back.

3. **How long deleted things stay recoverable from backups** (D138; 4.7). In PostgreSQL, Umbel encrypts everything
   under keys it replaces daily, and keeps each replaced key for a recovery window. Within the window, an operator who
   restores a database backup gets everything back, including whatever was forgotten or deleted since. Once the
   window has passed, Umbel asks the key service to destroy the key; after the key service's own deletion delay
   (which depends on the service: immediate for a hardware module that keeps no backups, a month or more for the
   cloud services checked, and longer for any service that keeps its own backups), that backup can no longer be read by anyone. On a single machine
   without a key service, the key is deleted from its file, but any copy of the machine's key folder kept elsewhere
   still opens old backups for as long as that copy exists. Deployers can choose 1 to 90 days; the question is the
   default.
   - **Recommendation: 30 days.**
     - It lets an operator recover from a disaster or corruption noticed weeks later.
     - A forgotten memory becomes unrecoverable by anyone about a month after it is forgotten, plus the key service's
       deletion delay.
   - Options:
     - (a) 30 days: a database backup up to 30 days old can be restored after a disaster; anything forgotten or
       deleted can be recovered from backups for up to about 31 days, plus the key service's deletion delay.
     - (b) 7 days: anything forgotten or deleted can be recovered from backups for up to about 8 days, plus the key
       service's deletion delay; a problem found more than a week later (corruption, a mistaken bulk change) cannot be
       undone from a backup.
     - (c) 90 days: backups up to three months old can be restored; anything forgotten or deleted can be recovered from
       them for up to about 91 days, plus the key service's deletion delay.

### Decisions made here that do not change the trust model

These are settled as technical or security-strength choices, taking the strongest option, and are decided with the
approval under the owner's 2026-10-31 delegation: D132 (backends are not plugins), D133 (traits version 3), D134
(the suite and certification), D135 (servers, connections and roles), D136 (layout, transactions, row security), D137
(sealing all content and text-bearing identifiers), D138 apart from the default window (epochs, rotation and the
keyring), D139 (the index), D140 (memory), D141 (certification on the deployer's server), D142 (configuration version
6), D143 (archives, backup and restore), D144 (moves, retiring the source), D146 (store-held collections in shared
deployments), D147 (test clusters and CI), D148 (schema versions) and D149 (the key service). D146 and D149 apply only
if question 2 is answered "yes" (D149 also to any `postgres` keyring), and the owner may revisit either when reading
question 2.

## Follow-ups

| Date | Follow-up | Owner |
| --- | --- | --- |
| 2026-11-09 | PostgreSQL 19's general availability is planned for 2026-11-19: add it to the `backends` job and the supported list once released and green | Phase 6 owning agent, step 3 |
| 2026-11-09 | `pg_control_system()` is callable by every role in PostgreSQL 18's own catalog script; whether managed services revoke it was not checked. `keyring.separate` fails closed when it is revoked, so a deployer may need to grant it | Step 5 |
| 2026-11-09 | Which vendors' PKCS#11 libraries (cloud HSMs, Google's library over Cloud KMS) support `CKM_AES_GCM` wrap with associated data, non-extractable keys and `C_DestroyObject`, and what each one's deletion delay is, so the doctor can name them; a native adapter where none does. **SoftHSM verified in step 4b ([#3638](https://github.com/lushly-dev/afd/pull/3638)):** `cryptoki` `0.12.1` passes `CKM_AES_KEY_GEN`, `CKA_NEVER_EXTRACTABLE`, `CKM_AES_GCM` with AAD and `C_DestroyObject` against SoftHSM 2.6.1/2.7.0 (`deletion_delay_days = 0`, flagged `is_software_token = true`); vendor cloud HSM / KMS matrices stay open for deployers | Step 4b (SoftHSM done), then when a deployer asks |
| 2026-11-09 | Memory recall and the sealed event listing read what the caller can read with no cache (phase 5 follow-up); on PostgreSQL each recall also opens every readable match's seal and re-tokenizes it. Measure on the exit's corpus and cache per (memory head, reader, epoch) if needed. **Measured in step 4e (`#3310`, 2026-11-30):** on a 5,000-record / 16-partition exit-scale corpus in release (`measure_exit_scale_memory_recall_latency`), uncached median latency is 72.03 ms (50 matches), 83.18 ms (500 matches), 96.78 ms (50-match phrase), 97.56 ms (500-match prefix) and 176.67 ms (4,450-match broad query; ~24 µs/record to open, verify and re-tokenize). Kept cache-free so memory plaintext is never retained in host RAM past a call; revisit only if exit point 5 or a larger deployment needs a `(memory_head, reader, epoch)` cache | Step 4e (measured; cache deferred) |
| 2026-11-09 | The journal head row bounds a shared deployment's command rate (5.3). If exit point 5's figure falls short of 300 per second, or a deployer needs more, give each space its own journal head and order `event-rebuild` by event sequence; that needs a design amendment | Step 11 |
| 2026-11-09 | Sealed archives, so a PostgreSQL space's backup keeps 4.6's guarantee (section 10) | When a deployer asks |
| 2026-11-09 | Phase 5's prefix-timing follow-up (4.8): measure how a prefix's expansion time grows with hidden terms on the exit's corpus and the eval's, and add per-filter term lists if it is measurable | Step 4d |
| 2026-11-09 | The proposal names a git-backed knowledge store as the second backend; the architecture says only "a second backend". Amend the proposal's sentence once question 1 is answered, whichever the answer | Owner, with question 1 |
| 2026-11-09 | `scripts/affected/suites.mjs` needs PostgreSQL and SoftHSM binaries for the `backends` entry; `SETUP.md` lists the tooling each suite needs | Step 3 |
| 2026-11-29 | The embedded import and both digests hold the whole archive in memory; stream by kind and fold the digests as the items pass, before `store-backup` and `store-restore` write archives. **Done in step 6 (`#3315`, 2026-12-01):** `umbel-store` adds incremental `ArchiveDigestHasher`/`ContentDigestHasher`, `umbel-store-embedded` streams both digests and `import` (buffering only small change/graph/memory-key indices), and the host verifies and imports archives via k-way streaming `CanonicalArchiveStream` with a 32 MiB per-line cap; streaming `umbel-store-postgres` archive capture/import is tracked in `#3702` | Step 6 (done; PG streaming in `#3702`) |
| 2026-11-29 | `src/shared/{nonces,limits,person,usage}.rs` keep their own SQLite code for builds without `store-embedded`, so those formats have two implementations; give the no-default build the embedded state stores behind their own feature and delete the host copies. **Done in step 2's PR 3 ([#3400](https://github.com/lushly-dev/afd/pull/3400)):** `umbel-store-embedded`'s `sqlite` feature, the host copies deleted | Step 2, PR 3 |
| 2026-11-29 | `EventLog` over the host's own journal and projection: its trait describes one atomic append of a journal entry and its events, while the host's segmented journal (D230) appends under `state/lock` with a group commit and projects each space later under its own lock, from pending markers, with a streaming rebuild. Amend the trait to that shape (or to two traits, the journal and the streams), then move `src/journal.rs` and `src/events/`'s files into `umbel-store-embedded` as their one implementation, before the suite's `state_events` group certifies it. **Done in step 2's PR 4 ([#3432](https://github.com/lushly-dev/afd/pull/3432)):** one trait, amended to the host's two steps (amendments from step 2), and `FileEventLog` | Step 2, its own pull request before the suite's |
| 2026-11-29 | The host reads its key and cursor files where the call is made, holding the blocking guard, as it always read them (a Tokio `LocalSet` cannot move a call off the runtime). A key or cursor store that waits on a network must be called off the runtime: load the keys once at start (5.5) and run cursor reads and writes under `store_blocking` before a shared deployment uses `KeyStore` or `CursorStore` | Step 9 |
| 2026-11-29 | The host calls its `EventLog` where it always did this work, holding the blocking guard, as it reads keys and cursors: appends and the projecting sink's catch-up run under `store_blocking`, and `event-list`, `event-ack`, `space-list`, `event-rebuild` and the journal policy's catch-up on blocking threads, but `Host::open`'s catch-up and `Host::repair_events` run on the caller's thread. A log that waits on a network must be called off the runtime there before a shared deployment uses one | Step 9 |
| 2026-11-29 | An embedded import killed after `store.sqlite3` committed and before memory did leaves the documents without the memory, and the next import refuses the space as not empty; nothing marks an import in progress. Before `store-restore` imports, record the import in `meta` (as a retire records its mark) and have the next open or import empty a space whose import did not finish. **Done in step 6 (`#3315`, 2026-12-01):** `store-embedded` writes a durable `meta.import_in_progress` marker (`had_memory`, `memory_initialized`, `created_keys`, `pre_erasure_seq`) before committing `store.sqlite3`, refuses reads/writes/snapshots on already-open handles with `StoreError::Busy` while active, and recovers cleanly on the next space open, memory-only open, or import (including destroying keys in place and restoring `memory.sqlite3` / `erasure_log`) | Step 6 (done) |

## Amendments from step 1

Step 1 ([#3197](https://github.com/lushly-dev/afd/issues/3197), 2026-11-29) adds the shapes and the configuration's
parsing and rules. Nothing acts on the new keys: every space is still served from the embedded store.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 2, 2.1 | Workspace configuration version 6, `workspace-config.v6.json`, `version = 6`; `workspace-show`'s `config: [1, …, 6]` | Version **9**, `workspace-config.v9.json`, `config_version = 9`; `umbel init` writes 9 and `workspace-show` reports `config: [1, …, 9]` | D170: the branch that lands a number second takes the next; versions 6 to 8 landed first (D170, D180, D212). The key has always been `config_version` |
| 2.1 | Versions 1 to 5 read as 6 | Versions 1 to 8 read as 9 with the defaults 2.1 lists. Before 9 the new keys are refused (`needs config_version = 9`); `spaces.<id>.backend` stays reserved there, read and flagged by the doctor's `config.keys`, as it was | An older version reads exactly as before |
| 2.1 | Rules refused with `CONFIG_INVALID` | `WORKSPACE_CONFIG_INVALID`, naming the key, from `umbel.toml`'s reading and from the doctor's `config.parse` | The code every other configuration rule uses |
| 2.1 | `port`, `database`, `user` and the two roles' secrets not ruled on | `port` defaults to 5432 and goes only with `host`; `socket` is an absolute directory; `database`, `user` and `admin_user` are 1 to 63 visible ASCII characters, the first two required; over TCP the runtime role needs a password and `admin_user` needs its own; on a socket neither does (peer authentication, 4.2); an admin password needs `admin_user`; `*_file` and `*_env` of one secret are never both set; `host` holds no `/` | SCRAM needs a secret over TCP (4.2); PostgreSQL's identifier limit |
| 2.1 | `[keyring.key_service]` of kind `pkcs11` | Needs `module`, `token_label` (1 to 32 visible ASCII, PKCS#11's label) and `pin_file` or `pin_env`; kind `test` (only with `testkit`) needs none of them. A `files` keyring holds no key but `kind` | A `pkcs11` service cannot open without them |
| 2.1 | `deployment.state` "a postgres instance" | Names a declared `[backends.<id>]` in either mode; `shared` refuses the default space `main` that a file without `[spaces]` gets (`spaces.main.backend`) | Every space, the implicit one too, is on a postgres instance under `shared` |
| 2.1 | Defaults | `pool_size` 16, `statement_timeout_ms` 15 000, `rotate_hours` 24, `recovery_days` 30, `max_freeze_minutes` 60, as constants in `src/workspace/backends.rs` | The values 2.1's example prints |
| 2.2 | The item lines' fields named in a table | `archive-item.v1.json`: one closed shape per `kind` (`document`, `record`, `change`, `graph`, `memory`, `memory-key`, `memory-change`); field names follow `umbel-store`'s `Record` and `Change`: a namespace is `ns`, a version `rev`, a hash `contentHash`, a change's kind `change` (`put`, `delete`, `record`, `standing`), and a record's own kind `recordKind`; a memory line's `state` is `live`, `tombstone` or `destroyed`; a memory change is `{ rev, change, id, recordVersion, traceId, at }` with `MemoryChangeKind`'s six kinds; a document's `access` and `flags` are `document.v1.json`'s; bytes, sealed fields and wrapped keys are base64url. The manifest's `files` names each of the seven files at most once, and `memoryKeys` is `{ kind: "epochs", epochs }` for a PostgreSQL source or `{ kind: "keyfile", storeId }` for an embedded one | `kind` is the discriminator; step 6, which writes them, may amend a field before anything is written |
| 2.3, 2.4 | Times as `"…"`; `outcome` and `server` not ruled on | Times are UTC to the millisecond; a move id is `mv-` and 1 to 64 of `[A-Za-z0-9_-]`; `outcome` is `passed` or `failed`, and `failed` needs a failure or a skip; `server` is null for a backend with none (embedded); a failure or skip is `{ group, case, message }`; a move's `copiedAt`, `switchedAt` and `retiredAt` are set exactly from the state that passes them (an abort comes before the switch, so an aborted move has no `switchedAt` or `retiredAt` and keeps its `copiedAt` if it was verified first), and its `digest` is 6.1's content digest; a `postgres` report names its server | The schema can then hold 2.4's rule |
| 2 | Constants | `ARCHIVE_VERSION`, `MOVE_VERSION` and `CERTIFICATION_VERSION` (each 1) in `src/versions.rs`, in `SCHEMA_SURFACES` and `architecture.json` (`space-archive-1`, `archive-item-1`, `store-move-1`, `certification-1`, `workspace-config-9`), and in `workspace-show`'s `versions` as `archive`, `move` and `certification` | D213's one index of shapes |

## Amendments from step 2

Step 2 ([#3284](https://github.com/lushly-dev/afd/issues/3284), 2026-11-29) lands in several pull requests:
(1) `umbel-store-lexical` extraction and store traits version 4; (2) the embedded backend on version 4,
its nonce, limit, person and usage stores, and the host's `store-*` built-ins through `StoreAdmin`; (3) the
task, cursor and key stores with the host's wiring to them; (4) the event log over the host's journal,
its trait amended first; and (5) conformance suite version 4 and embedded certification.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 3, 3.1, 3.3 | Store traits version 3, suite version 3 | `STORE_TRAITS_VERSION = 4` and `SUITE_VERSION = 4` (D133 amended); `store-traits-1` in `architecture.json` stays untouched for #1931 (D200, D213) | D170: the records host lane (B1) already took version 3 |
| 3.1 | `StoreError` adds `Unavailable`, `Frozen`, `Retired`, `SchemaMismatch`, `EpochMissing`, `EpochInUse`; `KeyAdmin` answers `Unsupported` | `StoreError::Unsupported(String)` is added explicitly alongside those six variants | Gives `StoreAdmin::keys` on backends without epochs a typed variant |
| 3.1 | Phase 5's erasure outbox (`store/src/outbox.rs`) | `ErasureOutbox`'s `erasures_after` and `erasure_swept` fold into `MemoryStore`; `outbox.rs` retains `ErasureNotice` and `MAX_NOTICE_IDS` | Closes phase 5 step 11's 2026-11-29 hand-off |
| 3.1, 4.8 | Tantivy index inside `umbel-store-embedded` | Extracted into `endpoints/umbel/store-lexical` (`umbel-store-lexical`, `sublayer: "base"` in `architecture.json`), generic over tantivy `Directory` + `MetaLock`; `TantivyIndex` wraps `LexicalIndex` over `MmapDirectory` | D139: embedded and PostgreSQL share one exact indexing, query and scoring implementation |
| 3.1, 5.3 | Eight host-state traits under `umbel_store::state` | `NonceStore`, `LimitStore`, `PersonStore`, `EventLog`, `CursorStore`, `TaskStore`, `UsageStore` and `KeyStore` defined in `umbel_store::state` with `StateError` / `StateResult`; `TaskStore` uses `umbel_store`-owned types so `umbel-store` stays free of `afd` and builds for `wasm32-wasip2` | Preserves `umbel-store`'s `wasm32-wasip2` build and boundary layering |
| 3.3 | 34 conformance groups | 38 conformance groups once PR 4 lands (13 existing knowledge/records groups + 9 existing memory groups + 16 new phase 6 groups) | Records host lane (B1) added four groups (`lane`, `standing`, `matching`, `quota`) after the phase 6 spec was written |
| 2.2 | Seven item kinds; a record's body an object; a change's access implied by its target | A document item may carry `own` (its `doc_own` mark) and `held` (its `doc_held` hash); a record item `standing` (its declaration, first revision and time, flags, affirmation, evidence, vectors and decisions; terms, keys and charges are derived again on import); a record's body is any JSON its write accepted; a change item carries its recorded `access`, and a memory change its `access`, `owner`, `agent` and `bytes`, which import requires; two kinds join `memory.jsonl`: `memory-erasure` (a capture key prefix a forget erased) and `memory-receipt` (an idempotency receipt) | Without them a restore read differently from its source, recaptured what a forget erased, or widened who could read a change |
| 3.1, 6.2 | `StoreAdmin::import` into an empty space | The embedded import holds `move.lock` exclusively, checks the archive across items (one thing named twice, a record both live and erased, a change without its recorded access) and the key file's identity before it writes, and returns both databases to empty if the second fails after the first committed. It builds neither the index nor the graph's applied revision: `store-restore` rebuilds both (6.2) | "Import refuses … writing nothing" (3.3, `archive`) |
| 3.1, 6.3 | Freeze and retire marks | On embedded the decision is `store.sqlite3`'s `meta` (`move_frozen`, `move_retired`), mirrored in `memory.sqlite3`'s `meta` and in `frozen.json` and `moved.json` beside the store; `move.lock` (0600) serialises freeze, thaw, retire, its roll-forward and import against memory writes, index commits and exports, waiting at most `store.lock_timeout_ms` (`Busy`); opening a space narrows its directory to 0700 and gives `store.sqlite3` a `meta.store_id`. Retire's roll-forward finishes only a retirement the store recorded (or one whose databases are already gone), never through a symbolic link; a freeze first finishes an interrupted forget. Index and memory reads check `moved.json`, writers the recorded decision | A stale `moved.json` would otherwise destroy an intact store, and an unfinished forget would leave a frozen space without a digest |
| 3.1 | The blocking guard | Every embedded entry point calls `umbel_store::blocking::check`. A raw `CompiledPlugin` handler (not the SDK's, which runs under `store_blocking`) that calls host services from its async body now gets `Invalid("store called from an async task")`; tests that call a store from `#[tokio::test]` hold the guard | Section 3.1's rule, applied to every caller |
| 1, 3.1 | The state stores in `umbel-store-embedded`, which the host links only with `store-embedded`; the host's `src/shared/` keeps SQLite copies for builds without it | `umbel-store-embedded` has the features `store` (default: a space's stores, `EmbeddedBackend`, `StoreAdmin` and the SQLite state stores) and `sqlite` (the SQLite state stores alone); with neither it holds the key and cursor files. The host links it in every build: `auth` turns on `sqlite`, `store-embedded` turns on `store`. The host's SQLite copies are deleted and the host no longer links `rusqlite` outside its tests; `umbel.yml` lints `auth` without `store-embedded` | One implementation per host-state file (PR 3, [#3400](https://github.com/lushly-dev/afd/pull/3400)), and the follow-up of 2026-11-29 |
| 3.1 | `TaskStore` as step 2's first pull request drafted it | `create`, `get` and `update` read a `TaskClock` (the host's) when each decision needs it (after a row is read, once the lock is held, or once the store is open), never once per call; `create` refuses an id still held before it evicts anything for it; `heartbeat` takes a `TaskRenewal` (`lease_ms`, `below_ms`: renew only in the lease's last stretch, only for its runner); `update` answers whether a working task was found, and a `Progress` whose message the host does not keep (`None`) changes nothing but still purges; `TaskUpdate::Completed` carries `result` and `mutation_result`, and the store keeps the one matching the row's `mutation` in the write that finishes it; `task_lost_result` gains `resultType: "complete"`, which AFD's own result carries and a host test now compares. `SqliteTasks` over `state/shared/tasks.sqlite3` (schema 2, `tasks2`, version 1's view) is the host's `src/shared/tasks.rs`'s store; what a row may hold, its owner digest and its space stay the host's | The draft's single `now_ms` and missing renewal window would have changed when leases end and how often a runner writes; without `resultType` a lost task's result differed from AFD's |
| 3.1 | `CursorStore::read` answers the record | It answers a `StoredCursor`: the record and the key it was found under (the caller's own or a legacy one), so the host names that file when the record is not its version or not its space. `FileCursors` keeps `cursor-file.v0.json`'s files byte for byte (pretty JSON and a newline, a temporary file renamed over the target) and refuses a key that is not 64 lowercase hex characters or a space that is not a space id | The host's messages name the damaged file |
| 3.1, 5.5 | `KeyStore` over `state/keys/` | `FileKeys`: `<name>.key` (at least 32 bytes) and `<name>.token` (64 lowercase hex), created once by a hard link from a synced temporary file (0600), never replaced, never through a name that is not 1 to 32 of `[a-z0-9-]` beginning with a letter; it creates key files, never `state/keys/` itself. The host's `src/workspace/keys.rs` calls it where the call is made, as it always read its key files, holding the blocking guard (the follow-up of 2026-11-29 for a networked store), and its errors are the same `WORKSPACE_KEY_INVALID` and `WORKSPACE_STATE_UNWRITABLE` | Section 5.5's keys on one machine, through the trait a shared deployment implements |
| 3.1, 5.3 | `EventLog` with the task, cursor and key stores in PR 3 | Not in PR 3: the trait's one atomic append of a journal entry and its events does not describe the host's journal and projection (D230), so implementing it over the host's files meant either another format or a rewrite of the journal; the follow-up of 2026-11-29 gives it its own pull request, which amends the trait first | Each host-state file keeps one implementation, and the journal changed by #3369 is not rewritten under another step's review |
| 3.1, 5.3 | `EventLog` as step 2's first pull request drafted it: `append(entry, events)` writes a journal entry and its events in one unit; `read_journal`, `journal_head`, `read_events` under a reader filter, `last_readable_at`, `count_readable`, `space_tail`; `replace_space_events` for `event-rebuild` | `append` takes a `JournalAppend` (the entry's line for the `seq` the log gives it, and the space its event joins: the projection's answer for that line when the space is declared, from every sink, `WorkspaceJournalSink` included) and returns the `seq`; concurrent appends may commit together, each returning once its own entry is durable, and a line that cannot be built leaves no pending mark. The log never reads an entry or builds an event: every log is opened with the host's `Projection`, which reads each stored journal and event line (`JournalEntryView`, `EventView`, `LineError`) and gives an entry's event line for its number. Projecting is the log's: `catch_up`, `catch_up_if_pending`, `catch_up_pending`, `repair` and `rebuild` (each stream rewritten whole under its spaces' locks, keeping what precedes a pruned journal). On one machine an append writes the space's pending mark before the entry, under `state/lock`, and the space catches up later under its own lock (D230); in a shared deployment `append` writes the entry and its event in one transaction and nothing is pending (5.3). Reads are `tail`, `read_events` (unfiltered), `scan_readable`, `last_readable_at` and `count_readable` under a `ReaderFilter`, by `event_readable`'s rule, which `event-list`'s unfiltered page also applies: an event without an access set (version 0) is read by every reader, the derivation filter reads only those. Retention by age dates a closed segment by its last line's time alone (`Projection::timestamp_ms`) | The draft described neither the group commit nor the later, per-space projection (D230), and a backend building events would have had to read AFD's journal entries, which `umbel-store` cannot link |
| 1, 3.1 | The host's journal (`src/journal.rs`) and projection (`src/events/`) | `FileEventLog` in `umbel-store-embedded` (every build, like the key and cursor files) is their one implementation, moved with their files, formats, locks and messages unchanged: the segments and retention, the group commit, the pending marks, each stream with `events.idx` and `projection.lock`. The host keeps what entries and events say (`src/events/projection.rs`) and calls the log inline holding the blocking guard (follow-ups). The doctor's `events.consistent`, `store-check`'s journal pass, the testkit's replay and `workspace-backup`'s locks and segment list use `FileEventLog`'s own methods (`stream_journal`, `check_streams`, `lock_space`, `closed_segments`), as the `store-*` built-ins use `EmbeddedSpaceAdmin`'s; `workspace-backup` still copies the files themselves | One implementation per host-state file (#3284) |
| 3.3 | `state_events`: dense event sequences per space, with the journal and events appended together or not at all | Under the amended trait: journal `seq`s dense and in commit order across handles; an entry and its space's mark (or event) committed together or neither; `catch_up` writing each entry's event once, numbered densely in journal order, under appends from several handles; `rebuild` giving what catch-up gives; a catch-up killed part-way finished by the next; and 3.2's rule for the reads under three readers (step 2's last pull request) | The group is written against the trait as it now stands |
| 3.3, 3.4 | Suite version 3 with 34 groups, run by `run_all`; a backend certified by `assert_certified` | Suite version 4 holds **38** groups (`conformance::GROUP_NAMES`): phase 2's 13 with the records lane's, `exactness`, `admin`, `archive`, `instances`, `crash`, `rotation`, phase 3's nine memory groups, `memory_erase`, `memory_exactness` and the eight `state_*`. `run_suite(&Suite { factory, spawn_writer, state })` runs them all; `run_all` is that with no state stores, which skips the `state_*` groups. A space's `Stores` carry its `admin` and the backend's `Hooks`; the state groups take a `StateFactory`, which opens the eight state stores under a directory with the suite's own `Projection`. The embedded backend is certified in `store-embedded/tests/it/conformance.rs`: 38 groups, 244 cases, no failure and no skip, on macOS on 2026-11-29; `umbel.yml`'s `knowledge` job runs it on Linux (step 2's last pull request, [#3513](https://github.com/lushly-dev/afd/pull/3513)) | The four records-lane groups (B1) and the 16 of section 3.3 |
| 2.4, 3.3 | `Report::assert_certified` writes section 2.4's report | `Report::assert_certified(&BackendDescriptor, at_ms)` panics unless every case of the suite's own registry (`conformance::suite_cases`) ran exactly once with no failure and no skip, and answers the report's `Certification`; `Report::certification` answers it for any run (`failed` names each failure, each skip, each case that did not run once or is not the suite's, and each group that did not run, ran twice or is not the suite's, as `case: "*"`). `Certification::sign(attest_key)` adds the `mac`, an HMAC-SHA256 over the canonical JSON of every other field, so `certification.v1.json` comes whole from the suite; `hmac` (already in the lock) is behind `umbel-store`'s `conformance` feature. `cases` is the registry's count, so a run that left cases out cannot shrink it. A host test validates a passing and two failing reports against the schema; the embedded certification writes its report when `UMBEL_CERTIFICATION_OUT` names a file. Nothing records it yet: `store-certify` (step 5) does, under the keyring's `attest` key | The report is the suite's output, and its count is never typed |
| 3.3 | `exactness` and `memory_exactness` moved from `store-embedded/tests/partitioned_stats.rs` | Moved, as differential probes on any backend: a search's bytes (scores, snippets, positions) under unreadable writes, changes and deletes; a prefix's 256 readable terms, with witnesses at the 256th and the 257th; deleted chunks out of the statistics and, through `StoreAdmin::show`, out of the live count (`IndexShow::chunks` now says live chunks); ties by document id whatever the segments (2 100 tied chunks); snippet weights for two readers (matches marked `**`); a reader's lists, records, changes, readable heads (at its changes and at the head) and `StoreAdmin::show` counts; and ids in byte order (documents, paged; records; tied hits). For memory: recall under unreadable writes, an invalidation and a forget; ties by tier, recency and id; a reader's list and counts. `partitioned_stats.rs` keeps what depends on the embedded backend's own bounds: ties past its index's collection window (4 200 chunks) and recall's ceiling through its `testkit` seam | The rest holds for every backend |
| 3.1, 3.3 | `store/tests/conformance_v3.rs` calls a store from an `async` task and expects `Invalid` | The suite's `instances::a_call_from_an_async_task_is_refused` does, on every store the stores carry (documents, graph, index, memory, admin), and checks that every one of the same calls under `in_blocking` inside `spawn_blocking` proceeds; `store/tests/it/conformance_v4.rs` shows a store that never checks the guard failing it. The file is in the crate's one test binary (#1774) | Section 3.1's rule is then every backend's, certified |
| 3.3 | Fault detection in `conformance_v3.rs` | `store/tests/it/conformance_v4.rs` holds what needs no real backend: the blocking guard, and `rotation`'s epoch branch against an in-memory key admin with epochs over the fake document store (passing correct; failing a destruction of an epoch in use, writes sealed under the old epoch, progress lost on reopen, and a destruction not recorded). `umbel-store` cannot use the embedded backend in its tests, so `store-embedded/tests/it/suite_v4_detects/` breaks the embedded backend one way at a time with a decorator and shows the case that catches it, by the message of the property it breaks (a failure for another reason does not count), for each other new group: a search filtered after ranking (`exactness`), recall ranked over every reader (`memory_exactness`), an outbox that ignores progress (`memory_erase`), a blind `check` (`admin`), an export without records (`archive`), a per-handle cache (`instances`), a graph apply in two commits in the writer children (`crash`), an open that answers `Retired` without finishing the retire (`admin`), `keys` answering `Invalid` (`rotation`), and one fault per state store, with an append that drops its pending mark (`state_events`) | Every new group catches a broken backend |
| 3.3 | `admin`: `check` finds each seeded fault; a retire killed after the mark is finished by the next open | A backend seeds the faults through `Hooks::damage` (`SeededFault`: a damaged row, a mirror that disagrees, a revision gap, an applied revision past the head); the embedded hook edits `store.sqlite3`. A writer child stops at the suite's named crash points (`ENV_CRASH_AT`, `UMBEL_TEST_CRASH_AT`): `retire-mark` (the mark durable, no key destroyed), `erasure-before-keys` (a forget or an erase resolved, no key destroyed) and `forget-keys` (its keys destroyed, its rows not removed; a backend that does both in one transaction stops just after it commits), which a backend's test build honours; the embedded backend's `testkit` points gain them beside its own `forget-1`, `erase-1` and `forget-2`. A stopped child says `UMBEL-STARTED` just before the operation, its backend writes `UMBEL-CRASH-AT <point>` (`CRASH_LINE`) to standard error at the point itself, and the child must then die as an abort does (a signal on Unix), so a child that failed before its operation or stopped anywhere else is not taken for one that stopped there; the embedded `testkit` points write that line. After the stopped retire, a handle opened before it is asked `retire_resume` after each open, which answers `false` only when that open finished it. In `memory_erase`, a forget and an erase each stop at both erasure points: after the keys, the outbox's first read (no writer between) holds the erasure once and its records do not read, then and after the next writer; before them, a record is in the outbox exactly when it no longer reads, at the first read and after the next writer. The suite's factory reopens a space as the backend opens one, so the embedded factory uses the new `EmbeddedBackend::open_space_in(dir, space)`, which rolls an unfinished retire forward first | The suite cannot reach a backend's files, and names the points it needs |
| 3.3 | `archive`: import refuses a non-empty space, a damaged file (its `sha256`) and a digest mismatch | `StoreAdmin::import` reads items, not files: the group checks a non-empty space, a stream that fails part-way (three cuts), an item named twice and a malformed item, each writing nothing (a whole import succeeds after). Each file's `sha256` and the manifest's digests are `store-restore`'s checks over the files (6.2, step 6). The round trip gives the copy its keys through `Hooks::carry_keys` (6.2's key step: an embedded archive carries none), then compares both digests and three readers' reads, the index aside, which `store-restore` rebuilds. The snapshot case writes on another handle after a snapshot is taken (the snapshot exports only what it saw, a later export the writes), then exports while the writer runs, each export starting once a write past the last export's head has committed, so each is one snapshot and later ones hold more; the writer is stopped and joined whatever the exports answer | What a trait call can see |
| 3.1 | The suite's `memory_restore` hook becomes `StoreAdmin::import` | Through `run_all` and `run_suite`, the erasure group's copy case exports before the forget, imports into a fresh store and carries the keys from after it, when the stores carry an admin and `carry_keys`; `MemoryRestore` stays for `run_memory`, the memory store alone. With a key file the forgotten record must not read from the copy; an archive of epoch-wrapped keys carries the record's key, which unwraps while its epoch is kept (6.2), so the case checks the kept record only and leaves the forgotten one to the erasure horizon (step 8) | The suite no longer calls `MemoryStore::backup` for a version 4 backend |
| 3.3 | `crash`: a writer child killed inside a document write, a graph apply, an index commit, a memory write, a forget and an erase | Each child repeats its write, saying each, and is killed (`Child::kill`, `SIGKILL` on Unix) after 2, 4 and 6 told writes, 0, 5 and 40 ms after the last, every line it said before it died counted as told: on reopen the change log is dense with each document at its change; before any other writer, each document's graph batch and index chunk are there exactly when the graph's or the index's revision covers it, the interrupted write included; every told write is there; every memory record the change log names (read through one token all crash records carry, page by page to the head) reads whole, or, when the log also says it was erased or purged, not at all, and every crash record that reads, through `list` and read directly up to two past the last the log names or the child was told of, is one the log has live, on reopen before any writer (a record that reads must have its creation in the log and read whole) and after the next one; `unsettled` is 0 after the next writer; and `check` fails nothing. A child left by a failing case is killed when dropped, and its standard error is drained on a thread. The import's rollback after a late memory failure, which no input reaches past its checks (#3376), is `store-embedded/tests/it/import_rollback.rs`: a child imports with the new `testkit` point `import-memory` failing after `store.sqlite3` committed, and both databases are empty after | A kill at another point of each write each time |
| 3.3 | `rotation`, for a backend with epochs | A backend whose `keys` answers supplies `Hooks::begin_epoch` (a new epoch now, as the schedule would); without it the group fails, never skips. Rows are counted by each batch's exact `rotated_rows`, never `remaining_rows` (an estimate): a rotation stopped with one old row left, then written to, re-seals at most that row, and each write's document and memory record key is sealed under the new epoch, which the new `Hooks::sealed_under` (`SealedRow`, required with `begin_epoch` of a backend with epochs) reports, since counts cannot show where a write went when another row is re-sealed in place; and a writer child killed after one batch, its key handle still open, leaves the next rotation that many fewer to re-seal. The child branch first runs on a backend with epochs (step 4b); the in-memory fake has no writer children and drops its handles instead. A backend without epochs answers `Unsupported`, and each case also checks that `show` and the memory key status claim no epochs | The suite cannot start a rotation through `KeyAdmin` alone |
| 3.3 | `state_events` and the other `state_*` groups | The state children (`is_state_child`, `run_state_child`) race among processes where section 3.3 says so: one `consume` of four wins, four processes' hits admit exactly the limit, four racing processes receive one key, and a child appends beside two handles. `state_events` checks what the amended trait says (the row above): after a writer killed among its appends, catching up what is pending (never a whole `repair`) agrees with the journal, which holds every append the writer was answered; the catch-up child's projection (the suite's own) stops while it builds the event of an entry half-way through what is pending of 400 (`UMBEL_SUITE_PAUSE_AT`), says which, and is killed there: what was written is a dense prefix that keeps every event that stood before, unchanged (a log that projects on its own may have gone further since), and catching up what is pending finishes it. A log that writes each event with its entry has nothing pending, and passes; one that projects on its own and finishes a batch before the child reaches it has its stream checked and is tried on another batch, three at most. The state cases that cross handles or processes give the stores the wall clock's time, because a store may purge what has expired when it opens (`SqliteLimits` does) | The groups are written against the traits as they stand |
| 3.3 | Non-ASCII and mixed-case ids added to the fixtures | Four of the access fixture's 40 ids are renamed (`people/Doc-05` beside `people/doc-05`, and a precomposed, a CJK and a combining id in `finance/`), so every phase 2 group that reads it orders by bytes; the version 4 groups' corpus has the same kinds of ids | The count and revisions stay as phase 2's cases expect |

## Amendments from step 3

Step 3 ([#3305](https://github.com/lushly-dev/afd/issues/3305), 2026-11-29) adds `endpoints/umbel/testkit-pg/` (`umbel-testkit-pg`), the `backends` job in `.github/workflows/umbel.yml`, its generated local suite entry via `scripts/sync-ci.mjs` and `scripts/affected.mjs`, and `SETUP.md`'s PostgreSQL and SoftHSM entries.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.1, 9, Follow-ups (2026-11-09) | PostgreSQL 16, 17 and 18 (19 once released and green); `backends` Linux matrix runs 16 and 18 | **PostgreSQL 19.0** reached GA on 2026-11-19 (EOL 2031-11-19) and is packaged in PGDG `apt.postgresql.org` (`postgresql-19`) and Homebrew (`postgresql@19`). Supported majors are now **16, 17, 18 and 19**, and the `backends` Linux matrix tests **16, 18 and 19** on every pull request and merge group; the macOS daily leg tests Homebrew PostgreSQL 18 and SoftHSM | Closes the 2026-11-09 PostgreSQL 19 follow-up once the PR's `backends` matrix passes |
| 1, 9 | `umbel-testkit-pg` starts clusters from `initdb`/`postgres` and SoftHSM from `softhsm2-util`, with `rcgen` dev dep | `rcgen`, `getrandom`, `tempfile` and `time` are normal dependencies of `umbel-testkit-pg` (all already in `endpoints/umbel/Cargo.lock`, zero new third-party crates). Supports `UMBEL_PG_BIN_DIR`, `UMBEL_SOFTHSM2_UTIL` and `UMBEL_SOFTHSM2_MODULE` overrides (for keg-only Homebrew and multi-major `/usr/lib/postgresql/<major>/bin` installs), failing closed if missing. Ships a wrong-host cert fixture (`wrong-host.invalid`, `ServerCertMode::WrongHost`), an unrelated CA fixture, and `TcpAuthMethod` overrides (`ScramSha256`, `Trust`, `Password`, `Md5`) for step 4a's `connect.rs`; stops `postgres` via `pg_ctl -m fast` + kill/reap on drop | Needed by CI's multi-major Linux paths and macOS keg-only Homebrew, and prepares every negative fixture `connect.rs` names without `unsafe` |
| 1 | Quarantined with no route | Registered in `scripts/release/inventory.json` (`state: "quarantined"`, `routes: []`, `private: true`) and `architecture.json` (`sublayer: "fixture"`), enforced by `scripts/repository-contract.test.mjs` and `endpoints/umbel/tests/it/no_auth_server.rs` beside `umbel-testkit-idp` | Matches `umbel-testkit-idp`'s quarantine gates |
| 9, Follow-ups (2026-11-09) | `scripts/affected/suites.mjs` gains a local entry needing `initdb`, `postgres` and `softhsm2-util`, failing without them | Local suite steps are generated from `umbel.yml`'s `backends` job into `scripts/affected/suites.generated.mjs` via `scripts/sync-ci.mjs` (`pnpm ci:sync`), gated to `linux` and `darwin` (Windows stays phase 7, section 10), and `scripts/affected.mjs` (`TOOLS` + `missingTools`) fails closed before running anything when `initdb`, `postgres`, `psql` or `softhsm2-util` is absent on `PATH` / overrides; `SETUP.md` documents the binaries. Closes the 2026-11-09 `suites.mjs` / `SETUP.md` follow-up | `suites.mjs` now loads `suites.generated.mjs` (#1800), and gating off `win32` keeps Windows developer sessions working until phase 7 |

## Amendments from step 4a

Step 4a ([#3306](https://github.com/lushly-dev/afd/issues/3306), 2026-11-30) adds `endpoints/umbel/store-postgres/` (`umbel-store-postgres`, `publish = false`, `sublayer: "base"`, quarantined in `scripts/release/inventory.json`) implementing sections 4.1 to 4.5 and 4.10, and wires it into `.github/workflows/umbel.yml`'s `backends` job and `scripts/sync-ci.mjs`.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 1 | `tokio-postgres-rustls` 0.14.0 (feature `aws_lc_rs`) and `cryptoki` 0.12.1 | `tokio-postgres-rustls` 0.14.0's feature is spelled `aws-lc-rs` (hyphenated). `tokio-postgres` 0.7.18, `tokio-postgres-rustls` 0.14.0 and `deadpool-postgres` 0.14.2 are added in step 4a; `cryptoki` stays for step 4b (encryption and keyring) | Matches `tokio-postgres-rustls` 0.14.0's manifest and avoids pulling unused PKCS#11 dependencies before step 4b |
| 4.2 | Unix-socket connections use SCRAM or peer auth; `tokio-postgres` handles auth | Over TCP, `ChannelBinding::Require` rejects `trust`, `password` and `md5` before sending any password. Over Unix sockets (`ChannelBinding::Disable`), `SocketAuthGuard` inspects PostgreSQL v3 `Authentication*` frames before `tokio-postgres` reads them: password configs enforce `ScramOnly` (refusing `trust`, `password` and `md5` with zero secret bytes sent), passwordless configs enforce `PeerOnly` (refusing password challenges; PostgreSQL sends the same `AuthenticationOk` frame for `peer` and `trust`, so server `pg_hba.conf` still owns keeping `trust` off local sockets), and world-writable non-sticky socket directories are rejected | `tokio-postgres` 0.7.18 skips its auth-method guard when `ChannelBinding::Disable` is set |
| 4.2, 4.5 | `SET LOCAL search_path = pg_catalog, pg_temp`, `umbel.mode` and `umbel.reader`; one `FOR ALL` RLS policy per table | Applied inside every transaction via `pg_catalog.set_config(..., true)` with bound parameters only, and session defaults set atomically at startup via `options`; SQL grammar keywords (`NULLIF`, `CURRENT_USER`, `COALESCE`) stay unqualified while functions/operators are `pg_catalog`-qualified. Every table (all 20 space tables and all 6 `umbel_meta` tables) uses four per-command forced RLS policies (`umbel_rls_select`, `umbel_rls_insert`, `umbel_rls_update`, `umbel_rls_delete`) so `DELETE` and `UPDATE` are blocked in `read` mode even on a read-write transaction; `migrate_space` fails closed if unmanaged policies exist, and `check_rls` validates policy count, commands, roles and predicates | PostgreSQL evaluates only `USING` (never `WITH CHECK`) for `DELETE`, so a single `FOR ALL` policy with `read` in `USING` would allow `DELETE` in `read` mode; `pg_catalog.set_config` keeps parameters bound and avoids `''::bytea[]` cast errors |
| 3.1, 4.2 | Blocking runtime wrapper over `tokio-postgres` | `PgRuntime` enforces `umbel_store::blocking::check()` before setup and on every `block_on`, spawns onto `umbel-pg` + `std::sync::mpsc` inside `spawn_blocking` threads holding `in_blocking`, and calls `shutdown_background()` on `Drop` when dropped from an async worker; `PgConnectConfig` bounds full handshake duration (`max(lock_timeout_ms, 2000)` ms, #4683) | Prevents Tokio nested-`block_on` and async-drop panics and prevents stalled peers from hanging connection setup |
| 4.3, 4.10 | `umbel_meta` tables and `schema_version = 1`; role separation | `umbel_meta` holds six tables (`schema_version`, `spaces`, `certifications`, `moves`, `epochs`, `index_files`) and each space schema (`us_` + 26 lowercase RFC 4648 base32 chars of `HMAC-SHA256(naming_key, space_id)`) holds all 20 tables with `bytea`, `text COLLATE "C"`, `bigint` ms times, GIN indexes on `bytea[]`, and zero `jsonb`. `PgPool` and `PgAdminConnection` separate runtime and admin intent in Rust types while `backends.roles` enforces server-side privileges (checking attributes across `CURRENT_USER` + assumable `SET` roles and schema `CREATE` across `CURRENT_USER` + `USAGE | SET` roles, without `MEMBER` false positives); runtime receives `SELECT` only on `umbel_meta.schema_version` | Keeps `serve` free of admin connection paths, keeps `schema_version` immutable to runtime, and accurately checks PostgreSQL 16+ `INHERIT`/`SET` grants |
| 9, 11 | `store-postgres/tests/connect.rs`, `migrate.rs`, `rls.rs` | Single integration test binary `endpoints/umbel/store-postgres/tests/it/main.rs` with `connect`, `migrate` and `rls` modules (`#1774`, `gates.md`); `architecture.json` allows `umbel` `"base"` crates `"fixture"` in `buildAllowed` (dev-dependencies only) while `"allowed"` stays `["base"]` and `no_auth_server.rs` keeps enforcing zero non-dev paths to `umbel-testkit-pg` | Keeps target directories bounded and preserves fixture quarantine |

## Amendments from step 4b

Step 4b ([#3307](https://github.com/lushly-dev/afd/issues/3307), 2026-11-30, [#3638](https://github.com/lushly-dev/afd/pull/3638)) adds PostgreSQL sealing and row mirrors (`seal.rs`, `mirrors.rs`), the `KeyService` (`pkcs11` via `cryptoki` and `test` behind `testkit`), the `postgres` and `files` keyrings (`keyring/`), and crash-safe four-step epoch rotation (`rotation.rs`, `rotation_rows.rs`) to `umbel-store-postgres`, and runs `#3513`'s conformance `rotation` group against real PostgreSQL + SoftHSM.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 1, 4.7 | `cryptoki` 0.12.1 deferred from step 4a; `test` key service behind `testkit` | Adds `cryptoki` `0.12.1` (`cryptoki-sys` `0.5.0`, `libloading` `0.8.9`), `hkdf` `0.13.0` and `secrecy` `0.10.3` to `umbel-store-postgres` (all five new lockfile crates well past the 3-day age limit, permissive licenses, MSRV <= 1.97). `umbel-store-postgres` defines a `testkit` feature gating `TestKeyService` (and a test helper creating an extractable PKCS#11 key); default builds exclude `testkit` | Matches section 1 and 4.7's separation between production PKCS#11 and in-process test fixtures |
| 4.5 | `memory_markers`, `memory_erase_requests` and `memory_erasure_outbox` (`SPACE_PRIVILEGED_TABLES`) admit only `derivation`, `admin` and `erase` | Those three tables also admit `umbel.mode = 'rotation'` (both `SELECT` and writes), while `read` mode stays closed (0 rows) | All three tables carry `epoch` and `wrapped_key`; `KeyAdmin`'s `rotation` mode must re-wrap and reference-count them so `destroy_epoch` cannot destroy an epoch still referenced by an erasure outbox or marker row |
| 4.6 | Row sealing with XChaCha20-Poly1305, padding buckets, HMAC lookups and canonical JSON mirrors | `seal.rs` + `mirrors.rs` use a two-layer AAD layout: `wrapped_key` binds `(space_id, table, row_pk_hex, epoch)`, `sealed_mirror` binds `(space_id, table, aad_version)` and carries plaintext `row_id` plus every plain/lookup column for all 15 mirrored tables, and value columns bind `(space_id, table, plaintext_row_id, rev, column)` (without `epoch`) so rotation re-wraps `wrapped_key` and lookup columns without re-encrypting large blobs. Padding buckets are 256 bytes (`Content`) and 64 bytes (`Identifier`) with a 4-byte BE length prefix and zero-byte verification; memory parts support D82 v1 and mirror-bound v2 AAD; HKDF-SHA256 derives wrapping, space-lookup and partition-lookup subkeys | Prevents scan circularity when opening rows by `id_lookup`, preserves zero-re-encryption of large sealed bodies during rotation, and lets `rotate_step` verify every row mirror before re-wrapping |
| 4.7 | PKCS#11 `KeyService`, `postgres` and `files` keyrings, 30-second generation reload, root-key rotation and period-key destruction | `Pkcs11KeyService` verifies `CKM_AES_KEY_GEN` and `CKM_AES_GCM` on open, enforces `CKA_NEVER_EXTRACTABLE = true`, `CKA_EXTRACTABLE = false`, `CKA_SENSITIVE = true` and `CKA_ALWAYS_SENSITIVE = true` on every `state`/`wrap`/`unwrap`, serializes the provider's effective IV returned through `pIv`, matches objects uniquely by `(SECRET_KEY, AES, label, id)` including on `destroy`, preserves raw `CryptokiError` across lookup/attribute/crypto calls so closed sessions reconnect and retry cleanly while distinguishing `CryptoFailed` from `Unavailable`, and pins loaded PKCS#11 shared libraries process-wide (preventing `_pthread_tsd_cleanup` `SIGSEGV` when OpenSSL/Botan-backed modules like SoftHSM2 are `dlclose`d before worker threads exit) while closing sessions via `C_CloseSession` on drop. `umbel_keyring` schema v1 (`schema_version`, `state`, `period_keys`, `epoch_keys`, `long_lived_keys`, `pending_key_destructions`) uses forced per-command RLS, wraps epoch keys under per-period keys (`umbel-p-*`) and long-lived keys (`naming`, `attest`, `state_lookup`, `host:*`) under the root key (`umbel-root-*`), enforces disjoint key-handle prefixes plus active-root refusal at the destruction boundary, enforces admin-only `rotate_root_key` at the database level via column-level runtime `GRANT`s, durably records retiring root handles in `pending_key_destructions` before commit and resumes both period and root destructions via `resume_pending_destructions`, advances past `destroying`/`destroyed` periods via `active_or_next_period_id`, preserves newly created key handles on ambiguous `commit()` errors, serializes `load_long_lived`/`get_or_create_long_lived` against `rotate_root_key` via shared/exclusive advisory locks, checks `pg_control_system()` separation under the runtime role (failing closed with a `GRANT EXECUTE` hint when revoked), and pairs `Keyring` with a boxed, generation-guarded `KeyringCache` plus an exact-deadline `Drop`-stopped idle-expiry reaper (disabling caching if the reaper cannot start) enforcing the 30-second memory-erasure bound. `FilesKeyring` serializes across handles and processes via `keyring.lock`, anchors Unix directory traversal and file operations to `rustix::fs` directory descriptors (`openat`/`mkdirat`/`linkat`/`renameat`/`unlinkat` with `OFlags::NOFOLLOW | OFlags::DIRECTORY` and `fstat` regular-file `0600` checks), encodes long-lived filenames bijectively as lowercase hex, publishes immutable `.key` files create-once with directory `fsync`, and persists epoch removal in `state.json` before zeroing and unlinking the key file | Hardens key durability, admin authorization, crash recovery, exact-deadline cache zeroization and TOCTOU-free cross-process file-keyring safety |
| 4.7 | Four-step crash-safe rotation and `destroy_epoch` | `PgKeyAdmin` implements `umbel_store::admin::KeyAdmin`, coordinates via `RotationLease` on a dedicated non-pooled connection (`pg_try_advisory_lock`, `StoreError::Busy` on contention), separates initial empty-space provisioning (`initialize_epoch`) from reopen (`verify_current_epoch`, bypassing the cache directly to `backend.load_epoch_key` and failing closed with `EpochMissing`), verifies step 4b rotation RLS policies on `SPACE_PRIVILEGED_TABLES` before counting or destroying epochs, preloads live epoch keys before taking `head FOR UPDATE`, reconciles committed `umbel_meta.epochs` states (`current`, `retired`, and replaying interrupted `destroyed` intents once the keyring's own `retired_at` is past the recovery window, #3939) into the keyring and fails closed on missing/incompatible current-epoch entries before reporting completion, re-wraps the 14 self-mirrored epoch-bearing tables (moving `index_chunks` incrementally within `batch_limit` so multi-chunk segments never exceed 256 rows per batch), counts all 17 epoch-bearing tables (returning `Unsupported` naming stuck tables rather than spinning if `memory_records`/`memory_versions`/`memory_terms` rows exist before step 4e adds dependent memory rotation), and verifies zero references across all 17 tables before destroying an epoch. Step 4c writer contract: writers replacing an existing logical row during rotation must locate and update/replace across all `live_epochs` so rewrap cannot collide on a duplicate current-epoch primary key. Step 4d reader contract: while an `index_files` segment is mid-rotation across batches, readers query `index_chunks` across all `live_epochs`'s `name_lookup` values | Keeps content write locks bounded, prevents silent undercounts on pre-4b schemas, replays interrupted destructions, avoids infinite loops before step 4e, and documents exact contracts for steps 4c–4e |
| 3.3, 9 | `rotation` conformance group ran only against an in-memory fake in step 2; `tests/it/main.rs` held `connect`, `migrate` and `rls` | `tests/it/main.rs` adds `keyring`, `tamper`, `rotation` and `rotation_docs` modules (`#1774`), running `#3513`'s conformance `rotation` group (all 5 cases, with `Hooks::begin_epoch`, `Hooks::sealed_under` and multi-process `SIGKILL` `rotate_child`) against separate PostgreSQL content/keyring clusters and SoftHSM with zero skips; SoftHSM tests isolate `SOFTHSM2_CONF` in a re-exec'd child process so `unsafe_code = "forbid"` holds without `env::set_var` | First real-backend run of `rotation`'s epoch branch and `Hooks::sealed_under` under `unsafe_code = "forbid"` |

## Amendments from step 4c

Step 4c ([#3308](https://github.com/lushly-dev/afd/issues/3308), 2026-11-30, [#3653](https://github.com/lushly-dev/afd/pull/3653)) adds `PgSpaceContext` / `SortedIdCache`, `PgDocumentStore`, `PgGraphStore`, `PgSpaceAdmin` and `PgSpaceSnapshot` (`space.rs`, `documents_codec.rs`, `documents.rs`, `records.rs`, `graph.rs`, `archive.rs`, `admin.rs`) to `umbel-store-postgres`, replaces step 4b's temporary rotation harness with the production stores, passes all 9 step-4c conformance groups against separate PostgreSQL clusters and SoftHSM (`Pkcs11KeyService`), and passes `canary.rs` against separate PostgreSQL clusters with `TestKeyService`.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 3.1, 4.3, 11 | `DocumentStore` lane, standing, matching and quota methods not listed in step 4c's 20-table schema v1 | `PgDocumentStore`'s B1 records-lane methods (`lane`, `standing`, `matching`, `quota` and `doc_own`) return `StoreError::Unsupported` on schema v1 and the step-4c harness sets `Stores.lane = None`. Adding the PostgreSQL records-lane tables and certifying those four groups is tracked as a phase 6 follow-up (`STATUS.md`) ahead of step 4f certification | B1 landed after the phase 6 schema was designed; schema v1 carries the 20 core/index/memory tables and step 4c's scope is the 9 core/v4 groups |
| 4.5 | Derivation mode opened only inside a store write | `PgDocumentStore` and `PgGraphStore` open `REPEATABLE READ READ ONLY` transactions with `umbel.mode = 'derivation'` when called with `ReaderFilter::derivation()` (so derivation callers read across access sets without mutating rows), while `StoreAdmin::show`, `check` and `snapshot` use `umbel.mode = 'admin'` | Trait-level derivation reads (`changes`, `list_documents`, `subgraph`, etc.) are read-only calls outside a write transaction |
| 4.5, 4.6 | Graph edge endpoint readability enforced in the query | `PgGraphStore::subgraph` and `neighbors` resolve readable endpoint node ids across all `live_epochs` via `readable_node_set` (decrypting and mirror-verifying `graph_nodes`) rather than a single-epoch SQL join inside `WHERE`; `PgSpaceAdmin::show` applies the same verified node-set check to `counts.edges` | During rotation a node and an incident edge can live on different epochs with different `node_lookup` HMACs, so a SQL equality join would miss cross-epoch edges |
| 4.6 | Host-side sorted-id cache TTL 60s, size reported in `store-show` | `umbel_store::admin::SpaceShow` gains `pub id_cache_size: Option<usize>` (`Some(...)` on PostgreSQL, `None` on embedded; exposed in `store-show` command JSON in step 5 alongside `epochs`, `frozen` and `retired`). `SortedIdCache` enforces the 60s TTL via a `Drop`-stopped exact-deadline idle-expiry reaper (disabling caching if the thread cannot spawn), caps total cached ids (`DEFAULT_ID_CACHE_MAX_IDS = 100_000`), samples generation before MVCC read snapshots with monotonic `min_doc_rev` watermarks, and permanently disables caching on space retirement | Exposes cache size through the trait contract, bounds host memory, and prevents stale or post-retirement concurrent cache population |
| 6.2, 6.3 | Snapshot exports without freezing writes; retire destroys space keys | `PgSpaceSnapshot` captures into memory in one `REPEATABLE READ READ ONLY` transaction and acquires a shared PostgreSQL advisory lock (`SharedExportLease` on `AdvisoryNamespace::RotationLease`) plus a non-retired head check across `export`, `archive_digest` and `content_digest`, verifying lease session liveness (`SELECT 1`) before delivering each item and after the loop (failing closed with `Unavailable` on disconnect); `retire()` holds the exclusive `RotationLease` (so while the lease session stays connected an active export finishes before retirement destroys keys, any snapshot started after `retire()` returns `StoreError::Retired`, and `rotate_step` waits for the export lease and can return `Busy` when `lock_timeout` expires; as with any network lease without in-sink fencing, a single already-checked item may still invoke `sink` once if the session drops between `SELECT 1` and the sink call before the next check fails closed). In `rotation.rs`, `head.retired_move_id.is_some()` is checked before `reconcile_keyring_epochs_from_meta` so retired spaces return `Retired` instead of `EpochMissing` | Matches `store-embedded`'s export-vs-retire serialization across processes while stating the network-lease disconnect boundary honestly |
| 2.2, 6.2 | Archive round-trip of graph contributions and integrity validation on import | `PgSpaceAdmin::import` and `check()` validate dense changes (`1..=max_change_rev`), `AccessSet` on changes, two-way revision/hash/canonical-access agreement of documents/records (and delete changes, requiring a present matching hash) against the replayed change log, and reject `graph.rev > max_change_rev` before committing; change timestamps normalize once on write to canonical UTC-millisecond RFC 3339 (`format_instant`) so source and restored change feeds are byte-identical (whereas `store-embedded` stores `observedAt` verbatim; the host already emits UTC-millisecond `Z` timestamps). As in `store-embedded/src/archive/export.rs` and `archive-item.v1.json`, `ArchiveItem::Graph` carries `rev >= 1` and there is no standalone `graph_applied` archive item, so an empty cleared graph restores with `applied() = 0` until rebuilt (`store-restore`, section 6.2) | Guarantees imported spaces pass `check()` immediately and preserves archive v1 schema parity with `store-embedded` |
| 3.3, 9, 11 | `store-postgres/tests/conformance.rs` and `canary.rs`; `retire-mark` crash point | `tests/it/conformance.rs` and `tests/it/canary.rs` live inside the single `tests/it/main.rs` binary (`#1774`), replacing step 4b's temporary `rotation_docs.rs`. `PgSpaceAdmin::retire` honours `UMBEL_TEST_CRASH_AT=retire-mark` behind the `testkit` feature (`admin` conformance group), and `open_and_roll_forward()` verifies the live epoch key on non-retired spaces (failing closed with `EpochMissing`) | Keeps target directories bounded, gates crash hooks out of production builds, and satisfies section 6.3 + 4.7 fail-closed reopen |

## Amendments from step 4d

Step 4d ([#3309](https://github.com/lushly-dev/afd/issues/3309), 2026-11-30, [#3668](https://github.com/lushly-dev/afd/pull/3668)) adds `PgDirectory` and `PgIndex` (`index/{mod,directory,storage,storage_gc,codec,locks,cache}.rs`) to `umbel-store-postgres`, wires `PgIndex` into `PgSpaceAdmin` (`show`, `check`, `retire`), enables `access::the_index_honours_the_reader_filter` alongside the `index` and `exactness` conformance groups (zero skips) against separate PostgreSQL clusters and SoftHSM, adds index canaries to `canary.rs`, and records the section 4.8 prefix-timing measurement and decision.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.8 | Segment files read in 1 MiB chunks; local mode-`0700` plaintext cache; retirement/startup cleanup | Cold reads stream 1 MiB `index_chunks` rows one at a time via a PostgreSQL server-side portal (`tx.bind` + `tx.query_portal(1)`) directly into an exclusive, `flock`-locked mode-`0600` staging file, verifying split-epoch header agreement, per-chunk `epoch == parent.epoch`, contiguous `0..chunk_count`, AEAD tags and exact byte length before publishing atomically (`linkat` + `unlinkat`). Warm reads serve byte ranges via a file-backed `CachedFileHandle` (`FileExt::read_exact_at` on Unix) shared through a `Weak<dyn FileHandle>` map so searches never copy whole segments into heap memory. On Unix all cache ops (open, stage, publish, prune, recursive delete) anchor to validated `rustix::fs` directory descriptors (`NOFOLLOW \| DIRECTORY`, `0600` `fstat` checks), serialized with space retirement via a shared `index_cache_gate` under one global lock order (`index_cache_gate` → `handle_cache` → `cache.lifecycle`) so in-flight cold reads cannot recreate plaintext or deadlock against retirement, bare `PgSpaceAdmin::new(ctx).retire()` removes every cache root registered on `ctx`, and cleanup errors surface for retry. `PgIndex::open` sweeps abandoned `.tmp-*` staging files (coordinated via `.cache-sweep.lock`) and automatically removes unregistered/retired sibling schema directories when `ctx.schema()` is registered in `umbel_meta.spaces` | Bounds read memory to O(1 MiB) + file handles, eliminates symlink/path-reopen TOCTOU without `unsafe`, prevents post-retirement cache recreation and deadlocks, and wires startup cleanup into `PgIndex::open` |
| 4.7, 4.8 | Segment upload locking, atomic CAS, crash-safe uncommitted segments, and 10-minute deferred deletion | Segment uploads stream 1 MiB chunks from the retained staging descriptor without holding `head FOR UPDATE` across the upload, acquiring `SELECT … FROM head WHERE id = 1 FOR SHARE` right before `tx.commit()` to confirm the sealing epoch is still in `live_epochs` and the space is neither frozen nor retired (serializing cleanly with `destroy_epoch`/`retire` without blocking concurrent document writes). Initial `meta.json` creation at generation 0→1 seeds `.managed.json = []`, and `validate_atomic_manifest_rows` rejects duplicate names across live epochs, nonzero `applied_rev` or committed rows at `generation == 0`, missing `meta.json`/`.managed.json` at `generation > 0`, and `applied_rev` mismatches. `INDEX_WRITER_LOCK` reuses a single standby dedicated connection across 50 ms contention polls, refreshes any stale creation pin under the lock before re-checking `meta.json`, reconciles uncommitted orphan segments using exact segment component filenames (including current `.<opstamp>.del` bitsets while excluding superseded `.del` files) via an unlocked pre-scan on lock acquisition and on aborted drop, and `PgIndex::inner` publishes `(lexical, generation, PinnedSnapshot)` atomically under an exclusive write lock on advance so concurrent readers reload monotonically and never observe torn `(chunks, applied)` snapshots. Deferred deletion and `index_meta.updated_at` use PostgreSQL's `clock_timestamp()`, purge fails closed with `Corrupt` on any mirror/cutoff mismatch (deleting strictly by verified `name_lookup` keys), a `Drop`-stopped maintenance thread refreshes generation and purges idle spaces past `delete_grace`, and reader reloads prune stale local cache files (including superseded `.del` files on live segments) past `delete_grace` | Prevents `Busy` on document writes during large flushes/merges, prevents concurrent first-open clobbers and reader regressions, bounds uncommitted segment lifetime to the erasure horizon, eliminates host clock skew and idle-index purge stalls, and guarantees coherent `.managed.json`/checksum checks across instances |
| 3.1, 4.8 | `PgSpaceAdmin::show` and `check` index reporting | `PgSpaceAdmin::show()` captures `index_meta` and validated `index_atomic` inside its `REPEATABLE READ` snapshot so `index.{applied,segments,chunks,bytes}`, `totals.chunks`, and reader-filtered `counts.chunks` all come from one generation (retrying on concurrent advance, or failing `Corrupt` if a segment is missing at the unchanged generation); bare `PgSpaceAdmin::new(ctx).show()` counts readable chunks on a registered section-4.8 cache root coordinated with `ctx.index_cache_gate` when present, or via a pure in-memory snapshot directory (zero `$TMPDIR` disk plaintext, `O(index size)` heap memory for uncached bare callers) when no cache root is configured. `PgIndex::check()` verifies required and managed live segment headers in PostgreSQL against the same `REPEATABLE READ` manifest snapshot (catching deleted remote rows even with a warm local cache) and validates every file incrementally in 1 MiB IEEE CRC-32 ranges; `verify_index_tables_in_tx` streams `index_chunks` in ordered state via a 1-row server-side portal (memory `O(file count + manifest size + one chunk)`) into a dedicated `index_seal_errors` cap (never crowding out `store.seals`), verifies every required segment component exists in both `.managed.json` and live `index_files`, surfaces deferred-purge corruption, and uses the embedded `store.index` advice (`"The index is derived data: run knowledge-index rebuild=true."`) | Keeps `PgSpaceAdmin::new(ctx)` accurate and snapshot-consistent without `$TMPDIR` plaintext leaks, bounds `store-check` payload memory while documenting exact metadata and uncached-bare memory, catches missing PG/manifest components even when local cache is warm, and preserves parity with `store-embedded` |
| 4.8 | Prefix-timing measurement on the exit and eval corpora; add per-filter term lists if measurable | **Measured and decided (2026-11-30): no additional per-filter term lists needed.** D232 (settled by [#3298](https://github.com/lushly-dev/afd/issues/3298), merged in [#3550](https://github.com/lushly-dev/afd/pull/3550)) already implements per-segment, per-access-token bounded prefix vocabularies inside `umbel-store-lexical/src/prefix.rs`, which both `TantivyIndex` (`MmapDirectory`) and `PgIndex` share. Release measurements on the real `eval::fixture` corpus (seed `20261101`, digest `sha256:4fbd3143541158319a185103af994dad945dc646ce9f10711589db37477ecadf`, 1,050 files, 10 four-char prefixes from `spaces/alpha/eval/queries.jsonl`) with 0 → 500 → 2,000 → 10,000 hidden colliding `group:restricted` terms gave `pg_visited = emb_visited = 50` at every step, flat cold medians (`PG 42.2→38.6→39.6→38.1 ms`, `embedded 41.1→38.2→38.1→36.7 ms`), and flat warm medians (`PG 0.65→0.66→0.70→0.74 ms`, `embedded 0.13→0.12→0.13→0.14 ms`, the ~0.55 ms gap being the single `SELECT generation` round-trip). Debug measurements in `tests/it/cache.rs` on both the pure 4-doc hosted-exit handbook corpus (`spaces/alpha/handbook/{ada,bo,eng,everyone}.md`, `body:roll*`: `50 == 50`, `PG cold 1.78→0.91→1.74→1.75 ms`, `PG warm med 1.11→0.89→1.05→1.19 ms`, `embedded warm med 0.18→0.17→0.19→0.21 ms`) and the 1,000-doc augmented run (`body:plat*`: `2050 == 2050`, `PG cold 21.0→20.0→19.6→21.4 ms`, `PG warm med 4.29→4.25→4.28→4.35 ms`) likewise gave exact invariance across 0 → 10,000 hidden `ada` terms | Confirms zero hidden terms visited and flat latency on both backends under 10,000 hidden colliding terms; avoids duplicating D232's mechanism |
| 9, 11 | `store-postgres/tests/cache.rs` standalone binary | `tests/it/cache.rs` and `tests/it/cache_hardening.rs` live inside the single `tests/it/main.rs` binary (`#1774`), adding 18 index-cache and concurrency integration tests alongside the `index` and `exactness` conformance groups (19 cases, 0 skips) and `access::the_index_honours_the_reader_filter` (now 0 skips across all 11 step-4c/4d conformance groups) | Matches steps 4a–4c's single-binary integration harness (`#1774`) |

## Amendments from step 4e

Step 4e ([#3310](https://github.com/lushly-dev/afd/issues/3310), 2026-11-30, [#3677](https://github.com/lushly-dev/afd/pull/3677)) adds `PgMemoryStore` (`src/memory/`), atomic per-record memory rotation (`memory/rotation.rs`), memory archive export/import and `check()` verification (`memory/archive.rs`, `memory/archive_import.rs`), `tests/it/memory_lookup.rs`, memory `canary.rs` coverage, and all 11 memory conformance groups (`memory_write`, `memory_bitemporal`, `memory_access`, `memory_recall`, `memory_lifecycle`, `memory_erasure`, `memory_quota`, `memory_concurrency`, `memory_durability`, `memory_exactness`, `memory_erase`) plus memory-enabled `admin`, `archive` and `rotation` against separate PostgreSQL clusters and SoftHSM (`Pkcs11KeyService`).

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.3, 4.9 | Schema v1 carries nine `memory_*` tables; auxiliary memory state (`tombstone:*`, `capture_erasure`, `idempotency`, `erase_target`, dry runs, per-instance outbox progress) not broken out into extra tables | Reuses the existing schema v1 `memory_*` tables without altering the 20-table layout: `memory_markers` carries `tombstone:forget`, `tombstone:erase`, `tombstone:forget-recovered`, `capture_erasure`, `idempotency`, and epoch-sealed `erase_target` (`et:{record_id}`) rows carrying authenticated `(record_id, owner, latest_version, access, capture_key, agent_id)` so both `erase_targets` and blind `erase` execute keyless under `TxAccess::Erase` without querying `memory_keys` and fail closed if any owned live record lacks a matching marker at its current version; `memory_erase_requests` carries both pending requests (`x-...`) and dry-run records (`dry-...`); `memory_erasure_outbox` carries notice batches at `seq > 0` (`instance_id = "@log"`) and per-instance monotonic sweep cursors at negative deterministic `seq < 0` (`swept_at = swept_seq`). `MemoryRecordMirror` and `MemoryVersionMirror` gain an optional `meta` JSON field for record/version metadata (`supersedes`, `observations`, invalidation metadata). Native v2 `memory_versions` always seal an explicit payload (`b"null"` when no extra fields are present) bound to `mirror_sha256` (enforced across reads, `check()` and `export`), and `stored_bytes` records the bucketed padded ciphertext length rather than exact plaintext byte counts | Preserves schema v1's 20-table contract, forced RLS, keyless blind erasure, payload-presence authentication, padding-only size disclosure and rotation coverage with zero schema version bump |
| 4.9 | Partition-keyed lookups, `ceil(partitions / 512) × 3` recall statements, and recall latency measurement | `memory_partitions` derives one partition lookup key per `(epoch, canonical_access)` via `derive_partition_lookup_key`; `scope_*`, `content_hash`, `tags`, `terms` and `1..=6`-char `prefixes` are HMAC-keyed under that partition key, with `terms` and `prefixes` padded with OS-random 32-byte entries to the next power of 2 `>= 16` and sorted. `list`, `left_out` and `recall` chunk readable partitions at `PARTITION_CHUNK_SIZE = 512` using `ROWS FROM (pg_catalog.unnest(...))` with both forced RLS and explicit bound `access && $reader` predicates, batching `memory_keys` lookups per non-empty page. For exact-SQL live recall with fewer than `P = ceiling.clamp(1, 512)` unindexed rows per chunk, `recall` issues 1 partition-load query plus `ceil(partitions / 512) × 3` core chunk statements (candidate scan capped at `50_001`, corpus totals + DF counts, and unindexed check), plus 1 batched `memory_keys` lookup per non-empty candidate/unindexed page and 1 conditional batched `memory_changes` author lookup when hits are returned; host-only filter queries (phrases, `> 6`-char prefixes, multi-word `-term`) keyset-paginate candidate confirmation by `(record_lookup, record_version)` (`QueryTooBroad` past `MAX_RECALL_MATCHES` = `50_000` confirmed live readable matches) and run bounded complex-phrase DF confirmation (capped at `50_000` superset rows at the default ceiling, `max(4 * ceiling, 16)` when lowered via `testkit` `with_recall_ceiling`, so BM25 document frequencies are never silently undercounted; unlike SQLite FTS5's exact SQL DF counts, PostgreSQL may refuse a complex-phrase or `> 6`-char prefix query whose SQL superset exceeds `50_000` rows even when confirmed matches stay within `50_000`); and when a chunk holds `U` unindexed/pending rows (e.g. after a restore), the unindexed scan keyset-paginates by `(record_lookup, record_version)` in bounded pages of `P = ceiling.clamp(1, 512)` rows, terminating on the first short page (`< P`) for `floor(U / P) + 1` unindexed page queries per chunk (each under `statement_timeout`, so `U = 512` at default ceiling executes 2 page queries) so host memory stays bounded while authenticating every unindexed row's mirror. On a 5,000-record / 16-partition exit-scale corpus in release (`measure_exit_scale_memory_recall_latency`), uncached median recall latency is 72.03 ms (`rare_50`), 83.18 ms (`medium_500`), 96.78 ms (`phrase_50`), 97.56 ms (`prefix_500`) and 176.67 ms (`broad_4450`, ~24 µs/record); **no `(memory_head, reader, epoch)` cache is added in step 4e** so memory plaintext is never retained in host RAM past a call | Bounds SQL fan-out and host memory under `search_path = ''`, authenticates every pending/unindexed row without unbounded `Vec<Row>` buffering, prevents cross-partition correlation, keeps exact ranking under host-only filters, and avoids unnecessary host-RAM plaintext retention when uncached exit-scale latency is well under interactive and timeout limits |
| 2.2, 4.9, 6.2 | D82 AD v1/v2 compatibility for restored archives and `MemoryStore::backup` | Native PostgreSQL archives carry `sealed["recordMirror"]` and `sealed["versionMirror"]` (encrypted under the record's `DataKey`, verified against archive `metadata` on import, ignored by `content_digest`, zero plaintext leakage) so importing an AD v2 record verifies `sealed["body"]` and `sealed["version"]` against the exact original `mirror_sha256` verbatim and preserves bit-for-bit `archive_digest` and `content_digest`; embedded AD v1 records wrap raw `sealed["body"]`/`sealed["version"]` inside 256-byte-padded storage envelopes (`UV1K` keyed / `UV1E` pending) and expose only bucketed sizes in plain `memory_records.stored_bytes` and `memory_changes.bytes` while keeping original accounting encrypted so they restore cleanly alongside native v2 records, stay readable/recallable/mutatable/rotatable, and re-export with `aad: 1`, original byte counts and verbatim ciphertext. Readable records from retired-but-kept epochs outside `head.live_epochs` rewrap onto `head.current_epoch` on import. When an imported `MemoryKey::Wrapped` references an unavailable/destroyed epoch (or `Keyfile { store_id }` / `None`), import writes epoch-sealed pending-mirror rows at `current_epoch` that persist any `Keyfile { store_id }` descriptor, rotate cleanly, pass `check()`, re-export with preserved mirrors/source epochs/key descriptors, and remain forgettable, purgeable and blind-erasable; note that in a same-`space_id` pre-`carry_keys` archive whose epoch has only one wrapped key (or every key tampered), no other archive item is sealed under that epoch key so tampering is deferred to `bind_pending_memory_rows` (`SealInvalid`). Cross-schema restore conformance binds pending rows through `testkit`-gated `carry_memory_keys_after_import` (`Hooks::carry_keys`); production binding of pending cross-space restore rows (`store-restore --keys`) is a step 6 follow-up. `PgMemoryStore::backup` returns `StoreError::Unsupported` (PostgreSQL uses `StoreAdmin::export`) | Resolves AD v2 `mirror_sha256` circularity without leaking mirror plaintext or changing `archive-item.v1.json`, preserves section 4.12 padding/bucketing on embedded restores, keeps destroyed-epoch and `Keyfile` restores healthy across rotation, `check()`, `forget`, `sweep` and blind erasure, states the `testkit` restore seam and single-key probe limit plainly, and keeps embedded AD v1 restore parity |
| 4.7, 4.9 | `rotate_step` rotated `memory_keys` and `memory_partitions` independently and returned `Unsupported` on `memory_records` | `rewrap_memory_units` rotates each record's `memory_keys`, `memory_records`, `memory_versions` and `memory_terms` atomically inside one transaction — handling both live records and pending/unreadable records (with or without `memory_keys`) — charging every rotated row across those tables against `batch_limit` (deferring any subsequent unit that would overrun `batch_limit` once the batch has made progress, while always completing a first unit when `batch_limit > 0` for forward progress); mid-rotation `confirm`, `invalidate`, `supersede` and observation renewal atomically move still-old-epoch record units onto `head.current_epoch` inside the mutation transaction so post-switch writes never land on an older epoch; and `rewrap_memory_partitions_safe` deletes superseded old-epoch `memory_partitions` rows only after zero records/keys reference them so mid-rotation reads never observe split-epoch joins | Preserves exact mid-rotation reads under `rotate_step(1)`, bounds lock work across long-history records, honours section 4.7's write-after-switch rule on edits, and keeps destroyed-epoch pending restores rotatable |
| 3.3, 8.2 | `store-postgres/tests/memory_lookup.rs`; conformance `v4::rotation::write_more` | `tests/it/memory_lookup.rs` lives inside the single `tests/it/main.rs` binary (`#1774`), matching steps 4a–4c, and `tests/it/canary.rs` adds 14 memory canaries (scope project/agent/session/capture_key, tags, subject, text, invalidation note, forgotten and erased records). Conformance `v4::rotation::write_more` gives each mid-rotation memory entry a distinct text (`written mid-rotation {n}`) so compliant observation deduplication creates `memory_id(100 + n)` rather than observing `memory_id(100)` | Prevents duplicate-binary bloat, verifies memory canary absence across `PGDATA`/`pg_wal`/`pg_dump`, and fixes a suite bug only surfaced by the first epoch-bearing compliant `MemoryStore` |

## Amendments from #3655 (PostgreSQL record lane, schema v2)

Issue [#3655](https://github.com/lushly-dev/afd/issues/3655) (2026-12-01) implements `DocumentStore`'s declared record-lane methods (the [records host specification](../../plugins/ideas/host-records.spec.md) step B1, D158–D171, D212 write quota, `#3406` `unmark_document_own_by`, and `#3417` `inherit_access_from`) on PostgreSQL in `endpoints/umbel/store-postgres/src/lane/`, bumping PostgreSQL space schema from version 1 to version 2 ahead of step 4f certification (`#3311`).

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.3, 4.10 | Schema v1 (`SCHEMA_VERSION = 1`, 20 per-space tables: 6 shared, 11 access-checked, 3 privileged; 17 epoch-bearing tables) | Schema v2 (`SCHEMA_VERSION = 2`, **30** per-space tables, zero `jsonb`): adds 3 shared tables (`record_kinds`, `record_lane_meta`, `doc_standing`), 6 access-checked tables (`record_lane`, `record_terms`, `record_keys`, `record_vectors`, `record_evidence`, `record_decisions`), and 1 privileged table (`record_charges`); **25** epoch-bearing tables in total. `records` gains a stable `GENERATED ALWAYS AS IDENTITY` surrogate `rec_uid` referenced by `record_lane (rec_uid) ON DELETE CASCADE` (with child lane tables cascading from `record_lane (lane)`), while overwrites and epoch rewraps update `records` in place so `rec_uid` stays stable and deleting a logical record cascades all derived lane rows. `migrate_meta` and `migrate_space` upgrade clean v1 spaces idempotently (`MigrationStatus::Upgraded { from: 1 }`), seed stale `record_kinds` sentinels for pre-v2 `(ns, kind)` pairs, fail closed (`Corrupt`) on partial v2 schemas or if an existing v2 space is missing `record_lane_meta` or has `next_lane < max(lane)`, grant runtime DML/sequence usage, and install all four per-command forced RLS policies on every new table without mutating existing v1 payloads | Needed for declared record indexing, standing, matching and per-principal write quotas while preventing orphaned lane rows, counter resets, partial-schema recovery hazards and cross-reader v1 staleness divergence |
| 4.5, 4.6 | `DocumentStore` lane methods returned `Unsupported` (step 4c); `derivation` mode forbidden during reads | Implements all 12 record-lane methods plus `DocumentStore::lane_state` (used by `svc_record_match` so meaning-enabled matches read shared `record_kinds` metadata without opening `derivation` or decrypting hidden rows; `lane_status` runs as a read-only `admin` aggregate query) with `LookupDomain::LaneTerm`, `LaneKeyValue`, and `LaneMatchDigest`. Every reader query on all 6 access-checked lane tables carries both forced RLS and an explicit `AND access OPERATOR(pg_catalog.&&) $reader` predicate; `find_records` (`Id`/`Rank`) and `match_records` verify every contributing `record_terms` `(field, term, tf)` posting against authenticated `sealed_lane.texts` before deduplication (with oversized rarest-term gathers streamed via server-side portal and `record_vectors` scored batch-by-batch without buffering all vectors in RAM); `check_quota` opens and mirror-verifies every `record_charges` row of `(ns, kind)` so tampered `postings` or `principal_lookup` on any existing lane fails closed (deleted charge rows are caught by `check()` via `lane.record_charges_missing`); and `record_decisions`/`record_evidence` lookups fetch by primary key without filtering on plain `decision`/`verbatim` so tampered plain columns fail closed with `StoreError::Corrupt`. Unreadable cited documents are attested in `read` mode via `doc_standing` (`SPACE_SHARED_TABLES`, holding only sealed attestation facts `{ doc_id, rev, collection, content_hash, held, own }`), and `reindex_records` atomically materializes and clears legacy v1 `records.sealed_meta.standing` (preserving A25 `affirmed_seq` across `standing` toggles and backfilling `doc_standing` for cited docs) and resyncs retained `record_evidence`/`record_vectors`/`record_decisions` access (including on unindexable records) when an undeclared `put_record` changed access | Preserves section 4.5's no-mode-escalation invariant and fail-closed tamper guarantees while preventing corrupt hidden rows from breaking unrelated matches, preserving v1 standing cleanly on upgrade, bounding vector memory, and keeping per-reader standing consistent |
| 4.7 | `rotate_step` rewrapped 17 epoch-bearing tables | `rotate_step` rewraps all **25** epoch-bearing tables: `rewrap_lane_units` moves each logical lane unit (`record_lane`, `record_terms`, `record_keys`, `record_vectors`, `record_evidence`, `record_charges`) atomically onto `current_epoch` in one transaction while `rewrap_doc_standing` and `rewrap_record_decisions` rotate independently; mid-rotation mutations (`put_declared_record`, `put_record_vector`, `reindex_records` vector writes, `decide_record`, `mark_document_own`, `unmark_document_own*`, `hold_document`) move old-epoch lane units or `documents` rows onto `current_epoch` before mutating, and `destroy_epoch` checks zero references across all 25 tables (`EpochInUse`) | Preserves exact mid-rotation reads, ranking, matching and standing across epochs without split-epoch joins or old-epoch writes |
| 2.2, 4.12, 6.2, 8.2 | Archive export/import and `check()` covered documents, records, changes, graph, index and memory; `canary.rs` had 30 canaries | `PgSpaceSnapshot::export` and `PgSpaceAdmin::import` carry document `own`/`held` and record `standing` identically to `store-embedded`. Both backends emit `laneWordingHash`/`laneMatchDigest` on every lane export, validate bindings via shared `umbel_store::lane::resolve_stale_bindings` on import (failing closed on archives exported before #3655 from either backend or with unverified/unindexable bodies or plain siblings by clearing unproven evidence/vectors and promoting the kind to stale until `reindex_records` re-extracts and re-scans), atomically reject conflicting declarations for one `(ns, kind)`, allow unindexable stale bodies, and normalize legacy v1 / mid-rebuild exports to one snapshot-level `decl` per kind (including plain siblings). Unindexed records of any declared kind emit `"unindexed": true` (placeholder `createdRev: 0` / `createdAt: "1970-01-01T00:00:00.000Z"`) so retained decisions and `Ready`/`Stale` state survive restore. `carry_memory_keys_after_import` rewraps `doc_standing` and lane tables; `check()` verifies all lane invariants; `canary.rs` adds 12 lane canaries, `rls.rs` covers 30 tables, `migrate.rs`/`lane*.rs`/`lane_standing_rows.rs` test upgrade, tamper, rotation and PG↔Embedded parity, and `conformance.rs` runs `lane`/`standing`/`matching`/`quota` (60 cases, 0 skips) with SoftHSM | Completes PostgreSQL record-lane verification ahead of step 4f certification (`#3311`) |

## Amendments from step 4f

Step 4f ([#3311](https://github.com/lushly-dev/afd/issues/3311), 2026-12-01, [D235](../../decisions.md)) splits space certification from full certification, certifies `umbel-store-postgres` at `Space` scope across all 30 space conformance groups (211 cases, zero failures, zero skips) as the runtime role against PostgreSQL + SoftHSM, adds the across-backends differential and knowledge-eval suite (`store-postgres/tests/it/differential.rs`), and fixes FTS5 phrase/term-boundary snippet parity in `PgMemoryStore`.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 2.4, 3.3, 4.11, 11 | Single certification scope (38 groups, 245 cases via `assert_certified`); step 4f listed `state_*` while step 9 (`#3317`) owns `store-postgres/src/state/` | **D235 (amends D134):** `umbel-store` adds `CertificationScope::{Space, Full}` (`SPACE_GROUP_NAMES`, `space_suite_cases`, `run_space`, `Report::space_certification`, `Report::assert_space_certified`, `Certification::satisfies`, `Certification::verify_signed_for_scope`), and `schemas/certification.v1.json` adds required `"scope": "space" \| "full"` (kept at version 1 since nothing writes certification reports until step 5 and no preview has shipped). `Space` certifies all 30 space groups (211 cases, 0 failures, 0 skips) and suffices for serving spaces (`spaces.<id>.backend`), but never satisfies a host-state check (`deployment.state`, which requires `Full`, 38 groups / 245 cases); `mac` authenticates `scope`. Embedded keeps `Full` certification unchanged (`assert_certified`); PostgreSQL certifies at `Space` scope in step 4f (`store-postgres/tests/it/conformance.rs`), and step 9 (`#3317`) raises PostgreSQL to `Full` once `store-postgres/src/state/` lands | Resolves the step 4f vs step 9 dependency order without weakening `assert_certified`, without pulling `risk:high` `#3317` into step 4f, and without attesting SQLite/file state stores under a `"postgres"` report |
| 3.3, 9, 11 | `store-postgres/tests/differential.rs` ran 5,000 seeded queries across five readers for both knowledge search and memory recall on every PR | `store-postgres/tests/it/differential.rs` lives inside the single `tests/it/main.rs` binary (`#1774`) with a dev-only `buildTimeExemptions` entry in `architecture.json` (`umbel-store-postgres` → `umbel-plugin-knowledge`, `#3311`) so the `backends` job runs the full §3.3 differential and knowledge-eval suite on PostgreSQL 16, 18 and 19. Every PR loads the full seeded 2,000-document and 5,000-memory corpus (including `Ünïcödé`, CJK, combining sequences, mixed-case ids, and >32-token FTS5 snippet-windowing texts), checks UTF-8 byte-ordered listings across five readers, runs all 5,000 seeded knowledge queries on every pass (clean, split documents, cold-cache split `index_files`, and split memory; ~9.3 s per 5,000-query pass), runs memory recalls over all 5,000 records (clean and split-memory: 100 seeded recalls cycling all 5 query forms independently across all 5 readers plus 3 targeted >32-token snippet-parity recalls; split-documents: 7 seeded + 3 targeted; cold split-index: 3 targeted; ~180 ms/recall in debug), and runs `umbel-plugin-knowledge`'s real `knowledge-index` and `knowledge-eval` commands over the full 1,050-file, 2-space, 220-query `eval::fixture` (`DEFAULT_SEED`) cleanly, mid-rotation against the pre-built index, and after a mid-rotation `knowledge-index` rebuild across split document epochs, asserting byte-identical reports (without `latency`) and passing `eval::gate::check` against `baseline.json`. Running 5,000 × 2 memory recalls in debug would take ~30–55 min and exceed the PR job budget, so `umbel.yml`'s `backends` job (timeout raised to 45 min) runs a dedicated `--release` step with `UMBEL_DIFFERENTIAL_FULL_RECALL=1` (5,000 seeded + 3 targeted memory recalls on clean and split-memory) on `schedule` and `workflow_dispatch` | Keeps full 2,000-doc / 5,000-memory corpus, full 5,000 knowledge queries and full eval gate on every PR within CI time while exercising all 5,000 memory recalls on scheduled/manual release runs |
| 4.9 | `PgMemoryStore`'s `build_snippet` wrapped every matched token individually (`**naïve** **verbena**`) and picked the leftmost IDF-weighted 32-token window | `build_snippet` (`store-postgres/src/memory/recall.rs`) mirrors SQLite FTS5's `fts5SnippetFunction`, `fts5SnippetScore`, `fts5SentenceFinderCb` and `fts5HighlightCb` (bundled `libsqlite3-sys 0.40.0`): awards 1000 per first distinct query phrase + 1 per repeat, centres non-sentence windows (`iFirst - (32 - (iLast - iFirst)) / 2`), applies the +120/+100 sentence-start bonus over 32 tokens, coalesces strictly overlapping phrase spans (`**naïve verbena**`) while keeping adjacent single terms separate (`**banyan** **prism**`), and skips coalesced hits starting before `win_start`, matching SQLite FTS5 `snippet()` across short and >32-token texts | Surfaced by `differential.rs` and independent review on quoted phrases, adjacent terms, and >32-token crossing-phrase / sentence-windowed recalls |

## Amendments from step 5

Step 5 ([#3312](https://github.com/lushly-dev/afd/issues/3312), 2026-12-01) wires per-space PostgreSQL hosting into `umbel` behind the opt-in `store-postgres` feature (`src/backends/{mod,postgres,cert,doctor}.rs`, `store-postgres/src/meta.rs`), adds `store-init`, `store-certify` (`umbel store certify --child`), all 14 `backends.*`/`keyring.*`/`store.epochs` doctor checks, operator-only `workspace-show`/`store-show` backend & erasure-horizon fields, and integration tests `tests/it/{doctor_backends,certify}.rs`.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 1, 7.1 | `store-init` and `store-certify` only registered when built with PostgreSQL | `store-postgres` stays opt-in (off in `default`, `--no-default-features`, `mounted`, `component`, and `auth`, zero PG/PKCS#11 crates in default builds; `umbel-store/conformance` enabled only with `store-postgres`), while `store-init` and `store-certify` are registered unconditionally as CLI-only, operator-only commands (`COMMAND_NOT_EXPOSED` otherwise) that answer `STORE_UNAVAILABLE` with a rebuild suggestion when built without `store-postgres` | Keeps default builds free of PG/PKCS#11 drivers while ensuring CLI suggestions (`suggested_commands.rs`) and operator diagnostics always resolve cleanly |
| 2.4, 4.11, D235 | Single-scope certification (`store-certify` runs all 38 groups); startup check in `umbel serve` | `store-certify` runs `run_space` (30 space groups, 211 cases, 0 skips) under the runtime role on a plain OS worker thread (preserving `instances::a_call_from_an_async_task_is_refused`), spawns `umbel --workspace <dir> store certify --child` (the sole production path calling `enable_certify_crash_points()`), performs fallible cleanup of all scratch epoch keys, `umbel_meta` rows and scratch schemas **before** publishing the MAC-signed `scope = "space"` report, and verifies MAC + `mac` column + all plain columns (including `recorded_at` vs signed `at`) as `STORE_CORRUPT` before identity/scope checks (`STORE_BACKEND_UNCERTIFIED`, enforcing `Space` for spaces and `Full` for `deployment.state` per D235). Startup verification (`check_backends_at_start`) runs in `umbel serve`, `Host::http_router`, `Host::http_server`, `loam-os serve`, and `backend_certification_check` middleware (`deployment.state` Full check for non-repair commands) | Enforces D235 across CLI and library embedders, prevents publishing certification while scratch state remains, and fails closed on plain-column tampering |
| 4.7, 4.8, 7.2 | Shared `state/cache/index/` directory; doctor loads naming key; `keyring.backup` boolean check; `store-show`/`store-check`/`workspace-doctor` open in mode `none` | Each `PgBackendHub` allocates a private per-instance index cache directory `state/cache/index/<backend_id>/inst-<pid>-<rand>/` (mode `0700`, `.owner.lock` advisory lock, dead-sibling sweep on open, removed on drop) so concurrent CLI and `serve` processes never prune each other's pinned segments; `workspace-backup` excludes `state/cache/` and `state/locks/` and physical `workspace-backup`/`workspace-restore`/`store-restore` refuse PostgreSQL spaces until step 6 archives land. `open_pkcs11_serialized` serializes PKCS#11 open under `state/locks/pkcs11-*.lock` (SoftHSM 2.6.1). `check_at_start` checks runtime-role `pg_control_system()` keyring separation for every declared content backend (including unassigned ones) and surfaces keyring/key-service outages as retryable `KEYRING_UNAVAILABLE`. Verification, opens, and doctor use read-only `Keyring::load_long_lived_key` (never creating a replacement `naming`/`attest` key), `backends.rls` and `store.epochs` fail closed if `naming` or a configured space schema is missing, `keyring.backup` reports the verified copy's age, and `store-show`, `store-check`, and `workspace-doctor` enforce CLI-only/operator-only exposure (plus `hide_backends`) whenever PostgreSQL backends are configured | Prevents cross-process cache pruning races and plaintext cache backups, enforces non-mutating doctor inspection and non-operator redaction in every auth mode, and distinguishes keyring outages from content DB outages |
| 9, 11 | Standalone `tests/doctor_backends.rs` and `tests/certify.rs` | `endpoints/umbel/tests/it/doctor_backends.rs` and `endpoints/umbel/tests/it/certify.rs` live inside `tests/it/main.rs` (`#1774`) behind `#[cfg(all(feature = "store-postgres", feature = "cli"))]` and run in `.github/workflows/umbel.yml`'s `backends` job (with both `--features store-postgres` and `--lib --no-default-features --features store-postgres` clippy legs mirrored in `scripts/sync-ci.mjs` and `scripts/affected/suites.generated.mjs`) | Matches `#1774`'s single integration test binary and keeps local `pnpm verify` in parity with remote CI |

## Amendments from step 6

Step 6 ([#3315](https://github.com/lushly-dev/afd/issues/3315), 2026-12-01) switches `store-backup` to portable space archives (`space-archive.v1.json` + `archive-item.v1.json`) across embedded and PostgreSQL spaces, adds streaming cross-backend `store-restore` across all four backend-kind directions with in-process memory key rewrapping and production PostgreSQL pending-row key binding, keeps D214 embedded physical backup backwards compatibility on embedded spaces, and closes step 6's two 2026-11-29 follow-ups (streaming embedded digests/import and crash-safe `meta.import_in_progress`).

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 2.2, 6.2 | `store-backup` wrote D214 physical SQLite copies; `store-restore` had no `keys` parameter and refused PostgreSQL spaces; production pending-row binding was deferred from step 4e | `store-backup` (CLI-only, operator-only; `COMMAND_NOT_EXPOSED` otherwise) streams any space's `SpaceSnapshot` into a `0700` directory with `0600` JSONL files and `manifest.json` (`space-archive.v1`), published via kernel atomic `renameat_with(NOREPLACE)` on Linux and macOS (falling back to existence-check + `fs::rename` on other targets without an atomic no-replace directory rename), carrying `keys: "excluded"`, `plaintextKnowledge: true` + plaintext disclosure, and for embedded spaces `memoryKeys.storeId` taken from `memory.sqlite3` even when 0 live records remain (history-only memory). `store-restore` accepts optional `keys=<path>` (an embedded `memory.keys`, a `files` keyring directory, or a workspace holding `[keyring]`), auto-detects `space-archive.v1` vs D214 `store-backup.v1` (D214 remains embedded-only), verifies every file via `O_NOFOLLOW | O_NONBLOCK`, shared per-file line caps enforced by both `store-backup` and `store-restore` (32 MiB for non-graph files, 512 MiB for `graph.jsonl`; lines exceeding the cap are refused at `store-backup` before publishing), per-file SHA-256/count, k-way canonical order, cross-item invariants (consecutive `changes.jsonl`/`memory-changes.jsonl` revs, 1-to-1 `memory-keys.jsonl` live coverage, `manifest.memoryKeys` agreement, and doc/record vs change-log consistency on both backends) and `archive_digest` before opening or modifying the target | Enables lossless, tamper-evident cross-backend backup and restore while preserving D214 embedded restore compatibility and zero key leakage |
| 6.1, 6.2 | Post-import `archive_digest` and `content_digest` were checked via a separate snapshot after commit; `store-restore` output listed only physical backup fields | Initial restores on both backends compute and verify `archive_digest` and `content_digest` atomically when an expected digest is available and applicable (zero concurrent-write window, rolling back cleanly on mismatch): `PgSpaceAdmin::import_archive_verified` verifies inside the write transaction before commit, and `EmbeddedSpaceAdmin::import_archive_verified` verifies over a WAL snapshot pinned while `meta.import_in_progress` and `move.lock` are still held (rolling back before clearing the marker on mismatch). Later `store-restore --keys` pending binds authenticate every bound row against `_pendingArchiveDigest` and its ChaCha20-Poly1305 AEAD tag inside the write transaction without requiring whole-space digest equality against Pass 1, reporting post-bind `archiveDigest` and (once no rows remain pending) `contentDigest`. `archiveDigest` consistently reports the restored space's actual `archive_digest` across every restore and pending-bind path. `PG -> PG` restores on the same keyring preserve target-keyring `wrapped_key` bytes and `archive_digest` verbatim whenever all archive epochs are live on target (even with a new `store_id`), while rewrapping non-live epochs cleanly. `store-restore` returns `sourceKind`, `targetKind`, `items`, `heads`, `archiveDigest`, `contentDigest`, `unreadableMemory`, `missingEpochs`, `indexRebuilt`, `keysBound`, `keysErased`, and `indexRebuildError` alongside `healthy`/`checks` | Prevents concurrent writers from racing post-import verification, guarantees rollback parity on digest mismatch, and gives operators consistent cross-backend reporting |
| 6.2, 7.4 | `PG -> Embedded` without a keyring, mixed `Keyfile`+`Wrapped` PG archives into embedded, and `knowledge-index` rebuild failures were not specified in §7.4 | Restoring a PG archive with epoch-wrapped memory into an embedded space when neither `[keyring]` nor `keys=` is available refuses with `STORE_RESTORE_INVALID` (`details.file = "memory-keys.jsonl"`). Restoring a mixed PG archive holding both `keyfile` and `wrapped` descriptors directly into embedded refuses with `STORE_RESTORE_INVALID` (`details.file = "memory-keys.jsonl"`) instructing the operator to bind pending rows on PostgreSQL first. Pending PG rows stamp `_pendingArchiveDigest` so `store-restore --keys` authorizes pending-row binding by `_pendingArchiveDigest` and per-row AEAD authentication inside the transaction (allowing binds even after ordinary writes, graph updates, or partial binds change space state after Pass 1), restricts embedded keyfile entries strictly to `Keyfile`-described record IDs, refuses mismatches against a different archive, and applies D83 forget/purge markers atomically (accepting marker-only keyfiles so forgotten records are erased and never revivable). When `knowledge-index` is absent or fails, `store-restore` commits the space and emits `STORE_INDEX_NOT_REBUILT` or `STORE_INDEX_REBUILD_FAILED` | Keeps every cross-backend edge case fail-closed on tamper/mismatch while preserving committed restores and multi-step pending binds |
| 6.2, 8 | Embedded `import` wrote live keys into a `.tmp` file before rename; no `meta.import_in_progress` marker; `memory.sqlite3` lacked backup exclusion on import | Embedded `keys::create` creates empty `memory.keys` at mode `0600` (live keys never touch temporary files) and populates entries directly inside one transaction under `meta.import_in_progress` (tracking `touched_memory`, `memory_existed`, `memory_initialized`, `pre_erasure_seq`, `created_keys`), accepts schema-less `memory.sqlite3` placeholders only when `user_version == 0` with zero user objects, checks/migrates existing `memory.sqlite3` `user_version` via the shared D214 copy-before-migration path (refusing newer schemas), fences already-open document and memory readers/writers/snapshots under `lock_space_shared` + `store.sqlite3`'s durable marker (`StoreError::Busy`) while keeping unprovisioned memory reads side-effect-free, recovers cleanly on crash without touching pre-existing memory databases on doc-only imports, and applies macOS machine-backup exclusion to `memory.sqlite3`/`-wal`/`-shm` before `erase::rebuild`. Follow-ups filed under epic `#1546`: `#3701` (preserve unresolved PG `Wrapped` descriptors and AD v2 mirrors in embedded schema v3 across `PG -> Embedded -> PG`) and `#3702` (stream PG archive capture/import without buffering `Vec<ArchiveItem>`) | Upholds §6.2 ("keys never touch a temporary file"), D83 cryptographic erasure, D87 machine-backup exclusion, and D214 migration safety |
| 6.2, 8 | Embedded `memory.sqlite3` (v2) dropped unresolved PostgreSQL `Wrapped` key descriptors, `aad: 2`, and `recordMirror`/`versionMirror` blobs on `PG -> Embedded` with a missing epoch, and embedded `store-restore` refused `Wrapped` descriptors under `memoryKeys.kind = "keyfile"` | **#3701:** `memory.sqlite3` bumps to schema v3 (`pending_wrapped_records`, `pending_wrapped_versions`; D214 copy-before-migration from v1/v2, `has_table` fallback for unmigrated read-only snapshots, cleaned on `forget`/`erase`/`clear_memory` and carried in `MemoryStore::backup`). `store-backup` from an embedded space keeps `manifest.memoryKeys = { kind: "keyfile", storeId }` (preserving `space-archive.v1.json`) while re-exporting unresolved records with their original `Wrapped` key descriptor, `aad`, `recordMirror`, and `versionMirror` verbatim; `store-restore` accepts `Wrapped` entries in embedded archives across Embedded→Embedded (preserving verbatim `archiveDigest`, or unwrapping when `keys=<keyring>` is passed explicitly for a wrapped-only archive) and Embedded→PG (recovering once the epoch returns), and honors D83 destroyed markers from `memory.keys` for forgotten wrapped records in both directions whenever `keys=<memory.keys>` is supplied (or adopted locally on embedded; restoring with `keys=<keyring>` or Embedded→PG without `keys=` does not consult `memory.keys`, matching native PostgreSQL semantics). Older builds before #3701 fail closed on embedded archives carrying `Wrapped` entries with `STORE_RESTORE_INVALID` | Makes `PG -> Embedded (missing epoch) -> store-backup -> PG (epoch restored)` lossless and tamper-evident while keeping `space-archive.v1.json` frozen and D83 erasure intact |
| 6.1, 6.2 | PostgreSQL `PgSpaceSnapshot` materialized the entire space into `Vec<ArchiveItem>` and `HashMap<(String, u32), ContentHash>`, and `import_items_with_keys` collected `Vec<ArchiveItem>` / `prepared_*` payload buffers before opening the write transaction | Issue [#3702](https://github.com/lushly-dev/afd/issues/3702) (2026-12-01) pins `PgSpaceSnapshot` (`Send + !Sync`, savepoint-guarded per call, inheriting the 30 s session `idle_in_transaction_session_timeout`) to a live `REPEATABLE READ READ ONLY` transaction on a dedicated connection (`ROLLBACK` on drop) and streams `export`, `archive_digest`, `content_digest`, single-pass `digests`, and pre-commit verification (`archive_stream.rs`, `memory/archive_stream.rs`, `archive_bind.rs`) in bounded payload batches via PostgreSQL `NO SCROLL` cursors (`FETCH 64`, 32-item payload fetches, inline `ArchiveDigestHasher`/`ContentDigestHasher`, zero `Vec<ArchiveItem>` or plaintext-hash map buffering; in-memory state stays O(N) in lightweight sorted keys and lookup hashes only). `import_items_with_keys` (`archive.rs`, `memory/archive_import.rs`) acquires `head FOR UPDATE`, verifies all live epochs and emptiness, disables `idle_in_transaction_session_timeout` locally for the write transaction before reading `items`, feeds bounded 32-item batches across a `spawn_blocking`-safe `SyncToAsyncChannel` into the single write transaction, stages pending memory rows directly in PostgreSQL and binds them in place when `MemoryKey` arrives (retaining O(1) decrypted memory keys/tokens in memory and O(N) lightweight per-record/doc validation metadata only), verifies change-log density via `StreamChangeTracker`, and rolls back atomically on any mid-stream error (`tests/it/archive_streaming.rs`) | Bounds PostgreSQL backup, digest, and restore payload memory per batch on large spaces without relaxing MVCC snapshot consistency, atomic rollback, or cross-backend digest parity |

## Amendments from step 8

Step 8 ([#3316](https://github.com/lushly-dev/afd/issues/3316), 2026-12-03, delivered across stacked PRs [#3742](https://github.com/lushly-dev/afd/pull/3742), [#3994](https://github.com/lushly-dev/afd/pull/3994), [#4000](https://github.com/lushly-dev/afd/pull/4000), [#4013](https://github.com/lushly-dev/afd/pull/4013), and this PR) adds the background epoch-rotation and post-window destruction scheduler to `umbel serve`, the three CLI-only/operator-only keyring commands (`store-rekey`, `store-root-rotate`, `store-keyring-verify`), `#3756` `@state` lookup-key rotation and retention-gated retirement in `store-root-rotate`, deterministic `PgClock` / delayed-destruction `TestKeyService` support in `umbel-store-postgres`, the end-to-end erasure-horizon suites (`store-postgres/tests/it/erasure_horizon*.rs`), and the host keyring-operations suites (`tests/it/keyring_ops*.rs`).

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.7, 5.6 | Background epoch rotation scheduler unspecified in `umbel serve` | `Host::start_rotation_scheduler[_with]` (`src/backends/scheduler.rs`) runs off request paths behind `check_backends_at_start`, acquires its own shared-deployment serving lease in `shared` mode, uses `RotationLease::try_acquire` per space and `@state`, and drains concurrently with HTTP/person-page/metrics servers under one shared `GRACE` deadline | Keeps epoch rotation and post-`recovery_days` key destruction off request paths, gated on shared-deployment admission, and interruptible on shutdown |
| 4.7, 5.3, 7.1 | `store-rekey` flag details, shared host-key restart, and HTTP bearer reload unspecified | `store-rekey` (CLI-only, operator-only, direct CLI open without initializing `state/`, `loam-os` `LOCAL`) enforces backend certification (`Space` for spaces, `Full` for `@state`), requires explicit UTC RFC 3339 `destroyBefore` with `CONFIRMATION_REQUIRED` preview before `confirmDestroy=true`, rotates both 32-byte and extended `host:*` logical units across `files` and `postgres` keyrings, executes a two-phase `HostKeyBootstrapLock` transition on `@state` (`host-keys:sealed` with `pending_rotated_keys` / `superseded_receipts`) so restarted shared and migrated hosts seal cleanly, and publishes `(http.token, http.token.generation)` under `state-move.lock` and `.rekey.lock` for live reload on handle-pinned mode-`none` HTTP listeners (`OwnedFd` on Unix, `FILE_LIST_DIRECTORY` non-deletable handle on Windows) | Makes on-demand rotation, early destruction, and host-key rotation crash-safe, authority-bound, and zero-downtime for mode-`none` bearer tokens |
| 4.7, 5.3, 7.1, 7.2 | `store-root-rotate` only rewrapped long-lived keys; `store-keyring-verify` format details unspecified | `store-root-rotate` (CLI-only, operator-only, direct CLI open like `store-keyring-verify` since #6277, so not journaled in a shared deployment and refused during a `store-move --state`, `loam-os` `LOCAL`) rotates the key-service root key under keyring admin credentials, rewraps all `long_lived_keys` without resetting `state_lookup_prev.updated_at`, clears `last_verified_at`, destroys the old root, and coordinates `#3756` `@state` lookup-key lifecycle (retiring expired `state_lookup_prev` after `DEFAULT_STATE_LOOKUP_RETENTION_MS`, then rotating `state_lookup` -> `state_lookup_prev` under the new root so zero `@state` lookup keys remain under the old root). `store-keyring-verify` (`from=<path>`) validates `pg_dump` plain SQL (schema v2 `state_binding` aware), restored PostgreSQL `.toml` clusters (refusing live `system_identifier`), and separate `files` copies (refusing live/hard-linked files), checking all declared space and `@state` live epochs with constant-time key parity and conditional `record_backup_verified_if_current` | Completes the `#3756` `@state` lookup-key rotation contract under root rotation and proves keyring backups are independently restorable and untampered |
| 4.7, 8.2, 9, 11 | Standalone `store-postgres/tests/erasure_horizon.rs`; clock/deletion-delay seam for erasure-horizon proof | `umbel-store-postgres` adds `PgClock` (`SystemClock`, `FixedClock`, `testkit`-gated `TestClock`) and `TestKeyService::with_clock_and_delay`. `store-postgres/tests/it/erasure_horizon*.rs` and `tests/it/keyring_ops*.rs` run inside each crate's single `tests/it/main.rs` binary (`#1774`) and are wired into `.github/workflows/umbel.yml` (`backends`) and `scripts/affected/suites.generated.mjs` | Proves the erasure horizon deterministically without wall-clock sleeps and matches `#1774`'s single integration test binary |

## Amendments from the owner's decisions of 2026-12-02

The owner answered three questions raised by steps 7 to 9 ([#3319](https://github.com/lushly-dev/afd/issues/3319),
[#3316](https://github.com/lushly-dev/afd/issues/3316), [#3317](https://github.com/lushly-dev/afd/issues/3317)) on
2026-12-02, each as recommended.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 8.2 | The threats did not say whether the database's administrators and schema owner are inside the integrity boundary for plain bookkeeping, so reviews of steps 7 and 8 kept asking for defences against triggers, suppressed deletes and hand-edited move and keyring rows | **D238.** They are outside it for plain bookkeeping and statement behaviour; confidentiality, erasure, the seals' tamper evidence and the `mac` checks at open and switch (D144) still hold against them, and the runtime role, crashes and races are defended in full (8.2, "Who is trusted with the database") | Someone with those powers can already destroy or corrupt every row; defending each bookkeeping path against them added work without adding protection |
| 4.9, 4.12, 8.2 | "Not across partitions" for memory term sharing | **D239.** One recall's query links its reader's readable partitions, by lookup value, to whoever sees the statements; listed in 4.12 and the residual leaks | Hiding it needs a much costlier query scheme, and it links only partitions the reader can already read |
| Phase 5 | Events of version 3 written before #3296's fix read as their writer's (D233) | Unchanged, as [#3569](https://github.com/lushly-dev/afd/pull/3569) built it: the owner confirmed on 2026-12-02 that an old version 3 plugin event whose access is exactly `space`, a genuinely shared one included, reads as its writer's, in local workspaces too. [#3614](https://github.com/lushly-dev/afd/pull/3614)'s broader rule (every plugin event of versions 1 to 3) was closed as superseded by #3569 | Checking each old event against its records would only bring back who can see history |

## Amendments from step 10

Step 10 ([#3318](https://github.com/lushly-dev/afd/issues/3318), 2026-12-02) makes `source = "store"` act (5.8, D146). The
approach is [on the issue](https://github.com/lushly-dev/afd/issues/3318#issuecomment-7333564878), and the owner answered
its two questions on 2026-12-02.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 5.8, 7.1 | "The `content` and `content_write` grants answer `PLUGIN_GRANT_UNAVAILABLE` for one" store-held collection, with no word on how `sources-import` and `sources-export` reach its folder | **The operator's exception (owner, 2026-12-02).** A store-held collection's files answer `PLUGIN_GRANT_UNAVAILABLE` through `content` and `content_write` (`content_list`, `content_read`, `content_replace`) to every caller but the operator at the command line (`access::is_operator`: the CLI's seal, transport `cli`, authentication `process`). `content_collections` still lists the collection, now with its `source`. | `sources-import` and `sources-export` are CLI-only and operator-only, and are the only commands that must reach the folder. Keying the exception on the caller, not on command names, keeps plugin names out of the host and adds no grant kind (7.1). Nothing else gets through: `sources-sync` refuses a store-held collection itself, `knowledge` never reads or writes its files, and opening refuses (`WORKSPACE_CONFIG_INVALID`) any other collection of any space whose root overlaps a store-held root, and a store-held root that overlaps a space's `packs` directory (plugins' pack overrides, which `pack_read` serves), as written or as resolved through symbolic links whether or not the folder exists yet, so no other grant reaches the same files. A store-held collection cannot be the person's own (`own = true` is refused): its file is not a document's source, so the own-file check of a `doc_put` or an own mark never reads its folder and never finds it equal |
| 5.8 | How a plugin learns a collection is store-held: not said | `umbel_sdk::store::CollectionInfo` gains `source` (`files` when absent), filled by the host. The WIT `collection-info` record is unchanged, so protocol 1 holds; a component cannot reach a store-held collection's files anyway | The two compiled plugins that need it read it; components do not |
| 5.8 | `sources-export` "writes the collection's documents to a folder" | **To the collection's `root` only, in this step (owner, 2026-12-02).** Another folder would need the host to reach files outside a collection's root, which no grant does | The content grants are confined to collection roots (phase 2, 3.3) |
| 5.8 | Exported files "carry their revision in a sidecar `.umbel-export.json`" | The sidecar, at the root, is `{ "version": 1, "space", "collection", "documents": { "<path>": { "id", "rev", "contentHash" } } }`, written whole and last by `sources-import` (for each file it wrote or found equal to its document) and `sources-export` (for every document). No sync reads it as a document (a hidden path never is one), and `content_replace` admits its name at the root of a store-held markdown collection only. Its size is bounded apart from the collection's `max_file_bytes`, at 32 MiB: an entry is its path and id plus about 145 bytes of revision, hash and layout, so about 150 000 files of short paths fit, and fewer of long ones (100 000 files whose paths and ids are each over 120 bytes do not). A sidecar past the bound fails to save after the call's writes; the next import then refuses the documents it wrote as changed, and the next export finds their files equal, so nothing is lost unasked. It carries no time: the plugin holds no `clock` grant, and the revisions say what is needed. The JSON Schema `schemas/umbel-export.v1.json` the approach named is not added: the shape is this row and `store_held.rs`, and only the plugin reads it | The fewest new surfaces |
| 5.8 | `sources-import` writes "with origin `import`" | With origin `document-derived`, as a sync does | The envelope's `origin` enum has no `import`; adding one changes the store's provenance contract, which step 2 holds. The command and the sidecar say it was an import |
| 5.8, 7.4 | An import "refuses to overwrite a document changed since the folder's last import or export unless `--force` names it" | An import writes each other file and leaves those documents as they are: a success whose `refused` lists their paths, with the warning `SOURCES_IMPORT_CHANGED` (details `paths`). `force` names paths to overwrite. Each write is compare-and-set on the revision just read (`Expect::Rev` for replacement, `Expect::Absent` for creation), never retried: a lost race (including an access- or sensitivity-only change with identical bytes) is skipped as `SOURCE_CONFLICT`. A document deleted since then (the sidecar records the path, the store has no document) is changed in the same way, so an import does not bring it back unless `force` names it. An import removes no document, whether its file is missing or no longer reads as one (`SOURCE_UNREADABLE`, `ACCESS_INVALID` and the like are skips only). It keeps no per-file sync state: every file is read and compared with its document, bytes and the access and sensitivity it decides, so a file put back with its old size and time, or a tightened `.umbel-access.toml`, still imports. So a call past its `limit` or the per-call bytes answers `remaining` with `stoppedAfter`, and the next call passes it as `after` to continue | The person decides per file, and one changed document does not block the rest. A store-held collection's documents are the source, so nothing in the folder deletes one. The store moves on its own and an export rewrites the folder, so a remembered stat or hash would hide a deliberate edit |
| 5.8, 7.4 | An export overwrites the folder | An export writes each document whose file is missing, already equal, or unchanged since the folder last agreed (its hash is the sidecar's). A file edited since then is left, listed in `refused` with the warning `SOURCES_EXPORT_CHANGED` (details `paths`), unless `force` names it; each write is compare-and-set on the file's hash just read. A file whose document is gone (recorded in the sidecar, no document) is left, listed in `gone` with the warning `SOURCES_EXPORT_GONE`, and its entry kept. A document at a reserved name (`.umbel-access.toml`, the sidecar, `index.md`, `log.md`) or one the folder cannot hold is listed under `skipped` (`SOURCES_PATH_RESERVED`, `SOURCES_PATH_UNWRITABLE`) with the warning `SOURCES_EXPORT_SKIPPED`, and the rest still written; a file it cannot read (a path the folder refuses, or one past `max_file_bytes`) is skipped the same way. A sidecar that does not read is written anew with the warning `SOURCES_SIDECAR_REPLACED`. An export keeps its reads within the host's 64 MiB a call, counting each read at the most the host may charge for it, the sidecar at its 32 MiB bound and each file at `max_file_bytes`, since a file's size can change between the host's look and its read: before a file that might not fit it saves the sidecar, answers `remaining` with `stoppedAfter` (a document id) and the warning `SOURCES_REMAINING`, and the next call passes it as `after`. Only the call that finishes reports `gone` | An export must not lose a person's edit unasked, nor delete a file |
| 7.4 | `SOURCES_STORE_HELD` only | Also `SOURCES_NOT_STORE_HELD` (import or export of a collection read from its files; not retryable), `SOURCES_SIDECAR_INVALID` (the sidecar does not read, or names another space or collection; not retryable; suggestion: export again or remove it), and the warning `SOURCES_IMPORT_CHANGED`. `sources-status` refuses a store-held collection with `SOURCES_STORE_HELD` too; a sync or status of a whole space leaves store-held collections out, and when every collection is store-held it succeeds with none (so `knowledge-refresh` still indexes such a space). `SOURCES_STORE_HELD` carries the details `command: "sources-import"` | What the commands answer |
| 5.8 | The `knowledge` proposal apply "writes the document under compare-and-set on its revision and hash" | It checks the proposal against the document (not the file) and writes it once under compare-and-set on the revision checked (`Expect::Rev`, added in [#3776](https://github.com/lushly-dev/afd/issues/3776) for both `knowledge` proposal apply and `sources-import`); any document change meanwhile (including an access- or sensitivity-only change with identical bytes) fails the apply (`PROPOSAL_CONFLICT`) with no retry. An auto-applied deprecation skips its file check for a store-held collection. File collections are unchanged | The document is the source; a retry would overwrite a concurrent change, and revision-based CAS protects metadata and access as well as bytes |
| 5.8 | The `sources` plugin held no `content_write` | It declares `content_write` with `required = false`: an operator who imports or exports a store-held collection allows it for that collection; sync is unaffected without it | A required grant would make every deployment of `sources` add an allow list |

## Amendments from step 7

Step 7 ([#3319](https://github.com/lushly-dev/afd/issues/3319), 2026-12-03, [D240](../../decisions.md)) consolidates embedded move-target and retirement state into one authoritative atomic file, `state/spaces/<space>/move.json`, replacing `moved.json` and the replicated SQLite `meta.move_retired` / `meta.move_record` copies while keeping PostgreSQL unchanged.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 2.3, 3.1, 6.3, 6.4, 8.2, 9 | Embedded move and retirement state was replicated across `store.sqlite3` (`meta.move_retired`, `meta.move_record`), `memory.sqlite3` (`meta.move_retired`), and `state/spaces/<space>/moved.json`; step 2's amendment required multi-copy reconciliation and SQLite probes across both databases | **D240: Single authoritative `state/spaces/<space>/move.json` (mode `0600`, inside `0700` `space_dir`).** Replaces `moved.json` and removes SQLite `meta.move_retired` and `meta.move_record` copies, multi-copy reconciliation, and `immutable=1` / WAL-without-SHM SQLite probes; SQLite keeps `meta.store_id` (immutable per incarnation), `meta.import_in_progress` (step 6), and active-source `meta.move_frozen` (mirrored in `frozen.json`; `move.json` `retiring`/`retired` strictly overrides freeze, pre-switch targets cannot be frozen, and a `switched` live target may be frozen for a later move). **Unshipped cutover and fail-closed legacy detection:** Phase 6 has not shipped, so mixed pre-D240 and D240 binaries running concurrently on one workspace are unsupported; any stray legacy `moved.json` file or SQLite `meta.move_retired`/`meta.move_record` row encountered by a D240 binary fails closed (`STORE_CORRUPT`) rather than treating the space as active. **File states** (`version: 1`): *(absent)* = ordinary active or empty space; `copying` = pre-switch move target receiving archive and keys (`moveId`, `storeId` `mv:<moveId>:<rand>`, optional `memoryStoreId` stamped under exclusive `move.lock` during target import when `memory.sqlite3` is created, signed `moveRecord` with `state = "copying"`); `verified` = pre-switch move target verified (`moveRecord.state = "verified"`); `switched` = live served target (`moveRecord.state` in `{"switched", "retired"}` — stays `state: "switched"` in `move.json` when the source finishes retiring and `moveRecord` transitions to `"retired"`); `aborted` = pre-retire aborted move target (`moveRecord.state = "aborted"`); `retiring` = step 1 durable retirement mark (`moveId`, `targetBackend`, `retiredAt`, optional `storeId`/`memoryStoreId`, optional `aborted: true`, and `moveRecord`); `retired` = completed retirement (keys, databases, index, and `frozen.json` deleted). **Mandatory signed `moveRecord` (D144, D238):** every target state (`copying`, `verified`, `switched`, `aborted`) and every `store-move`-driven retirement — both source retirements (`moveRecord.state` in `{"switched", "retired"}`, `aborted: false`) and aborted-target retirements (`moveRecord.state = "aborted"`, `aborted: true`) — MUST carry the signed `store-move.v1` `moveRecord` bound to `moveId`, `space`, source/target `storeId` (section 2.3's `from.storeId`/`to.storeId`), `targetBackend`, and disposition, preserved through `retired` and verified before supersession; `memoryStoreId` is NOT part of section 2.3's signed `moveRecord` and is plain D238 bookkeeping binding `move.json` to `memory.sqlite3` (so later memory provisioning on a `switched` space never requires re-signing `moveRecord`, and `retiring` step 1 captures `memory.sqlite3`'s live `meta.store_id` if not already stamped). Only standalone `StoreAdmin::retire` (non-move administrative / conformance retirement) may omit `moveRecord` (plain bookkeeping under D238, still bound by `storeId`/`memoryStoreId`). Every `moveRecord` present in `move.json` is authenticated by `mac` under the keyring's `attest` key before any read, write, transition, roll-forward, supersede, or key destruction (failing closed when the verifier is absent or verification fails; a handle may cache its last verified `move.json` bytes under shared `move.lock` to avoid redundant HMACs on unchanged hot-path reads). **Commit protocol and durability barrier:** every `move.json` mutation holds exclusive `move.lock` (bounded retry/backoff up to `store.lock_timeout_ms`, returning retryable `Busy` on contention; canonical lock order `move.lock -> ConnectionLimit -> SQLite`, D204; `move.lock` and `handle.lock` are NEVER unlinked while `space_dir` exists, and section 9 exit point 3 retains `move.json`, `move.lock`, `handle.lock`, `events.jsonl`, and `cursors/`), writes a private temp file (`.move.json.<pid>.<rand>.tmp`, `create_new`, mode `0600`), calls `sync_all` (`fsync` / macOS `F_FULLFSYNC` / Windows `FlushFileBuffers`) on the temp file, and publishes it atomically: on POSIX, `fs::rename` followed by `sync_all` on `space_dir`; on Windows, a direct `umbel-windows` Win32 `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)` call (NOT `std::fs::rename`), with bounded retry on transient `ERROR_SHARING_VIOLATION` / `ERROR_ACCESS_DENIED` (antivirus/indexers) while holding exclusive `move.lock` (no Umbel reader pins `move.json` because every reader closes it before releasing shared `move.lock`), cleaning up the temp file on failure. **Post-rename observer durability barrier:** before ANY irreversible action or recovery step acts on an observed `move.json` transition (serving a `switched` space on open, retiring a peer, destroying keys during `retiring`/`aborted` roll-forward, thawing a source, or superseding a `retired` tombstone), the observer establishes durability under `move.lock` (`sync_all` on `space_dir` on POSIX; `FlushFileBuffers` on a write-access non-mutating handle to `move.json` on Windows) so a prior writer dying between rename and flush can never lose the transition on power loss after a later step commits. Both initial `retire` and every `retiring`/`aborted` roll-forward acquire exclusive `handle.lock` (under exclusive `move.lock`) before step 1 and across step 3, and close all SQLite connections before unlinking files. **`storeId`, `memoryStoreId`, and handle binding:** move targets stamp `meta.store_id = "mv:<moveId>:<rand>"` (matching `moveRecord.to.storeId`). If `move.json` is absent while `store.sqlite3` carries an `mv:` `meta.store_id`, every gate check fails closed (`STORE_CORRUPT`). In `copying`/`verified`/`switched`/`aborted`, any existing `store.sqlite3` with a `meta` table must match `move.json.storeId` and, when `memoryStoreId` is stamped, any existing `memory.sqlite3` with a `meta` table must match `move.json.memoryStoreId` (`STORE_CORRUPT` otherwise). In `retiring`, `move.json` records `storeId` (`store.sqlite3`, if provisioned) and `memoryStoreId` (`memory.sqlite3`, if provisioned); roll-forward refuses (`STORE_CORRUPT`) to destroy keys or unlink any surviving database whose `meta.store_id` disagrees (or any provisioned DB beside a `retiring` file that recorded none), while removing a disposable schema-less `memory.sqlite3` placeholder (`user_version == 0` with zero user objects); in `retired`, any surviving live database or keyfile fails closed (`STORE_CORRUPT`). Every open handle (`SqliteStore`, `SqliteMemoryStore`, `TantivyIndex`) records its open-time `SpaceBinding (move_id: Option<String>, store_db_id, memory_db_id)`: `move_id` is NEVER a wildcard (any change — absent → present, `mv-1` → `mv-2`, or present → absent — answers `SPACE_MOVED`), while `store_db_id` or `memory_db_id` going `None → Some(id)` while `move_id` is unchanged is first-provision adoption (so opening a document handle before the first memory write continues working cleanly), and `Some(a) → Some(b)` or `Some(a) → None` (checked against the on-disk path) answers `SPACE_MOVED`, fencing already-open memory-only and index handles even after retire + re-provision. **Crash at every step:** *(1) Before rename:* old `move.json` (or absence) is intact; orphan `.move.json.*.tmp` is ignored by readers and cleaned on next exclusive write or step 3. *(2) `prepare`:* runs Steps 0, A, and B under one uninterrupted exclusive `move.lock` (+ `handle.lock` when Step 0 unlinks). `is_space_empty` refuses any directory holding `store/memory.keys` (preserving an initialized empty `memory.sqlite3` + `memory.keys` pair), any live rows, or non-empty index; when `move.json` is absent, Step 0 removes only zero-data `store.sqlite3`, disposable schema-less `memory.sqlite3` placeholders (`user_version == 0`, zero user objects), and empty `index/` (a crash leaves a clean unprovisioned empty directory). Step A atomically writes `move.json` (`copying`) with signed `moveRecord` (re-provisioning a `retired` space for a distinct `moveId'` authenticates any outgoing `moveRecord` first and replaces `move.json` in one atomic rename; same-`moveId` re-provision is always refused with `SPACE_MOVED`, and a retry move from the same source cannot freeze and call `prepare` until the source has thawed from any earlier aborted move). A crash between Step A and Step B (`store.sqlite3` init with `meta.store_id = move.json.storeId`) blocks ordinary access immediately, lets idempotent `prepare` retry (after unconditional `moveRecord` MAC verification) finish Step B, and lets `abort` retire cleanly. *(3) Target `import`:* SQLite `meta.import_in_progress` governs multi-DB crash rollback and blocks forward CAS; importing `memory.sqlite3` stamps `memoryStoreId` in `move.json` under exclusive `move.lock`. *(4) CAS (`copying -> verified`, `copying/verified -> aborted`, `verified -> switched`, `switched -> retired` in `moveRecord`):* one atomic durable rename under exclusive `move.lock` leaves strictly old or new state. *(5) Abort and `retire`:* pre-check failures (pinned `handle.lock`, `expected_store_id` mismatch, symlink, tampered `moveRecord`, or delayed `aborted: true` against a `switched` target) mutate nothing; the source is thawed ONLY AFTER the target's `move.json` is durably `retired` (keys destroyed and durability barrier passed); every open, doctor pass, and `resume_embedded_retire` rolls BOTH `aborted` (`aborted -> retiring { aborted: true } -> steps 2–4 -> retired { aborted: true }`) and `retiring` forward to `retired` under exclusive `move.lock` + `handle.lock`, answering `SPACE_MOVED` on every handle until then. **Section 6.4, D214 `workspace-backup`, and `store-restore`:** section 6.4 (`store-move --state`), under the workspace lock, verifies no space is frozen on any backend, acquires each space's exclusive `move.lock` + `handle.lock`, rolls forward any `retiring`/`aborted` space first, rechecks under the space's exclusive `move.lock` that no freeze is active on any backend (so an aborted target's `retired` tombstone is never discarded while its source still needs proof to thaw), refuses any non-`retired` `move.json` (`copying`, `verified`, `switched`) or surviving local store files, and deletes `move.json` only when `state = "retired"` (authenticated). `workspace-backup` holds each embedded space's `move.lock` shared across BOTH its SQLite backup cut AND copying `move.json`/`frozen.json` (failing the backup with retryable `SPACE_MOVING`/`Busy` if any space is in a transitioning state `copying`/`verified`/`aborted`/`retiring`), so a backup can never pair a live database with a later retirement mark. `store-restore` treats any existing `move.json` as occupied (with a suggestion pointing to `store-move` for a `retired` tombstone). **How section 8.2's "retired mark read inside every transaction" still holds:** every embedded document, memory, lexical-index, snapshot, direct-constructor, emptiness-check, and `StoreAdmin` operation acquires `move.lock` shared (or exclusive for move-state mutations), holds it across the **entire** SQLite transaction or Tantivy call, and reads/authenticates `move.json` and checks `SpaceBinding` before touching SQLite or Tantivy (an unprovisioned `MemoryStore` read when `memory.sqlite3` is absent takes any existing `move.lock` shared without creating files, retries once if `move.lock` appeared concurrently, reads `move.json`, and touches no SQLite DB). Because `retire` takes `move.lock` exclusive before Step 1's rename, no in-flight transaction can commit after `retiring` is published, and every subsequent call on any handle — including already-open handles whose SQLite inode was unlinked on Unix — reads `move.json` under shared `move.lock` and answers `SPACE_MOVED` | Eliminates multi-copy crash/supersede states, multi-copy MAC reconciliation, `immutable=1` / WAL-without-SHM SQLite probing, and per-operation `memory.sqlite3` opens on document hot paths while preserving every §6.3, §6.4, §8.2, D73, D144, D204, D214, and D238 invariant |

## Amendments from step 9

Step 9 ([#3317](https://github.com/lushly-dev/afd/issues/3317), D235) shipped across three stacked PRs: PR 1 ([#3756](https://github.com/lushly-dev/afd/pull/3756)), PR 2 ([#3986](https://github.com/lushly-dev/afd/pull/3986)), and PR 3.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.7, 4.12, 5.1–5.5 | PostgreSQL had no `umbel_store::state` implementation; `umbel_keyring` was schema v1 (six tables) | `store-postgres/src/state/` implements all eight `umbel_store::state` traits plus `PgStateKeyAdmin` and `PgDeploymentRegistry` across 14 `@state` tables (13 epoch-bearing with canonical mirrors, forced per-command RLS, `StateClockMode::Database`). `umbel_keyring` advances to **schema v3** (`KEYRING_SCHEMA_VERSION = 3`, upgrading v1/v2 in place via `migrate_keyring`): v2 adds `state_binding` with runtime grants `SELECT, INSERT, UPDATE (fence_seq, fence_nonce, bound_at)` and per-physical-connection authority fencing (`AuthorityPinnedConn` and `PgConnectionManager`); v3 adds forced-RLS `move_reservations` with **zero** direct runtime table privileges (`REVOKE ALL` from `PUBLIC` and `runtime_role`), exposing only narrowly scoped `SECURITY DEFINER` state-machine functions (`move_status`, `move_verification_status`, `move_check_open`, `move_check_sealed`, `move_reserve`, `move_seal`, `move_mark_cleaning`, `move_release_open`, `move_release_sealed`) owned by keyring admin with `SET search_path = pg_catalog, pg_temp` that redact `attempt_token` from reads and enforce forward-only `absent -> open -> sealed -> cleaning` transitions. | Least-privilege runtime enforcement at the database layer prevents a compromised runtime role from reading `attempt_token`, deleting or unsealing a `sealed:`/`cleaning:` reservation, or reserving a move while `host:*` keys exist. |
| 3.3, 4.10 | PostgreSQL certification ran `Space` scope (30 groups, 215 cases) | `store-postgres/tests/it/conformance.rs` and `umbel`'s `store-certify` run `Full` scope (38 groups, 249 cases, 0 failures, 0 skips) plus live `StateClockMode::Database` scratch checks and durable `umbel_meta.certify_scratch` crash recovery before signing `scope = "full"`. | Completes D235's planned `Space` -> `Full` upgrade while ensuring interrupted certifications never leak scratch schemas or keys. |
| 5.1, 5.6, 6.4, 7.2 | Host state lived in local SQLite/files | `deployment.instances = "shared"` checks `check_local_state_empty` and `StartupKeyLoadFence` before loading/creating `host:*` keys, binds `deployment_config_digest` over config, verified DB identities, gateway JWKS fingerprints, and plugin artifacts, and drains `ActiveDispatches` before deregistering leases. Direct CLI bootstrap runs `store-init`, `store-certify`, `store-move`, `store-move-abort`, and `store-rebind` outside a sealed `Host`. `store-move --state --to <backend>` pins one `AuthorityPinnedConn` across copy/verification/receipt commit, seals `host:*` keys before committing `move-receipt:<id>`, verifies `@state` authority on `inspect_state_move_ownership` before ever removing `state/state-move.json`, writes `state/state-moved.json` before releasing reservations, and pairs with `store-move-abort --state` for pre-seal rollback and `store-rebind --state` for DR failover recovery. | Prevents split-brain, stale-primary marker deletion, and mid-migration or post-deregistration writes while providing crash-safe migration and failover recovery. |

## Amendments from step 11

Step 11 ([#3320](https://github.com/lushly-dev/afd/issues/3320), 2026-12-04, [D242](../../decisions.md), [D243](../../decisions.md)) delivers the phase 6 backends exit (`first-party/tests/it/exit_backends/`), wires it into `umbel.yml`'s `backends` job, and records the two owner decisions of 2026-12-04 for section 5.3 and section 9.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 5.3 | Each journaled command ran its own PostgreSQL transaction acquiring `<state>.head` once per entry | **D242 (owner decision, 2026-12-04): journal group commit.** Concurrent commands on one host instance targeting the same space (or space-less stream) may share one PostgreSQL write transaction and one `<state>.head FOR NO KEY UPDATE` lock (up to 64 entries per batch, bulk-inserting both sealed `events` and `journal` rows via target 16 MiB `unnest` chunks — emitting any single oversized row in its own 1-row chunk — with one `event_heads` upsert and one `head` update), provided: sequences stay dense and strictly in commit order with per-item sequence/space validation; each journal entry and its projected event commit atomically with no `projection.pending`; a lone caller sees zero added delay, each drainer executes at most one batch before handing leadership to the next waiter (starvation-free), and queued waiters honor `lock_timeout_ms` with atomic cancellation before claim (`StateError::Timeout`); the transaction enforces at least `synchronous_commit = local` (preserving stronger server settings) and commits durably before `Ok(seq)` returns; and per-item validation failures (`Invalid`/`Corrupt`) or callback/projection panics (`StateError::Failed` carrying the panic payload) are isolated per item without aborting valid siblings. Non-journal state writes acquire `<state>.head FOR KEY SHARE` so they do not serialize behind `FOR NO KEY UPDATE` journal appends while still blocking `FOR UPDATE` epoch switches/destructions. Built in `store-postgres/src/state/events_batch.rs`; tests in `store-postgres/tests/it/event_batching.rs` | Amortizes `<state>.head` lock contention and commit round trips under burst concurrency (exit point 5's 64-caller workload) without splitting journal heads per space or relaxing atomicity or durability |
| 5.3, 9 | Exit point 5 did not specify the Rust build profile for the `>= 300` journaled commands/s floor | **D243 (owner decision, 2026-12-04): measured in `--release` on the CI runner.** `.github/workflows/umbel.yml`'s `backends` job (and its synced entry in `scripts/affected/suites.generated.mjs`) runs `cargo test --locked --release --no-fail-fast -p umbel-first-party --features store-postgres --test it -- exit_backends:: --test-threads=1 --nocapture`, isolating the burst from parallel exit tests, building and spawning the release `umbel-first-party` binary, asserting `>= 300.0` journaled commands/s across 64 persistent-TLS callers over two `instances = "shared"` servers behind phase 5's balancer (sending space-less `plugin-list` reads — the best case for D242 group commit), and printing `UMBEL_EXIT_BACKENDS_THROUGHPUT` (measured 782.5–817.4 cmd/s isolated on macOS / PostgreSQL 17.11 release; CI Linux PG 16/18/19 logs record the runner figure) **Amended by the owner on 2026-12-05: best of three bursts.** The test runs three timed 1,280-call bursts over the same 64 warmed connections, prints `UMBEL_EXIT_BACKENDS_THROUGHPUT` for each (`burst=n/3`), and asserts `>= 300.0` on the best one. The first seven single-burst CI figures (release, Linux) varied about twofold on one runner type: PostgreSQL 16 288.1, PostgreSQL 18 385.3 / 390.3 / 585.0, PostgreSQL 19 305.4 / 482.4 / 519.6 cmd/s, so one burst put a runner's speed, not Umbel's, on the gate. **Amended by the owner on 2026-12-06 ([#4390](https://github.com/lushly-dev/afd/issues/4390)): a 200 cmd/s CI floor, 300 the target.** Shared CI runners measure identical code at about 280 to 590 cmd/s, so the test fails only when the best burst is under 200 and prints a GitHub Actions `::warning` whenever it is below 300. Before [#4370](https://github.com/lushly-dev/afd/pull/4370) the bursts declined to 193, the kind of slowdown the floor still catches. **Amended by the owner on 2026-12-10 ([#4476](https://github.com/lushly-dev/afd/issues/4476)): the floor applies on Linux only.** The shared macOS runners measured best bursts of about 140 to 195 cmd/s on the same code, usually below the 200 floor that every Linux figure cleared; other platforms still run the bursts and their checks and print the figures, but judge no throughput. | Production servers run release builds; debug builds spend most request time in unoptimized AEAD, TLS, and SQL serialization, and `--test-threads=1` keeps the throughput figure reproducible under CI load |
| 5.3 | Rate-limit counters committed with the server's `synchronous_commit` | **D244 (owner decision, 2026-12-06): rate-limit writes do not wait for the flush.** `limit_hits` admissions and `limit_bytes` samples set `synchronous_commit = off` for their own transaction, in the setup query they already run; the journal keeps at least `local` (D242) and every other state write the server's setting. Each rate-limit transaction also reads a server start marker (`pg_postmaster_start_time()` with `pg_stat_archiver.stats_reset`) and takes verified window caches scoped to it, because crash recovery can reuse the transaction ids and `limit_delete_gen` values they trust; a new marker replaces both caches. Built in `store-postgres/src/state/limits_commit.rs` and `store-postgres/src/tx.rs`; tests in `store-postgres/tests/it/limits_async_commit.rs` | Both admissions of every request serialize on one per-key advisory lock across instances; holding it through a disk flush bounded exit point 5's throughput. A crash can now forget the counted calls not yet flushed (about three times `wal_writer_delay`), and a failover those not yet replicated, since these commits no longer wait for a synchronous standby, letting a caller briefly exceed its limit. Detecting a crash rests on crash recovery resetting `pg_stat_archiver.stats_reset`, which PostgreSQL does not document; `store-postgres/tests/it/limits_async_commit.rs` asserts it on every supported major (16, 18 and 19 on every pull request, 17 daily since [#4493](https://github.com/lushly-dev/afd/issues/4493)) |
| 9 | Named standalone files `first-party/tests/exit_backends.rs` and `first-party/tests/hosted_leaks.rs`, 34 conformance groups, and `moved.json` | Consolidated inside `first-party/tests/it/main.rs` (`#1774`): `first-party/tests/it/exit_backends/` (gated on `#[cfg(feature = "store-postgres")]`, 8 tests) and `first-party/tests/it/hosted_leaks/`. Exact CI coverage across the 7 exit points: **point 1** runs PG `store-certify` (38 groups, 250 cases then and 251 since [#4534](https://github.com/lushly-dev/afd/issues/4534), `Full` scope, D235) in `exit_backends::certified_and_diff`, while `umbel.yml`'s `knowledge` job runs `store-embedded/tests/it/conformance.rs` and stores/uploads the signed embedded certification report via `UMBEL_CERTIFICATION_OUT`; **point 2** runs first-party host parity cleanly and mid-rotation in `exit_backends::certified_and_diff` alongside `store-postgres/tests/it/differential.rs`'s 2,000-doc / 5,000-memory / 220-query eval gate in the same `backends` job; **point 3** exercises hosted sealed `v1.` cursors, `knowledge-open`/`knowledge-changes`/`memory-show` history, and D240's exact retained allowlist (`move.json`, `move.lock`, `handle.lock`, `events.jsonl`, derived event indices, `cursors/`); **point 5** `shared_leaks.rs` ports all non-legacy `hosted_leaks` modules (`differential`, `absent`, `oracle`, `traces`, usage) onto `instances = "shared"` PostgreSQL with store-held collections (CLI `sources-import` instead of disk `sources-sync`; `hosted_leaks::legacy` stays embedded-only); **point 6** uses `TestKeyService` and `TestClock` over PostgreSQL store APIs for deterministic time-travel across epoch + recovery + deletion delay; **point 7** runs `exit_backends::erasure_and_local`'s all-embedded smoke check plus `umbel.yml`'s `backends` job running `exit_hosted::` unchanged on the `--features store-postgres` release binary (alongside the `hosted` job on the default build). `umbel.yml`'s `backends` job runs on Linux PG 16, 18, and 19 (plus macOS PG 18 daily, and Linux PG 17 daily since [#4493](https://github.com/lushly-dev/afd/issues/4493)) | Matches the `#1774` single-binary layout, D235 (`Full` scope), D240 (`move.json`), D146 store-held collections, deterministic erasure time-travel, and PostgreSQL 19 GA added in earlier steps |

## Amendments from #4539 row 26

The owner decided on 2026-12-08 ([D251](../../decisions.md)) that section 4 row 26 of the
[store backends review](../../review-store-backends-2026-12-06.md) fails closed: a restore never writes memory it
cannot open. `MemoryKeyCoverage` (`store/src/archive/coverage.rs`) is the one rule that both importers and
`store-restore` call (D245).

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 6.2 | `store-restore` refused a live memory record with no key descriptor, but a direct `StoreAdmin::import` accepted it | `StoreAdmin::import` refuses it on both backends (`Invalid`, in `store-restore`'s words: "live memory record `<id>` has no descriptor in memory-keys.jsonl"), and so does a descriptor naming a record that is not live, or one record named twice | Row 26(a): one rule for every caller |
| 6.2; step 4e (2.2, 4.9, 6.2); step 6 (2.2, 6.2) | A `Wrapped` descriptor whose epoch was unavailable or destroyed, or a `Keyfile` descriptor without its key, imported as a pending row (PostgreSQL) or a `pending_wrapped_*` row (embedded), unreadable with a `MEMORY_KEYS_MISSING` or `KEYRING_EPOCH_MISSING` warning, and `PgSpaceAdmin::bind_pending_memory_keys` (or `store-restore --keys` over a non-empty PostgreSQL space) bound the keys afterwards | Both stores refuse it: no key file or bundle for a `Keyfile` record (`KeysMissing`), no entry for the record (`KeyAbsent`), an epoch missing or destroyed, or any `Wrapped` descriptor reaching embedded, which has no keyring (`EpochMissing`); the first failing record in id order decides. The host answers `MEMORY_KEYS_MISSING`, `MEMORY_KEY_ABSENT` and `KEYRING_EPOCH_MISSING` (with `details.epochs`) as refusals with a suggestion naming `keys=`, before anything is written. A D83 destroyed marker counts as key material. `bind_pending_memory_keys` and the restore-time bind are removed; a non-empty target is always refused. The result drops `unreadableMemory`, `missingEpochs`, `keysBound` and `keysErased` | Row 26(b): backups exclude keys (D82), so keys are supplied at restore time or the restore does not happen |
| 6.2; step 6 (6.2, 7.4) | A mixed archive (`Keyfile` and `Wrapped` descriptors) could restore in two passes: restore, then bind the rest | Refused when one `keys=` cannot supply both: into PostgreSQL the `Wrapped` records need the target keyring's epochs and the `Keyfile` records `keys=<memory.keys>`; into embedded such an archive is refused. Only the removed flow made these archives, and Umbel has no release, so none exist in the field | Accepted by the owner with D251 |
| 6.2; step 6 (6.2, 8) | An embedded archive could carry unresolved PostgreSQL `Wrapped` descriptors, restore them verbatim into embedded and back them up again (#3701) | Embedded→Embedded unwraps them only with `keys=<keyring>` for a wrapped-only archive and every epoch live; otherwise it is refused (`MEMORY_KEYS_MISSING` with no `keys=` or key file, `KEYRING_EPOCH_MISSING` otherwise). A restore no longer produces such a space | A store without a keyring cannot open them |
| 6.2 (D214 physical restore), `workspace-restore` | A physical or workspace backup holding memory restored without `memory.keys`, reporting `memoryKeys: "missing"` with a warning | Refused with `MEMORY_KEYS_MISSING` before any file is placed, its suggestion naming where to put `memory.keys` | The same rule for every restore |
| 6.2 | A restore that could not get every key still restored the documents and the readable memory | Nothing is restored, documents included; no option drops memory to restore the rest | Accepted by the owner with D251; a way to restore without memory would be a new decision |
| Conformance (`Hooks::carry_keys`) | The hook carried keys after `import` and bound pending rows | The hook runs before `import` on an empty target, and the target is reopened afterwards | An import without its keys is refused |
| 4.9, 6.2 | An embedded archive restored into PostgreSQL kept memory sealed with associated data version 1 and re-exported it with `aad: 1`; a move from embedded resealed it at version 2 | **D252 (owner decision, 2026-12-09):** `store-restore` into PostgreSQL reseals each live version 1 record whose key the embedded key file supplies at version 2, as a move does, keeping the content digest; records a PostgreSQL archive's wrapped keys bring stay verbatim. This supersedes, for `store-restore`, the 2.2, 4.9, 6.2 row above that re-exports restored embedded records with `aad: 1`; the store-level importer still accepts them | A restore and a move of the same data leave PostgreSQL holding it in the same form |

The pending-row code (PostgreSQL's staging, binding and counting of pending rows and `_pendingArchiveDigest`, the
embedded `pending_wrapped_*` tables and their recording) is no longer reached from production; the `testkit` import
`PgSpaceAdmin::import_allowing_pending` keeps its tests running until a follow-up removes it.

## Amendments from #4543 (conformance suite version 5)

Suite version 5 ([#4543](https://github.com/lushly-dev/afd/issues/4543), 2026-12-14, [D245](../../decisions.md),
[D249](../../decisions.md), [D250](../../decisions.md)) gathers the #4539 refusal tables, the task-input contract,
and behaviour coverage for optional/explicit store capabilities into one certification version, and removes trait
default bodies that meant "not supported". Under D249 and D250 this does not raise `STORE_TRAITS_VERSION`
(which stays at 5, raised independently by phase 7 step 1's envelope collapse under D259).

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 2.4, 3.3, 3.4, 4.11 | Conformance suite version 4 (`SUITE_VERSION = 4`, 38 groups: 30 space / 216 cases, 8 state / 35 cases, 251 total); #4539 settled rows ran outside certification (`run_settled`, `settled_store.rs`, `differential_archive.rs`) | Conformance suite **version 5** (`SUITE_VERSION = 5`), 38 groups: **30 space groups / 223 cases** and **8 `state_*` groups / 45 cases** (**268 cases** total, `Full` scope). Certification reports (`certification.v1.json`) require `suiteVersion: 5` and the new registry counts (`suite_matches`). Added cases: `lane` (row 15 derivation refusal), `standing` (`unmark_document_own_by` explicit principal, #3406), `graph` (row 17 summed-weight overflow), `index` (`indexed_docs`), `admin` (row 23 mark timestamps; `memory_change_traces` contract or `Unsupported` check), `archive` (refusal table covering rows 18–22, 24, #4700, 26(a) and 26(b)), `state_cursors` (row 12 legacy key validation), `state_usage` (row 10 duplicate skip), and `state_tasks` (rows 6–8 plus 4 `keeps_input` cases: input fields across two handles, one of two concurrent answers, handler barrier against cancel, answer refused past deadline on the store's clock under the lock; on a backend whose `keeps_input()` is `false`, each of the four names runs the same `claims_no_input` check, so its report passes them without proving any input behaviour) | Every shared deployment recertifies once for all new suite contracts together; backends that report `false` or `Unsupported` for an optional capability still certify by proving they claim nothing they lack |
| 3.1 | `TaskStore::keeps_input`, `StoreAdmin::memory_change_traces`, `MemoryStore`'s erase and erasure-outbox methods, `SearchIndex::indexed_docs`, and `DocumentStore::unmark_document_own_by` carried default bodies meaning "not supported" (or dropping `by`) | All of those default bodies are removed so every backend writes its answer explicitly (`PgTaskStore::keeps_input` returns `false` until #4544; `MemoryStore` erase/outbox, `SearchIndex::indexed_docs`, and `DocumentStore::unmark_document_own_by` are required on every backend). `store/capabilities.json` keeps the three optional capabilities (`tasks.keeps_input`, `admin.memory_change_traces`, `keys.epochs`) with `"methods": []` alongside the 12 conveniences. `STORE_TRAITS_VERSION` is unchanged (D249, D250) | Stops a new feature or backend from silently compiling and certifying on a "not supported" default (D245) |

## Amendments from #4010 (keyring schema version 4)

Issue [#4010](https://github.com/lushly-dev/afd/issues/4010) (2026-12-16) brings the remaining six mutable
`umbel_keyring` tables up to the same database-layer privilege boundary that schema v3 established for
`move_reservations`.

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 4.7, 5.1–5.5 | `umbel_keyring` was schema v3: `move_reservations` had zero direct runtime grants, while `runtime_role` still held direct write grants on `state` (`UPDATE (generation, last_verified_at, updated_at)`), `long_lived_keys` (`INSERT`), `pending_key_destructions` (`UPDATE (destroyed_at)`), `state_binding` (`INSERT`, `UPDATE (fence_seq, fence_nonce, bound_at)`), and full CRUD on `period_keys` and `epoch_keys` | `umbel_keyring` advances to **schema v4** (`KEYRING_SCHEMA_VERSION = 4`, idempotent upgrade from v1/v2/v3 via `migrate_keyring`): `runtime_role` holds **zero** direct `INSERT`, `UPDATE`, `DELETE`, or `TRUNCATE` privileges (table- or column-level) on all eight `umbel_keyring` tables (`SELECT` only on the seven readable tables; zero grants on `move_reservations`). All legitimate runtime mutations route through narrowly scoped `SECURITY DEFINER` PL/pgSQL state-machine functions owned by keyring admin with `SET search_path = pg_catalog, pg_temp`: `long_lived_insert`, `state_binding_claim`, `state_binding_advance_fence`, `state_lock_for_verify`, `state_record_backup_verified`, `pending_destruction_mark_done`, `period_create_intent` (server-generated `umbel-p-*` handle), `period_abort_creating`, `period_activate_and_create_epoch`, `epoch_create`, `epoch_mark_current`, `epoch_mark_retired`, `epoch_destroy`, `period_mark_destroyed`, and `epoch_copy_batch` (insert-only, preserving source lifecycle timestamps). Recovery (`resume_pending_destructions`) also reconciles `destroyed` period rows whose HSM handle is still live. Backup verification (`verify_pg_keyring_pool`, `verify_pg_keyring_dump`) accepts v2, v3, and v4 copies, while live `check_schema_version()` requires v4 so older runtime binaries fail closed with `SchemaMismatch` instead of `42501` | Prevents a compromised `runtime_role` from injecting `host:*`/`state_lookup_prev`/orphan extended-key rows bypassing move reservations, choosing foreign HSM period handles, rolling `fence_seq`/`generation`/`last_verified_at` backward or pinning `last_verified_at` in the future, bypassing per-period or `root_alloc` advisory locks, marking an active root destroyed, overwriting existing `epoch_keys` via copy, flipping a `retired` epoch back to `current`, deleting a `current` epoch directly without retiring it first, or deleting active `period_keys` |

## Amendments from #4544 (PostgreSQL tasks 1.1)

PostgreSQL task input support ([#4544](https://github.com/lushly-dev/afd/issues/4544), 2026-12-15, [D231](../../decisions.md),
[D241](../../decisions.md), [D245](../../decisions.md)) brings `PgTaskStore` to AFD `tasks` 1.1 parity with `SqliteTasks`:

| Section | Was | Now | Why |
| --- | --- | --- | --- |
| 3.1, 5.3, 5.4 | `PgTaskStore::keeps_input` returned `false`, refused `TaskInput` on `create` and `import_task`, omitted `input` from `TaskBody`, and rewrote a 1.0 subset of task updates by hand; shared deployments advertised `tasks` 1.0 and served gated plugin tasks inline | `PgTaskStore::keeps_input` returns `true` (`store/capabilities.json`: `tasks.keeps_input.postgres.supports = true`), `umbel-store-postgres` bumps to `0.2.0` so pre-#4544 `0.1.0` certificates require recertification, `deployment_config_digest` bumps to `v11` with `tasksProfile: "1.1"` so pre-#4544 1.0 peers cannot join a 1.1 shared deployment, `TaskBody` seals `TaskInput` inside `sealed_body` (with `#[serde(default)]` for pre-#4544 rows and distinct `None` vs `Some(Value::Null)` snapshot encoding), `PgTaskStore::update` delegates to the shared `TaskRecord::apply` under `FOR UPDATE` (preserving `StateClockMode::Database` timestamping and deadline checks), `get`/`heartbeat`/`tasks_room` handle `TaskStatus::InputRequired` alongside `Working`, and `apply_task_lost` clears `question`, `answer`, `status_message` and `approval_refusal` while keeping `snapshot` and `handler_started`. Shared deployments advertise AFD `tasks` 1.1 and certify suite version 5's four task-input cases | Closes review row 5 so shared deployments serve gated tasks and ask a person inside a task without backend drift |
