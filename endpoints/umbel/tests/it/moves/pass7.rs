//! Pass 7 regression tests for space moves (#3319):
//! - `#140`/`#147`: Memory-only embedded space continues accepting memory writes after
//!   `store.sqlite3` is lazily created in the same process (no false `STORE_BUSY`)
//! - `#148`: Lazy embedded `MemoryPool` opened when NEITHER `store.sqlite3` NOR `memory.sqlite3`
//!   exists cannot write into a move-bound replacement target even after `switched`
//! - `#151`: Documents-only embedded source crashed at `retire-mark` (`move.json` in `retiring`)
//!   answers `StoreError::Retired` on `SqliteMemoryStore::get` (not `NotProvisioned`)
//! - `#146`: Destination holding ONLY an erasure sweep cursor (`erasure_swept` /
//!   `memory_erasure_outbox`) is refused on BOTH embedded and PostgreSQL, preserving its cursor
//! - `#152`: Source-side crash recovery with incomplete retirement advances the reachable target's
//!   signed move record from `switched` to `retired` before the target ever opens
//! - `#149`: A valid populated graph at revision 0 (`GraphStore::apply(batch, 0)`) moves cleanly
//!   in both directions (`embedded -> pg1` and `pg1 -> embedded`)
//! - `#150`: Pre-switch verification compares `graph.applied()` checkpoints on empty graphs and
//!   refuses to retire the frozen source if the target's `graph_applied` regressed.

use std::sync::Arc;

use serde_json::json;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, MemoryClass, MemoryStore as _, ReadFlags};
use umbel_store::{DocGraph, Expect, GraphBatch, GraphStore as _, Node, ReaderFilter, StoreError};
use umbel_store_postgres::{FilesKeyring, Keyring, KeyringBackend, NAMING_KEY, SchemaName};
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// 1. `#140`/`#147`: Memory-only embedded space -> fresh host -> memory write -> doc write
///    (creates `store.sqlite3` with distinct random `store_id`) -> memory write MUST succeed!
/// 2. `#148`: Lazy `SqliteMemoryStore` opened when neither `store.sqlite3` nor `memory.sqlite3`
///    exists fails with `StoreError::Busy` against a replacement `switched` move target.
/// 3. `#151`: Documents-only embedded source crashed at `retire-mark` (`move.json` in `retiring`)
///    makes `SqliteMemoryStore::get` return `StoreError::Retired`.
#[test]
fn memory_only_space_survives_doc_store_open_and_absent_lazy_handle_blocked_post_switch() {
    let emb_opts = umbel_store_embedded::StoreOptions::default();

    // --- Part A: `#140`/`#147` memory-only space survives lazy `store.sqlite3` creation ---
    {
        let ws = write_workspace(
            r#"
config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["sp", "mem"]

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

[plugins.mem]
source = "compiled:mem"
[plugins.mem.grants.memory_write]
allow = ["main"]
"#,
        );
        let space_dir = ws.path().join("state/spaces/main");
        // Seed ONLY `memory.sqlite3` (no `store.sqlite3`) on disk.
        {
            let mem = umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", emb_opts)
                .expect("open memory-only store");
            let mut m0 =
                samples::memory_entry(999, "human:ada", &["space"], "seed-only", "initial");
            m0.scope.space = "main".to_owned();
            m0.envelope.space = "main".to_owned();
            m0.class = MemoryClass::Semantic;
            samples::agree(&mut m0);
            mem.write(samples::memory_batch(T0, vec![m0]))
                .expect("seed initial memory");
        }
        assert!(
            space_dir.join("store/memory.sqlite3").is_file()
                && !space_dir.join("store/store.sqlite3").exists(),
            "space must start memory-only without store.sqlite3"
        );

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("tokio rt");
        rt.block_on(async {
            let host = seal_probes_at(ws.path(), T0 + 1_000);
            // 1. Open memory handle FIRST via `Hub::memory` (`mem-remember` only opens memory!).
            let w1 = call(
                &host,
                human("ada"),
                "mem-remember",
                json!({
                    "space": "main",
                    "args": { "subject": "before-doc", "text": "memory before doc store", "tags": ["t"] }
                }),
            )
            .await;
            assert!(w1.success, "first memory write failed: {w1:?}");
            assert!(
                !space_dir.join("store/store.sqlite3").exists(),
                "memory-only write should not create store.sqlite3"
            );

            // 2. Now run a document write (`sp-write`), which opens `space()` and lazily creates
            //    `store.sqlite3` with a brand-new random `store_id` while reusing the cached pool!
            let dw = call(
                &host,
                agent("writer"),
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-put",
                    "args": { "id": "notes/lazy-doc", "text": "lazily creates store.sqlite3", "access": ["space"] }
                }),
            )
            .await;
            assert!(dw.success, "doc write failed: {dw:?}");
            assert!(
                space_dir.join("store/store.sqlite3").is_file(),
                "doc write should create store.sqlite3"
            );

            // 3. Subsequent memory write on the same host MUST succeed (NOT STORE_BUSY)!
            let w2 = call(
                &host,
                human("ada"),
                "mem-remember",
                json!({
                    "space": "main",
                    "args": { "n": 2, "subject": "after-doc", "text": "memory after doc store", "tags": ["t"] }
                }),
            )
            .await;
            assert!(
                w2.success,
                "memory write after lazy store.sqlite3 creation must succeed (not STORE_BUSY): {w2:?}"
            );
        });
    }

    // --- Part B: `#148` lazy memory handle opened when NEITHER DB exists blocked post-switch ---
    {
        let tmp = tempfile::tempdir().expect("absent lazy tempdir");
        let sdir = tmp.path().join("fresh");
        assert!(!sdir.exists());
        let verifier = test_move_record_verifier();
        let retained_lazy = umbel_store_embedded::SqliteMemoryStore::open(&sdir, "fresh", emb_opts)
            .expect("open lazy memory store on nonexistent space dir")
            .with_move_record_verifier(verifier.clone());
        assert!(
            !sdir.exists(),
            "opening lazy memory store on absent dir must not create files"
        );

        let mv_id = "mv-0123456789abcdef0123456789abcd99";
        let new_sid = umbel_store_embedded::prepare_embedded_move_target(
            &sdir,
            "fresh",
            mv_id,
            emb_opts,
            &verifier,
            |sid| {
                Ok(format!(
                    r#"{{"version":1,"id":"{mv_id}","space":"fresh","to":{{"backend":"embedded","storeId":"{sid}"}},"state":"copying"}}"#
                ))
            },
        )
        .expect("prepare copying target");
        let verified_json = format!(
            r#"{{"version":1,"id":"{mv_id}","space":"fresh","to":{{"backend":"embedded","storeId":"{new_sid}"}},"state":"verified"}}"#
        );
        umbel_store_embedded::transition_embedded_move_record_cas(
            &sdir,
            "fresh",
            emb_opts,
            mv_id,
            &new_sid,
            &["copying"],
            &verified_json,
            None,
            Some(&verifier),
            |_| Ok((mv_id.to_owned(), "copying".to_owned())),
        )
        .expect("CAS copying -> verified");
        let switched_json = format!(
            r#"{{"version":1,"id":"{mv_id}","space":"fresh","to":{{"backend":"embedded","storeId":"{new_sid}"}},"state":"switched"}}"#
        );
        umbel_store_embedded::transition_embedded_move_record_cas(
            &sdir,
            "fresh",
            emb_opts,
            mv_id,
            &new_sid,
            &["verified"],
            &switched_json,
            None,
            Some(&verifier),
            |_| Ok((mv_id.to_owned(), "verified".to_owned())),
        )
        .expect("CAS verified -> switched");

        let mut rogue = samples::memory_entry(1, "human:ada", &["space"], "rogue", "must fail");
        rogue.scope.space = "fresh".to_owned();
        rogue.envelope.space = "fresh".to_owned();
        rogue.class = MemoryClass::Semantic;
        samples::agree(&mut rogue);
        let err = retained_lazy
            .write(samples::memory_batch(T0, vec![rogue]))
            .expect_err("initially absent lazy MemoryStore must fail on switched target");
        assert!(
            matches!(err, StoreError::Retired { .. }),
            "expected Retired for initially absent lazy MemoryStore post-switch (D240), got {err:?}"
        );
        assert!(
            !sdir.join("store/memory.sqlite3").exists(),
            "rejected write must not create memory.sqlite3"
        );
    }

    // --- Part C: `#151` docs-only source crashed at `retire-mark` -> Retired ---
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

    let space_dir = ws.path().join("state/spaces/main");
    let retained_mem = {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open docs-only embedded");
        let mut d = samples::document("notes/only-doc", &["space"], "docs only", "d-1");
        d.space = "main".to_owned();
        d.envelope.space = "main".to_owned();
        opened
            .handle
            .documents
            .put_document(d, Expect::Absent)
            .expect("put doc");
        Arc::clone(&opened.handle.memory)
    };
    assert!(
        !space_dir.join("store/memory.sqlite3").exists(),
        "docs-only source must have no memory.sqlite3"
    );

    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move docs-only embedded -> pg1 failed: {mv_json}"
    );

    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["call", "store-show", "space=main"],
        "retire-mark",
        Some(T0 + 1_000),
        &secrets,
    );
    let mf_retiring: Value = serde_json::from_slice(
        &std::fs::read(space_dir.join("move.json")).expect("read retiring move.json"),
    )
    .expect("parse retiring move.json");
    assert_eq!(mf_retiring["state"], json!("retiring"));
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let err = retained_mem
        .get(
            "any-id",
            AsOf::at(T0 + 2_000),
            ReadFlags::at(T0 + 2_000),
            &reader,
        )
        .expect_err("docs-only MemoryStore::get after store.sqlite3 retirement must fail Retired");
    assert!(
        matches!(err, StoreError::Retired { .. }),
        "expected StoreError::Retired (not NotProvisioned), got {err:?}"
    );
}

/// 1. `#146`: Destination holding ONLY an erasure sweep cursor is refused on BOTH PostgreSQL and
///    embedded, leaving the destination cursor intact.
/// 2. `#152`: Source-side crash recovery with incomplete retirement (`retire-delete`) transitions
///    the reachable target's signed move record from `switched` to `retired` BEFORE the target is
///    opened.
#[test]
fn destination_erasure_cursor_refused_and_source_recovery_retires_target() {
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
    init_and_certify_backends(ws.path(), &opts_cli("pg1"), &["pg1"], &secrets);

    let emb_opts = umbel_store_embedded::StoreOptions::default();
    let space_dir = ws.path().join("state/spaces/main");
    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");
    let kr = Arc::new(Keyring::new(Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring 2"),
    )));

    // --- Part A: `#146` PG destination with ONLY a `memory_erasure_outbox` cursor refused ---
    let pg1_pool = runtime_pool(&pg1);
    let ctx_pg1 = umbel_store_postgres::PgSpaceContext::new(
        pg1_pool,
        Arc::clone(&kr),
        "pg1",
        "main",
        schema_main.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    ctx_pg1
        .key_admin()
        .initialize_epoch()
        .expect("init pg1 epoch");
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "INSERT INTO {}.memory_erasure_outbox \
             (seq, instance_id, epoch, created_at, swept_at, wrapped_key, sealed_notice, sealed_mirror) \
             VALUES (-42, 'dest-only-inst', 1, 1000, 1000, decode('00', 'hex'), decode('00', 'hex'), decode('00', 'hex'));",
            schema_main.as_str()
        ),
    )
    .expect("seed pg1 destination-only erasure outbox cursor");

    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (ref_pg_out, ref_pg_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&ref_pg_out, &secrets);
    assert!(
        !ref_pg_out.status.success(),
        "move into pg1 with destination-only erasure cursor must be refused: {ref_pg_json}"
    );
    let pg_cursor_count: i64 = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT COUNT(*) FROM {}.memory_erasure_outbox WHERE instance_id = 'dest-only-inst';",
                schema_main.as_str()
            ),
        )
        .expect("query pg1 cursor")
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        pg_cursor_count, 1,
        "refused move must preserve destination pg1 erasure cursor"
    );
    // Clean up PG cursor so we can test embedded destination & Part B.
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "DELETE FROM {}.memory_erasure_outbox;",
            schema_main.as_str()
        ),
    )
    .expect("clean pg1 outbox");

    // --- Part B: `#146` embedded destination with ONLY an `erasure_swept` cursor refused ---
    {
        let emb_mem = umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", emb_opts)
            .expect("open emb mem");
        // Provision empty `memory.sqlite3` via a dummy `erasure_swept`? `erasure_swept` requires
        // provisioned DB; write an empty `erasure_swept` cursor directly into an initialized empty
        // `memory.sqlite3` (0 records, 0 changes, 0 tombstones).
        let _ = emb_mem.erasure_swept("dest-emb-inst", 42);
        // Ensure `memory.sqlite3` exists and holds the `erasure_swept` cursor with 0 records.
        if !space_dir.join("store/memory.sqlite3").is_file() {
            let mut m = samples::memory_entry(1, "human:ada", &["space"], "s", "t");
            m.scope.space = "main".to_owned();
            m.envelope.space = "main".to_owned();
            m.class = MemoryClass::Episodic;
            m.valid_from = T0 - 400 * 86_400_000;
            m.expires_at = T0 - 300 * 86_400_000;
            samples::agree(&mut m);
            emb_mem
                .write(samples::memory_batch(T0 - 400 * 86_400_000, vec![m]))
                .expect("provision emb mem");
            emb_mem
                .sweep(umbel_store::memory::Sweep {
                    now: T0,
                    limit: 10,
                    retention: umbel_store::memory::Retention::default(),
                })
                .expect("sweep emb mem");
            // Clear `changes` & `idempotency` so ONLY `erasure_swept` remains in `memory.sqlite3`!
            let conn = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3"))
                .expect("open emb mem sqlite");
            conn.execute_batch("DELETE FROM changes; DELETE FROM idempotency;")
                .expect("clear changes/idempotency");
        }
        emb_mem
            .erasure_swept("dest-emb-inst", 42)
            .expect("write dest-emb-inst cursor");
    }
    // Remove `memory.keys` so D240's pre-existing-keyfile check does NOT independently reject the
    // destination — ONLY `memory.sqlite3`'s `erasure_swept` cursor row makes it non-empty!
    std::fs::remove_file(space_dir.join("store/memory.keys")).expect("remove memory.keys");
    assert!(
        !space_dir.join("store/memory.keys").exists(),
        "precondition: memory.keys must be absent so refusal proves erasure_swept check"
    );
    let st_with_cursor = umbel_store_embedded::inspect_embedded_move_state(&space_dir, emb_opts)
        .expect("inspect cursor-only dest");
    assert!(
        !st_with_cursor.empty,
        "cursor-only memory.sqlite3 without memory.keys must be reported non-empty"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (ref_emb_out, ref_emb_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 500),
    );
    assert_no_secrets_leaked(&ref_emb_out, &secrets);
    assert!(
        !ref_emb_out.status.success(),
        "move into embedded with destination-only erasure_swept cursor must be refused: {ref_emb_json}"
    );
    let verifier = test_move_record_verifier();
    let emb_aux = umbel_store_embedded::export_embedded_move_aux(
        &space_dir,
        "main",
        emb_opts,
        T0 + 500,
        None,
        None,
        Some(&verifier),
    )
    .expect("export emb aux");
    assert!(
        emb_aux
            .erasure_acks
            .iter()
            .any(|a| a.instance == "dest-emb-inst" && a.seq == 42),
        "refused move must preserve embedded destination erasure_swept cursor: {emb_aux:?}"
    );
    // Positive control: deleting ONLY the `erasure_swept` row (keeping `memory.sqlite3` intact)
    // must flip the destination from non-empty to empty, proving the cursor row alone caused refusal.
    {
        let conn = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3"))
            .expect("open emb mem sqlite for control");
        conn.execute("DELETE FROM erasure_swept", [])
            .expect("delete erasure_swept row");
    }
    let st_without_cursor = umbel_store_embedded::inspect_embedded_move_state(&space_dir, emb_opts)
        .expect("inspect control dest after cursor removal");
    assert!(
        st_without_cursor.empty,
        "removing only the erasure_swept row must make the embedded destination empty: {st_without_cursor:?}"
    );

    // --- Part C: `#152` source-side crash recovery advances reachable target `switched -> retired` ---
    std::fs::remove_dir_all(&space_dir).expect("clear embedded space");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb");
        let mut d = samples::document("notes/recover", &["space"], "recover me", "rec-1");
        d.space = "main".to_owned();
        d.envelope.space = "main".to_owned();
        opened
            .handle
            .documents
            .put_document(d, Expect::Absent)
            .expect("put doc");
    }
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 1_000),
    );
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move embedded -> pg1 failed: {mv_json}"
    );
    let move_id = mv_json["data"]["moveId"].as_str().unwrap().to_owned();

    // Switch to `pg1` and crash at `retire-delete`: `embedded` has `completed = false` and `pg1`
    // move record is still `switched`.
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["call", "store-show", "space=main"],
        "retire-delete",
        Some(T0 + 2_000),
        &secrets,
    );
    let state_before = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{move_id}';"),
        )
        .expect("query pg1 state before source reopen");
    assert_eq!(state_before.trim(), "switched");

    // Reopen ONLY the SOURCE (`embedded`) — WITHOUT opening `pg1`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (src_out, src_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 3_000),
    );
    assert_no_secrets_leaked(&src_out, &secrets);
    assert!(
        !src_out.status.success() && src_json["error"]["code"] == json!("SPACE_MOVED"),
        "source reopen after incomplete retirement must return SPACE_MOVED: {src_json}"
    );
    let state_after = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{move_id}';"),
        )
        .expect("query pg1 state after source reopen");
    assert_eq!(
        state_after.trim(),
        "retired",
        "source-side recovery MUST advance reachable target record from switched to retired"
    );
}

/// 1. `#149`: A valid populated graph at revision 0 (`GraphStore::apply(batch, 0)`) moves cleanly
///    in both directions (`embedded -> pg1` and `pg1 -> embedded`), preserving `applied() == 0`
///    and the graph contribution.
/// 2. `#150`: Regressing `graph_applied` on a verified target whose graph is empty (`applied == 1`
///    -> `0`) causes pre-switch verification to fail with `STORE_CORRUPT` without retiring the
///    frozen source.
#[test]
fn rev0_populated_graph_moves_and_empty_graph_checkpoint_regression_blocked_before_switch() {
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
    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");
    let kr = Arc::new(Keyring::new(Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring 2"),
    )));

    // --- Part A: `#149` populated graph at revision 0 (`apply(batch, 0)`) ---
    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb");
        let mut d = samples::document("notes/g0", &["space"], "graph rev0 doc", "g0-1");
        d.space = "main".to_owned();
        d.envelope.space = "main".to_owned();
        opened
            .handle
            .documents
            .put_document(d, Expect::Absent)
            .expect("put doc");
        opened
            .handle
            .graph
            .apply(
                GraphBatch {
                    entries: vec![(
                        "notes/g0".to_owned(),
                        Some(DocGraph {
                            nodes: vec![Node {
                                id: "node-rev0".to_owned(),
                                kind: "topic".to_owned(),
                                label: "Rev Zero Graph Node".to_owned(),
                            }],
                            edges: Vec::new(),
                        }),
                    )],
                },
                0,
            )
            .expect("apply graph at rev 0");
        assert_eq!(opened.handle.graph.applied().expect("emb graph applied"), 0);
    }

    // Move `embedded -> pg1` and switch: must succeed and keep `graph.applied() == 0`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&mv1_out, &secrets);
    assert!(
        mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"),
        "rev-0 populated graph move embedded -> pg1 failed: {mv1_json}"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (sw1_out, sw1_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 1_000),
    );
    assert!(sw1_out.status.success(), "switch to pg1 failed: {sw1_json}");

    let ctx_pg1 = umbel_store_postgres::PgSpaceContext::new(
        runtime_pool(&pg1),
        Arc::clone(&kr),
        "pg1",
        "main",
        schema_main.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let pg1_graph = umbel_store_postgres::PgGraphStore::new(ctx_pg1);
    assert_eq!(pg1_graph.applied().expect("pg1 graph applied"), 0);
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    assert_eq!(
        pg1_graph
            .nodes(&["node-rev0".to_owned()], &reader)
            .expect("get node-rev0")
            .len(),
        1,
        "node-rev0 must survive move to pg1"
    );

    // Move `pg1 -> embedded` and switch back: must ALSO succeed with `graph.applied() == 0`!
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 2_000),
    );
    assert_no_secrets_leaked(&mv2_out, &secrets);
    assert!(
        mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"),
        "rev-0 populated graph move pg1 -> embedded failed: {mv2_json}"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (sw2_out, sw2_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 3_000),
    );
    assert!(
        sw2_out.status.success(),
        "switch back to embedded failed: {sw2_json}"
    );

    // --- Part B: `#150` empty-graph `graph_applied` regression caught before switch ---
    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb");
        // Clear the graph to EMPTY while advancing `graph.applied()` to 1!
        opened.handle.graph.clear(1).expect("clear graph at rev 1");
        assert_eq!(opened.handle.graph.applied().expect("emb applied 1"), 1);
    }

    let (mv3_out, mv3_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 4_000),
    );
    assert!(
        mv3_out.status.success() && mv3_json["data"]["state"] == json!("verified"),
        "move empty graph at rev 1 failed: {mv3_json}"
    );

    // Regress `pg1`'s `graph_applied.rev` from 1 to 0 on the verified target before switching!
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!(
            "UPDATE {}.graph_applied SET rev = 0 WHERE id = 1;",
            schema_main.as_str()
        ),
    )
    .expect("regress pg1 graph_applied");

    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (sw3_out, sw3_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 5_000),
    );
    assert_no_secrets_leaked(&sw3_out, &secrets);
    assert!(
        !sw3_out.status.success() && sw3_json["error"]["code"] == json!("STORE_CORRUPT"),
        "regressed empty-graph checkpoint before switch must fail STORE_CORRUPT: {sw3_json}"
    );
    let emb_after = umbel_store_embedded::inspect_embedded_move_state(&space_dir, emb_opts)
        .expect("inspect embedded after failed switch");
    assert!(
        space_dir.join("frozen.json").exists()
            && emb_after.frozen.is_some()
            && emb_after.retired.is_none(),
        "failed graph checkpoint switch check must NOT retire frozen embedded source: {emb_after:?}"
    );
}
