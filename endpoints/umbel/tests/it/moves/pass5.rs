//! Pass 5 regression tests for space moves (#3319):
//! - PostgreSQL `umbel_meta.moves.record_json` omits plaintext space id (§§4.3 & 4.12, `#109`)
//! - Retained ordinary embedded handles (`DocumentStore`, `MemoryStore`, `TantivyIndex`) cannot
//!   write into an unswitched `copying`/`verified` embedded target (`#111`/`#118`)
//! - Valid revision-zero lexical index (`replace` + `commit(0)`) preserves chunks across move (`#121`)
//! - Clean embedded-only workspace runs commands on Tokio without tripping async-runtime guard (`#123`)
//! - Switch verification checks auxiliary state (`record_kinds` + active `memory_erase_requests`)
//!   at switch time and refuses to retire source if an approval vanished on target (`#119`)
//! - Target open shares doctor's expired-freeze auto-abort rule for BOTH `MoveState::Copying` and
//!   `EmptyTargetScan::FrozenTargetingUs` (`move-after-freeze`), committing the durable target
//!   decision and thawing the source (`#120`).

use serde_json::json;
use umbel_store::conformance::samples;
use umbel_store::lane::RecordDecl;
use umbel_store::memory::{EraseDryRun, EraseRequest, MemoryClass, erase_plan};
use umbel_store::{Expect, ReaderFilter, StoreError};
use umbel_store_postgres::{FilesKeyring, KeyringBackend, NAMING_KEY, SchemaName};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// 1. PostgreSQL `umbel_meta.moves.record_json` never stores the plaintext space id (`#109`).
/// 2. A valid revision-zero lexical index (`replace` + `commit(0)`, `applied == 0`) preserves its
///    searchable chunks across `embedded -> pg1` (`#121`).
/// 3. Retained ordinary embedded SQLite/Tantivy handles opened BEFORE `prepare_embedded_move_target`
///    are rejected with `StoreError::Busy` when writing into an unswitched `copying` or `verified`
///    embedded target (`#111`/`#118`).
/// 4. Clean embedded-only workspace without `[backends]` runs commands cleanly on Tokio (`#123`).
#[test]
fn pg_record_omits_space_rev0_index_survives_and_retained_embedded_handles_blocked() {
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
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // Seed a valid revision-0 lexical index directly (no doc commits -> `applied == 0`, but
    // `indexed_docs()` contains `notes/rev0-only` with a unique search phrase!).
    let space_dir = ws.path().join("state/spaces/main");
    let emb_opts = umbel_store_embedded::StoreOptions::default();
    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts);
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open embedded space");
        assert_eq!(opened.handle.index.applied().expect("applied"), 0);
        let mut w = opened.handle.index.writer().expect("index writer");
        w.replace(
            &"notes/rev0-only".to_owned(),
            vec![samples::chunk(
                "notes/rev0-only",
                0,
                "Rev Zero",
                "revzero-canary-phrase survives space move",
                &["space"],
            )],
        )
        .expect("replace rev0 chunk");
        w.commit(0).expect("commit(0)");
        assert_eq!(
            opened
                .handle
                .index
                .applied()
                .expect("applied after commit(0)"),
            0
        );
        assert_eq!(
            opened
                .handle
                .index
                .indexed_docs(&ReaderFilter::derivation())
                .expect("indexed_docs"),
            vec!["notes/rev0-only".to_owned()]
        );
    }

    // Move `embedded -> pg1`: inspect `umbel_meta.moves.record_json` directly in SQL (`#109`).
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move embedded -> pg1 failed: {mv_json}"
    );
    let raw_pg_json = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            "SELECT encode(record_json, 'escape') FROM umbel_meta.moves;",
        )
        .expect("query umbel_meta.moves.record_json");
    assert!(
        !raw_pg_json.contains("\"space\"") && !raw_pg_json.contains("main"),
        "PostgreSQL umbel_meta.moves.record_json must NOT store plaintext space id: {raw_pg_json}"
    );

    // Switch to `pg1` and verify the revision-0 lexical chunk hit is searchable on `pg1` (`#121`)!
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 1_000);
        let search = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-search-scores", "args": { "text": "revzero-canary-phrase" } }),
        )
        .await;
        assert!(search.success, "search on pg1 failed: {search:?}");
        let hits = search.data.as_ref().unwrap()["result"].as_array().unwrap();
        assert_eq!(
            hits.len(),
            1,
            "revision-0 lexical chunk must survive move to pg1: {search:?}"
        );
        assert!(
            hits[0].to_string().contains("notes/rev0-only"),
            "expected rev0 hit for notes/rev0-only, got: {hits:?}"
        );
        let chunks = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-chunks", "args": { "id": "notes/rev0-only" } }),
        )
        .await;
        assert!(chunks.success);
        assert_eq!(chunks.data.as_ref().unwrap()["result"], json!(1));
    });

    // `#111`/`#118`: On a fresh embedded space, retain ordinary handles (`docs`, `memory`, `index`)
    // BEFORE `prepare_embedded_move_target` replaces the empty SQLite DB with a `copying` target,
    // and verify EVERY ordinary handle fails closed with its exact D240 error and zero writes land!
    let emb_dir = tempfile::tempdir().expect("emb dir");
    let target_space_dir = emb_dir.path().join("target");
    let verifier = test_move_record_verifier();
    let emb_backend = umbel_store_embedded::EmbeddedBackend::new(emb_dir.path(), emb_opts)
        .with_move_record_verifier(verifier.clone());
    let retained = emb_backend
        .open_space_in(&target_space_dir, "target")
        .expect("open retained embedded handles");
    let copying_move_id = "mv-0123456789abcdef0123456789abcdef";
    let copying_sid = umbel_store_embedded::prepare_embedded_move_target(
        &target_space_dir,
        "target",
        copying_move_id,
        emb_opts,
        &verifier,
        |sid| {
            Ok(format!(
                r#"{{"version":1,"id":"{copying_move_id}","space":"target","to":{{"backend":"embedded","storeId":"{sid}"}},"state":"copying"}}"#
            ))
        },
    )
    .expect("prepare embedded target reusing empty sqlite");

    // Retained DocumentStore holds a pooled fd to the pre-Step-0 unlinked DB while on-disk
    // `store.sqlite3` matches the healthy `copying` `move.json`, so `move_gate` refuses with `Busy`.
    let mut rogue_doc = samples::document("notes/rogue", &["space"], "must be blocked", "rogue-1");
    rogue_doc.space = "target".to_owned();
    rogue_doc.envelope.space = "target".to_owned();
    let doc_err = retained
        .handle
        .documents
        .put_document(rogue_doc, Expect::Absent)
        .expect_err("retained embedded DocumentStore must fail on copying target");
    assert!(
        matches!(doc_err, StoreError::Busy),
        "expected Busy for retained DocumentStore on healthy copying target, got {doc_err:?}"
    );
    // Retained TantivyIndex observes the current path, authenticates `copying`, and refuses with `Busy`.
    let idx_err = retained
        .handle
        .index
        .writer()
        .err()
        .expect("retained embedded TantivyIndex::writer must fail on copying target");
    assert!(
        matches!(idx_err, StoreError::Busy),
        "expected Busy for retained TantivyIndex::writer on healthy copying target, got {idx_err:?}"
    );
    // Retained MemoryStore was never provisioned prior to Step 0, so it observes the current path,
    // authenticates `copying`, and refuses with `Busy`.
    let mut rogue_mem = samples::memory_entry(1, "human:ada", &["space"], "rogue-mem", "rogue");
    rogue_mem.scope.space = "target".to_owned();
    rogue_mem.envelope.space = "target".to_owned();
    rogue_mem.class = MemoryClass::Semantic;
    samples::agree(&mut rogue_mem);
    let mem_err = retained
        .handle
        .memory
        .write(samples::memory_batch(T0, vec![rogue_mem]))
        .expect_err("retained embedded MemoryStore must fail on copying target");
    assert!(
        matches!(mem_err, StoreError::Busy),
        "expected Busy for retained MemoryStore on healthy copying target, got {mem_err:?}"
    );

    // Positive control: the prepared copying target is healthy and received zero rogue writes.
    let admin_index = umbel_store_embedded::TantivyIndex::open_for_move_admin(
        &target_space_dir,
        "target",
        emb_opts,
        None,
        Some(verifier.clone()),
    )
    .expect("open copying target index for move admin");
    assert_eq!(
        admin_index
            .applied_for_move(copying_move_id, &copying_sid, &["copying"])
            .expect("healthy copying index applied_for_move"),
        0,
        "copying target index must remain healthy at rev 0"
    );
    let conn = rusqlite::Connection::open_with_flags(
        target_space_dir.join("store/store.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open copying store.sqlite3 ro");
    let doc_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0))
        .expect("count documents");
    assert_eq!(doc_count, 0, "no rogue document may land in copying target");
    assert!(
        !target_space_dir.join("store/memory.sqlite3").exists(),
        "no rogue memory store may be created in copying target"
    );

    // `#123`: Clean embedded-only workspace without `[backends]` serves commands on a multi-thread
    // Tokio runtime without tripping `has_embedded_move_evidence`'s async-runtime guard.
    let ws_clean = write_workspace(
        r#"
config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.content_write]
allow = ["main/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
[plugins.sp.grants.index_write]
allow = ["main"]
[plugins.sp.grants.graph_write]
allow = ["main"]
"#,
    );
    let mt_rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .expect("mt tokio runtime");
    mt_rt.block_on(async {
        let host = seal_probes_at(ws_clean.path(), T0);
        let w = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/clean-async", "text": "clean embedded async ok", "access": ["space"] }
            }),
        )
        .await;
        assert!(
            w.success,
            "clean embedded-only workspace must succeed on Tokio worker: {w:?}"
        );
    });
}

/// 1. Switch verification compares auxiliary state (`record_kinds` + active `memory_erase_requests`)
///    at switch time (`#119`): deleting a copied erase approval from the verified target causes
///    switch to fail with `STORE_CORRUPT` WITHOUT retiring the frozen source!
/// 2. Ordinary target open shares doctor's expired-freeze auto-abort rule for both
///    `MoveState::Copying` (`move-during-copy` -> marks PG row `aborted`, retires PG, thaws
///    source, returns `SPACE_BACKEND_UNSYNCED`) and `EmptyTargetScan::FrozenTargetingUs`
///    (`move-after-freeze` -> commits PG `aborted` tombstone without plaintext space id, thaws
///    source, returns `SPACE_BACKEND_UNSYNCED`; `#120`, `#109`).
#[test]
fn switch_verifies_aux_state_and_target_open_aborts_expired_copying_and_unprepared() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 5,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let _ = seed_rich_space(&host, "main").await;
    });

    // Seed an active two-person `memory_erase_requests` row on the embedded source.
    let emb_opts = umbel_store_embedded::StoreOptions::default();
    let space_dir = ws.path().join("state/spaces/main");
    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts);
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open embedded");
        let empty_decl = RecordDecl {
            kind: "empty-aux".to_owned(),
            standing: true,
            text: vec![umbel_store::lane::Pointer::parse("/body").unwrap()],
            keys: Vec::new(),
            matched: None,
        };
        opened
            .handle
            .documents
            .reindex_records("notes", &empty_decl, &|_| Vec::new(), None, false)
            .expect("seed empty_aux kind");
        let targets = opened
            .handle
            .memory
            .erase_targets(&["human:cy".to_owned()], None)
            .expect("erase_targets");
        let plan = erase_plan(&targets);
        opened
            .handle
            .memory
            .erase_dry_run_record(EraseDryRun {
                eraser: "human:bo".to_owned(),
                target: "human:cy".to_owned(),
                plan: plan.clone(),
                at: T0,
                expires_at: T0 + 30 * 60_000,
            })
            .expect("record dry run");
        opened
            .handle
            .memory
            .erase_request_create(
                EraseRequest {
                    id: "x-0123456789abcdef5555".to_owned(),
                    target: "human:cy".to_owned(),
                    plan,
                    first: "human:ada".to_owned(),
                    at: T0,
                    expires_at: T0 + 30 * 60_000,
                },
                T0,
            )
            .expect("record erase request");
    }

    // 1. `#119`: Move `embedded -> pg1` (`verified`), then DELETE `memory_erase_requests` on `pg1`
    //    (archive digest & `check()` still pass!), switch config to `pg1`, and assert opening
    //    `main` fails with `STORE_CORRUPT` while leaving `embedded` frozen & intact!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 1_000),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move embedded -> pg1 failed: {mv_json}"
    );

    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "DELETE FROM {}.memory_erase_requests;",
            schema_main.as_str()
        ),
    )
    .expect("delete memory_erase_requests on verified target");

    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (sw_out, sw_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 2_000),
    );
    assert_no_secrets_leaked(&sw_out, &secrets);
    assert!(
        !sw_out.status.success() && sw_json["error"]["code"] == json!("STORE_CORRUPT"),
        "missing erase approval on target before switch must fail with STORE_CORRUPT: {sw_json}"
    );
    assert!(
        space_dir.join("frozen.json").exists() && !space_dir.join("move.json").exists(),
        "failed aux switch check must NOT retire the frozen source"
    );

    // Abort cleanly so we can test `#120` target-open expiry in BOTH `Copying` and
    // `FrozenTargetingUs` states!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move-abort", "main"],
        Some(T0 + 3_000),
    );
    assert!(
        ab_out.status.success() && ab_json["data"]["state"] == json!("aborted"),
        "abort after aux check failed: {ab_json}"
    );

    // 2a. `#120` (`MoveState::Copying`): Crash at `move-during-copy`, switch config to `pg1`, and
    //     open `main` past `max_freeze_minutes` (T0 + 10 min): target open MUST auto-abort `pg1`
    //     (`state = aborted`, `retired_complete = t`), thaw `embedded`, and return
    //     `SPACE_BACKEND_UNSYNCED`!
    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        "move-after-copying-record",
        Some(T0 + 4_000),
        &secrets,
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (copy_exp_out, copy_exp_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 10 * 60_000),
    );
    assert_no_secrets_leaked(&copy_exp_out, &secrets);
    assert!(
        !copy_exp_out.status.success()
            && copy_exp_json["error"]["code"] == json!("SPACE_BACKEND_UNSYNCED"),
        "expired Copying target open must return SPACE_BACKEND_UNSYNCED: {copy_exp_json}"
    );
    assert!(
        !space_dir.join("frozen.json").exists(),
        "expired Copying target open must thaw embedded source"
    );
    let copying_pg_state = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT m.state, h.retired_complete \
                 FROM umbel_meta.moves m, {}.head h \
                 ORDER BY m.updated_at DESC LIMIT 1;",
                schema_main.as_str()
            ),
        )
        .expect("query pg1 after copying expiry");
    assert_eq!(
        copying_pg_state.trim(),
        "aborted|t",
        "expired Copying target open must abort & retire pg1 target"
    );

    // 2b. `#120` (`EmptyTargetScan::FrozenTargetingUs`): Start on a fresh PG cluster (`pg2`) so
    //     target is empty with NO move record yet, crash at `move-after-freeze`, switch config to
    //     `pg2`, and open `main` past `max_freeze_minutes`: target open MUST commit an `aborted`
    //     tombstone on `pg2` (without plaintext space id!), thaw `embedded`, and return
    //     `SPACE_BACKEND_UNSYNCED`!
    let pg2 = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
        .expect("start pg2");
    let mut secrets2 = secrets;
    secrets2.push(pg2.runtime().password());
    secrets2.push(pg2.admin().password());
    let opts_cli2 = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 5,
        include_probes: false,
    };
    init_and_certify_backends(ws.path(), &opts_cli2("embedded"), &["pg2"], &secrets2);

    let _ = spawn_umbel_crash(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        "move-after-freeze",
        Some(T0 + 20 * 60_000),
        &secrets2,
    );
    assert!(
        space_dir.join("frozen.json").exists(),
        "source must be frozen after move-after-freeze crash"
    );

    write_toml(ws.path(), &render_move_toml(&opts_cli2("pg2")));
    let (unprep_out, unprep_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 26 * 60_000),
    );
    assert_no_secrets_leaked(&unprep_out, &secrets2);
    assert!(
        !unprep_out.status.success()
            && unprep_json["error"]["code"] == json!("SPACE_BACKEND_UNSYNCED"),
        "expired FrozenTargetingUs target open must return SPACE_BACKEND_UNSYNCED: {unprep_json}"
    );
    assert!(
        !space_dir.join("frozen.json").exists(),
        "expired FrozenTargetingUs target open must thaw embedded source"
    );
    let tomb_row = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            "SELECT state, encode(record_json, 'escape') FROM umbel_meta.moves;",
        )
        .expect("query pg2 tombstone");
    assert!(
        tomb_row.starts_with("aborted|"),
        "expired FrozenTargetingUs target open must commit aborted tombstone on pg2: {tomb_row}"
    );
    assert!(
        !tomb_row.contains("\"space\"") && !tomb_row.contains("main"),
        "PG aborted tombstone must NOT leak plaintext space id: {tomb_row}"
    );
}
