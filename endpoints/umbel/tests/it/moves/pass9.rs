//! Pass 9 regression tests for space moves (#3319):
//! - `#175`: Embedded target preparation and `is_space_empty_readonly` refuse a directory
//!   containing a pre-existing `store/memory.keys` file (even without `memory.sqlite3`), leaving
//!   live keys untouched and never triggering automatic abort destruction.
//! - `#176`: Retained embedded `DocumentStore`, `GraphStore`, `TantivyIndex`, and `MemoryStore`
//!   handles cannot read an unswitched `copying`/`verified` target or a replaced incarnation after
//!   switch (`StoreError::Busy`), while move verification (`EmbeddedSpaceAdmin::check` and lexical
//!   index digest) still succeeds on the unswitched target.
//! - `#177`: Frozen-source fast path checks the PostgreSQL target's head binding alongside
//!   `umbel_meta.moves`, failing closed with `STORE_CORRUPT` when a move-bound PG target loses its
//!   signed move row instead of serving the frozen source.

use std::sync::Arc;

use serde_json::json;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, MemoryClass, MemoryStore as _, ReadFlags};
use umbel_store::{
    DocGraph, DocumentStore as _, Edge, Expect, GraphBatch, GraphStore as _, Node, ReaderFilter,
    SearchIndex as _, StoreError,
};
use umbel_store_postgres::{FilesKeyring, Keyring, KeyringBackend, NAMING_KEY, SchemaName};
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// 1. `#175`: Pre-existing `store/memory.keys` without `memory.sqlite3` is rejected before
///    binding `copying`, preserving every live key inside the file.
/// 2. `#176`: Retained embedded `SqliteStore` (`DocumentStore` + `GraphStore`), `TantivyIndex`
///    (`SearchIndex`), and `SqliteMemoryStore` handles fail with `StoreError::Busy` when reading
///    an unswitched `verified` embedded target and after switch to a new incarnation.
#[test]
fn preexisting_embedded_memory_keys_refused_and_retained_handles_blocked_reading_verified() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");
    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let emb_opts = umbel_store_embedded::StoreOptions::default();
    let space_dir = ws.path().join("state/spaces/main");
    let derivation = ReaderFilter::derivation();
    let reader_ada =
        ReaderFilter::tokens(vec!["space".to_owned(), "principal:human:ada".to_owned()])
            .expect("reader_ada");

    // Seed a live memory record on `embedded`, save `memory.keys` + `memory.sqlite3`, then move to `pg1`.
    let emb_mem_id = {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts);
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb");
        let mut m1 = samples::memory_entry(
            1,
            "human:ada",
            &["space"],
            "preexisting-keys-guard",
            "precious embedded memory secret",
        );
        m1.scope.space = "main".to_owned();
        m1.envelope.space = "main".to_owned();
        m1.class = MemoryClass::Semantic;
        samples::agree(&mut m1);
        opened
            .handle
            .memory
            .write(samples::memory_batch(T0, vec![m1]))
            .expect("write embedded memory")
            .entries[0]
            .id
            .clone()
    };
    let saved_dir = tempfile::tempdir().expect("tempdir for saved embedded memory");
    std::fs::copy(
        space_dir.join("store/memory.keys"),
        saved_dir.path().join("memory.keys"),
    )
    .expect("copy memory.keys");
    std::fs::copy(
        space_dir.join("store/memory.sqlite3"),
        saved_dir.path().join("memory.sqlite3"),
    )
    .expect("copy memory.sqlite3");

    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert_no_secrets_leaked(&mv1_out, &secrets);
    assert!(
        mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"),
        "move embedded -> pg1 failed: {mv1_json}"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (sw1_out, sw1_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 200),
    );
    assert!(sw1_out.status.success(), "switch to pg1 failed: {sw1_json}");

    // --- Part A (`#175`): place ONLY `store/memory.keys` (no `memory.sqlite3`) in target dir ---
    std::fs::remove_dir_all(&space_dir).expect("clear retired embedded dir");
    std::fs::create_dir_all(space_dir.join("store")).expect("create store dir");
    std::fs::copy(
        saved_dir.path().join("memory.keys"),
        space_dir.join("store/memory.keys"),
    )
    .expect("restore orphan memory.keys");

    let (refuse_out, refuse_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 300),
    );
    assert_no_secrets_leaked(&refuse_out, &secrets);
    assert!(
        !refuse_out.status.success(),
        "store-move MUST refuse target directory with pre-existing store/memory.keys: {refuse_json}"
    );
    assert!(
        space_dir.join("store/memory.keys").is_file(),
        "pre-existing store/memory.keys MUST survive refused move preparation"
    );

    // Prove the live keys inside `store/memory.keys` were NOT destroyed by reading the saved DB!
    let verify_dir = tempfile::tempdir().expect("tempdir to verify surviving keys");
    std::fs::create_dir_all(verify_dir.path().join("store")).expect("create verify store dir");
    std::fs::copy(
        space_dir.join("store/memory.keys"),
        verify_dir.path().join("store/memory.keys"),
    )
    .expect("copy surviving memory.keys");
    std::fs::copy(
        saved_dir.path().join("memory.sqlite3"),
        verify_dir.path().join("store/memory.sqlite3"),
    )
    .expect("copy saved memory.sqlite3");
    let verified_mem =
        umbel_store_embedded::SqliteMemoryStore::open(verify_dir.path(), "main", emb_opts)
            .expect("open surviving keys");
    let decrypted = verified_mem
        .get(
            &emb_mem_id,
            AsOf::at(T0 + 600),
            ReadFlags::at(T0 + 600),
            &reader_ada,
        )
        .expect("read with surviving keys")
        .expect("memory record present");
    assert_eq!(
        decrypted.text, "precious embedded memory secret",
        "live key inside pre-existing store/memory.keys MUST remain intact"
    );

    // --- Part B (`#176`): seed doc + graph + lexical chunk on pg1, retain ALL embedded handles ---
    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");
    let kr = Arc::new(Keyring::new(Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring 2"),
    )));
    let ctx_pg1 = umbel_store_postgres::PgSpaceContext::new(
        runtime_pool(&pg1),
        Arc::clone(&kr),
        "pg1",
        "main",
        schema_main,
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let pg_docs = umbel_store_postgres::PgDocumentStore::new(ctx_pg1.clone());
    let pg_graph = umbel_store_postgres::PgGraphStore::new(ctx_pg1.clone());
    let pg_index = umbel_store_postgres::PgIndex::open(
        ctx_pg1,
        ws.path().join("state/cache/index"),
        Duration::from_secs(5),
    )
    .expect("open pg index");

    let mut doc = samples::document("notes/alpha", &["space"], "Alpha body text", "doc-alpha");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    let doc_meta = pg_docs
        .put_document(doc, Expect::Absent)
        .expect("put doc on pg1");
    pg_graph
        .apply(
            GraphBatch {
                entries: vec![(
                    "notes/alpha".to_owned(),
                    Some(DocGraph {
                        nodes: vec![
                            Node {
                                id: "n1".to_owned(),
                                kind: "topic".to_owned(),
                                label: "One".to_owned(),
                            },
                            Node {
                                id: "n2".to_owned(),
                                kind: "topic".to_owned(),
                                label: "Two".to_owned(),
                            },
                        ],
                        edges: vec![Edge {
                            from: "n1".to_owned(),
                            to: "n2".to_owned(),
                            kind: "links".to_owned(),
                            weight: 1,
                        }],
                    }),
                )],
            },
            doc_meta.rev,
        )
        .expect("apply graph on pg1");
    let mut writer = pg_index.writer().expect("pg index writer");
    writer
        .replace(
            &"notes/alpha".to_owned(),
            vec![samples::chunk(
                "notes/alpha",
                0,
                "Alpha",
                "Alpha lexical chunk content",
                &["space"],
            )],
        )
        .expect("replace chunk on pg1");
    writer.commit(doc_meta.rev).expect("commit pg index");

    // Clear embedded dir and retain ordinary handles on the empty embedded space BEFORE moving back.
    std::fs::remove_dir_all(&space_dir).expect("clear embedded dir");
    let retained_sqlite = umbel_store_embedded::SqliteStore::open(&space_dir, "main", emb_opts)
        .expect("open retained sqlite")
        .with_move_record_verifier(test_move_record_verifier());
    let retained_tantivy = umbel_store_embedded::TantivyIndex::open(&space_dir, "main", emb_opts)
        .expect("open retained tantivy")
        .with_move_record_verifier(test_move_record_verifier());
    let retained_mem = umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", emb_opts)
        .expect("open retained memory")
        .with_move_record_verifier(test_move_record_verifier());

    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 400),
    );
    assert_no_secrets_leaked(&mv2_out, &secrets);
    assert!(
        mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"),
        "move pg1 -> embedded failed: {mv2_json}"
    );

    // Every retained embedded handle MUST fail with `StoreError::Busy` on READS before switch!
    assert!(
        matches!(
            retained_sqlite.get_document("notes/alpha", &derivation),
            Err(StoreError::Busy)
        ),
        "retained SqliteStore::get_document MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(retained_sqlite.head(), Err(StoreError::Busy)),
        "retained SqliteStore::head MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(retained_sqlite.applied(), Err(StoreError::Busy)),
        "retained GraphStore::applied MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(
            retained_sqlite.nodes(&[], &derivation),
            Err(StoreError::Busy)
        ),
        "retained GraphStore::nodes(&[]) MUST NOT bypass unswitched target fence"
    );
    assert!(
        matches!(retained_tantivy.applied(), Err(StoreError::Busy)),
        "retained TantivyIndex::applied MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(
            retained_tantivy.indexed_docs(&derivation),
            Err(StoreError::Busy)
        ),
        "retained TantivyIndex::indexed_docs MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(
            retained_tantivy.chunks("notes/alpha", &derivation),
            Err(StoreError::Busy)
        ),
        "retained TantivyIndex::chunks MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(retained_tantivy.info(), Err(StoreError::Busy)),
        "retained TantivyIndex::info MUST NOT read unswitched verified target"
    );
    assert!(
        matches!(
            retained_mem.get(
                &emb_mem_id,
                AsOf::at(T0 + 600),
                ReadFlags::at(T0 + 600),
                &reader_ada
            ),
            Err(StoreError::Busy)
        ),
        "retained SqliteMemoryStore::get MUST NOT read unswitched verified target"
    );

    // Switch config to embedded: fresh handles serve cleanly, while retained handles pinned to the
    // replaced incarnation STILL remain fenced with `StoreError::Retired` (`SPACE_MOVED`, D240)!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (sw2_out, sw2_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 500),
    );
    assert!(
        sw2_out.status.success(),
        "switch to embedded failed: {sw2_json}"
    );
    assert!(
        matches!(
            retained_sqlite.get_document("notes/alpha", &derivation),
            Err(StoreError::Retired { .. })
        ),
        "stale SqliteStore handle pinned to old incarnation MUST remain fenced after switch"
    );
    assert!(
        matches!(
            retained_tantivy.chunks("notes/alpha", &derivation),
            Err(StoreError::Retired { .. })
        ),
        "stale TantivyIndex handle pinned to old incarnation MUST remain fenced after switch"
    );
    assert!(
        matches!(
            retained_mem.get(
                &emb_mem_id,
                AsOf::at(T0 + 600),
                ReadFlags::at(T0 + 600),
                &reader_ada
            ),
            Err(StoreError::Retired { .. })
        ),
        "stale SqliteMemoryStore handle pinned to old incarnation MUST remain fenced after switch"
    );
}

/// `#177`: Frozen-source fast path must inspect the PostgreSQL target's head binding alongside
/// `umbel_meta.moves`. When a switched PG target's `umbel_meta.moves` row is deleted while its
/// `<schema>.head.store_id` is still move-bound (`mv:...`), opening the frozen source MUST fail
/// closed with `STORE_CORRUPT` instead of serving the frozen source via the fast path.
#[test]
fn frozen_source_fails_closed_when_pg_target_head_loses_move_row() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");
    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    // Seed a document on embedded so the source is populated.
    let emb_opts = umbel_store_embedded::StoreOptions::default();
    let space_dir = ws.path().join("state/spaces/main");
    {
        let sqlite = umbel_store_embedded::SqliteStore::open(&space_dir, "main", emb_opts)
            .expect("open embedded sqlite");
        let mut doc = samples::document("notes/src", &["space"], "Frozen source body", "doc-src");
        doc.space = "main".to_owned();
        doc.envelope.space = "main".to_owned();
        sqlite
            .put_document(doc, Expect::Absent)
            .expect("seed embedded doc");
    }

    // Move embedded -> pg1 (`verified`), then switch on pg1 and crash right after `switched`
    // (before retiring embedded) so embedded stays frozen while pg1 head is bound to `mv:...`.
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move embedded -> pg1 failed: {mv_json}"
    );

    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["call", "store-show", "space=main"],
        "move-after-switched",
        Some(T0 + 200),
        &secrets,
    );

    // Delete the signed move row on `pg1` while `pg1`'s `<schema>.head.store_id` remains `mv:...`.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        "DELETE FROM umbel_meta.moves;",
    )
    .expect("delete umbel_meta.moves rows");

    // Revert config to `embedded` and attempt to open the frozen source: MUST fail closed with
    // `STORE_CORRUPT` (never serve the frozen source via the fast path!).
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (read_out, read_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 300),
    );
    assert_no_secrets_leaked(&read_out, &secrets);
    assert!(
        !read_out.status.success(),
        "frozen source MUST fail closed when PG target head lost its umbel_meta.moves row: {read_json}"
    );
    assert_eq!(
        read_json["error"]["code"],
        json!("STORE_CORRUPT"),
        "expected STORE_CORRUPT on missing bound PG move row, got: {read_json}"
    );
}
