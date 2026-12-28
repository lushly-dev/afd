//! Pass 6 regression tests for space moves (#3319):
//! - `#130`: Atomic emptiness check inside `prepare_embedded_move_target`'s `BEGIN IMMEDIATE`
//!   transaction prevents an acknowledged ordinary document write from being wiped
//! - `#131`: Non-empty lexical index (including rev-0 chunks) is refused as a move destination on
//!   BOTH embedded and PostgreSQL targets
//! - `#132`: Pre-switch lexical index digest verification detects a deleted/corrupted target
//!   lexical index and refuses to retire the frozen source
//! - `#133`: Crash at `retire-mark` (`move.json` in `retiring`, before `store/` is deleted)
//!   causes `SqliteMemoryStore` reads (`get`, `erasures_after`) to fail with `StoreError::Retired`
//!   and before `memory.sqlite3`) blocks `SqliteMemoryStore` reads (`StoreError::Retired`)
//! - `#134`: Retained embedded `TantivyIndex` and LAZY `SqliteMemoryStore` handles remain bound to
//!   their original `store_id` and are refused (`StoreError::Retired`) even AFTER `switched`
//! - `#135`: Erasure outbox notices (`seq`, `ids`, `at`) and per-instance sweep cursors survive
//!   moves in BOTH directions (`embedded -> pg1` and `pg1 -> embedded`) without re-sweeping
//! - `#136`: Auxiliary-only memory state (`erase_requests` / `erase_dry_runs` with zero live or
//!   tombstoned memory records) moves cleanly into embedded via move-bound provisioning
//! - `#126`: A refused `store-move` does not register an empty schema on a fresh target PG backend.

use std::sync::Arc;

use serde_json::json;
use umbel_store::conformance::samples;
use umbel_store::memory::{
    AsOf, EraseDryRun, EraseRequest, Forget, ForgetSelector, MemoryClass, MemoryStore as _,
    ReadFlags, Retention, Sweep, erase_plan,
};
use umbel_store::{Expect, ReaderFilter, SearchIndex as _, StoreError};
use umbel_store_postgres::{FilesKeyring, Keyring, KeyringBackend, NAMING_KEY, SchemaName};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// 1. `#130`: `prepare_embedded_move_target` rechecks emptiness inside its `BEGIN IMMEDIATE`
///    transaction so a concurrent ordinary document writer can NEVER have an acknowledged write
///    silently deleted.
/// 2. `#131`: A destination holding ONLY a rev-0 lexical chunk (`replace` + `commit(0)`, 0 docs,
///    0 memory, 0 graph) is refused on BOTH embedded and PostgreSQL destinations.
/// 3. `#132`: Deleting `state/spaces/main/index` on a verified embedded target before switch fails
///    open with `STORE_CORRUPT` while leaving the frozen `pg1` source intact.
/// 4. `#126`: A refused `store-move` (source already frozen) does NOT register a schema on a fresh
///    target PG backend (`pg2`).
#[test]
fn embedded_prepare_atomic_emptiness_populated_index_target_and_switch_index_digest() {
    // --- Part A: `#130` atomic emptiness under concurrent writer race ---
    let emb_opts = umbel_store_embedded::StoreOptions::default();
    for round in 0..4u32 {
        let tmp = tempfile::tempdir().expect("race tempdir");
        let sdir = tmp.path().join("race");
        let verifier = test_move_record_verifier();
        let backend = umbel_store_embedded::EmbeddedBackend::new(tmp.path(), emb_opts)
            .with_move_record_verifier(verifier.clone());
        let opened = backend.open_space_in(&sdir, "race").expect("open race");
        let docs = Arc::clone(&opened.handle.documents);
        let sdir_prep = sdir.clone();
        let move_id = format!("mv-0123456789abcdef0123456789abcde{round}");
        let move_id_prep = move_id.clone();

        let writer_handle = std::thread::spawn(move || {
            let mut d = samples::document(
                "notes/raced",
                &["space"],
                "must never vanish once acked",
                "race-1",
            );
            d.space = "race".to_owned();
            d.envelope.space = "race".to_owned();
            docs.put_document(d, Expect::Absent)
        });
        let prep_res = umbel_store_embedded::prepare_embedded_move_target(
            &sdir_prep,
            "race",
            &move_id_prep,
            emb_opts,
            &verifier,
            |sid| {
                Ok(format!(
                    r#"{{"version":1,"id":"{move_id_prep}","space":"race","to":{{"backend":"embedded","storeId":"{sid}"}},"state":"copying"}}"#
                ))
            },
        );
        let write_res = writer_handle.join().expect("writer thread");
        match (write_res, prep_res) {
            (Ok(_), Err(StoreError::Invalid(_))) => {
                // Writer won: document MUST still exist on disk!
                let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
                let got = opened
                    .handle
                    .documents
                    .get_document("notes/raced", &reader)
                    .expect("read acked doc");
                assert!(
                    got.is_some(),
                    "acknowledged document was lost on round {round}"
                );
            }
            (Err(StoreError::Busy | StoreError::Retired { .. }), Ok(_)) => {
                // Prepare won: writer was cleanly rejected and zero docs landed in the new target.
                let conn = rusqlite::Connection::open_with_flags(
                    sdir.join("store/store.sqlite3"),
                    rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
                )
                .expect("open target store.sqlite3 ro");
                let n: i64 = conn
                    .query_row("SELECT COUNT(*) FROM documents", [], |r| r.get(0))
                    .expect("count target docs");
                assert_eq!(n, 0, "rejected writer must not land in prepared target");
            }
            (w, p) => {
                panic!(
                    "impossible race outcome on round {round}: write={w:?}, prepare={p:?} \
                     (either writer wins & prepare refuses non-empty, or prepare wins & writer gets Busy)"
                );
            }
        }
    }

    // --- Part B: `#131` populated rev-0 lexical index refused on both PG and embedded targets,
    //     `#132` switch rejects deleted target lexical index, `#126` refused move leaves pg2 clean ---
    let [pg1, pg2] = PgCluster::start_many().expect("start PostgreSQL clusters");
    let secrets = collect_secrets(&pg1, Some(&pg2), None);
    let ws = write_workspace("");
    let opts_cli = |main_backend: &'static str, with_pg2: bool| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: with_pg2.then_some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    init_and_certify_backends(ws.path(), &opts_cli("pg1", true), &["pg1", "pg2"], &secrets);

    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let naming = files_kr
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming");
    let schema_main = SchemaName::for_space(&naming, "main");
    let pg1_pool = runtime_pool(&pg1);

    // Seed ONLY a rev-0 lexical chunk in `pg1` (0 docs, 0 memory, 0 graph).
    let kr = Arc::new(Keyring::new(Arc::new(
        FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring 2"),
    )));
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
    let pg1_cache = tempfile::tempdir().expect("pg1 idx cache");
    let pg1_idx =
        umbel_store_postgres::PgIndex::open(ctx_pg1, pg1_cache.path(), Duration::from_secs(5))
            .expect("open pg1 index");
    {
        let mut w = pg1_idx.writer().expect("pg1 index writer");
        w.replace(
            &"notes/pg-only-chunk".to_owned(),
            vec![samples::chunk(
                "notes/pg-only-chunk",
                0,
                "PG Chunk",
                "pg destination already has lexical chunk",
                &["space"],
            )],
        )
        .expect("replace pg1 chunk");
        w.commit(0).expect("commit(0) pg1 chunk");
    }

    // `embedded -> pg1` MUST be refused because `pg1` has a non-empty lexical index (`#131`).
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded", true)));
    let (ref_pg_out, ref_pg_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0),
    );
    assert_no_secrets_leaked(&ref_pg_out, &secrets);
    assert!(
        !ref_pg_out.status.success(),
        "move into pg1 with rev-0 lexical chunk must fail: {ref_pg_json}"
    );
    assert_eq!(
        pg1_idx
            .indexed_docs(&ReaderFilter::derivation())
            .expect("pg1 indexed_docs"),
        vec!["notes/pg-only-chunk".to_owned()],
        "refused move must leave pg1 lexical chunk intact"
    );

    // Now seed ONLY a rev-0 lexical chunk in `embedded` and switch config to `pg1`.
    let emb_space_dir = ws.path().join("state/spaces/main");
    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&emb_space_dir, "main")
            .expect("open emb");
        let mut w = opened.handle.index.writer().expect("emb idx writer");
        w.replace(
            &"notes/emb-only-chunk".to_owned(),
            vec![samples::chunk(
                "notes/emb-only-chunk",
                0,
                "Emb Chunk",
                "embedded destination already has lexical chunk",
                &["space"],
            )],
        )
        .expect("replace emb chunk");
        w.commit(0).expect("commit(0) emb chunk");
    }

    // `pg1 -> embedded` MUST be refused because `embedded` has a non-empty lexical index (`#131`).
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1", true)));
    let (ref_emb_out, ref_emb_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 1_000),
    );
    assert_no_secrets_leaked(&ref_emb_out, &secrets);
    assert!(
        !ref_emb_out.status.success(),
        "move into embedded with rev-0 lexical chunk must fail: {ref_emb_json}"
    );

    // Clear embedded space dir so `pg1 -> embedded` can succeed cleanly and test `#132` + `#126`.
    std::fs::remove_dir_all(&emb_space_dir).expect("clear embedded space dir");
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 2_000),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move pg1 -> embedded failed: {mv_json}"
    );

    // `#126`: While `pg1` is frozen, attempting `store-move main --to pg2` MUST be refused
    // (`SPACE_MOVING`) AND MUST NOT create or register `schema_main` on `pg2`!
    let (ref_pg2_out, ref_pg2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg2"],
        Some(T0 + 2_500),
    );
    assert_no_secrets_leaked(&ref_pg2_out, &secrets);
    assert!(
        !ref_pg2_out.status.success() && ref_pg2_json["error"]["code"] == json!("SPACE_MOVING"),
        "move from frozen pg1 to pg2 must fail SPACE_MOVING: {ref_pg2_json}"
    );
    let pg2_reg_count: i64 = pg2
        .run_sql_socket(
            pg2.superuser(),
            pg2.database(),
            &format!(
                "SELECT COUNT(*) FROM umbel_meta.spaces WHERE schema_name = '{}';",
                schema_main.as_str()
            ),
        )
        .expect("query pg2 umbel_meta.spaces")
        .trim()
        .parse()
        .unwrap();
    assert_eq!(
        pg2_reg_count, 0,
        "refused store-move must NOT register an empty target schema on pg2"
    );

    // `#132`: Delete `state/spaces/main/index` on the verified embedded target BEFORE switch,
    // switch `umbel.toml` to `embedded`, and assert open fails with `STORE_CORRUPT` while `pg1`
    // remains frozen & unretired!
    std::fs::remove_dir_all(emb_space_dir.join("index"))
        .expect("delete verified target lexical index");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded", true)));
    let (sw_out, sw_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 3_000),
    );
    assert_no_secrets_leaked(&sw_out, &secrets);
    assert!(
        !sw_out.status.success() && sw_json["error"]["code"] == json!("STORE_CORRUPT"),
        "switch with deleted target lexical index must fail STORE_CORRUPT: {sw_json}"
    );
    let pg1_status = pg1
        .run_sql_socket(
            pg1.superuser(),
            pg1.database(),
            &format!(
                "SELECT frozen_move_id IS NOT NULL, retired_move_id IS NULL FROM {}.head WHERE id = 1;",
                schema_main.as_str()
            ),
        )
        .expect("query pg1 head");
    assert_eq!(
        pg1_status.trim(),
        "t|t",
        "failed lexical index switch check must keep frozen pg1 source intact and unretired"
    );
}

/// 1. `#133`: Crashing at `retire-mark` (`move.json` in `retiring` before `store/` is deleted)
///    causes `SqliteMemoryStore` reads (`get`, `erasures_after`) to fail with `StoreError::Retired`.
/// 2. `#134`: Retained embedded `TantivyIndex` and LAZY `SqliteMemoryStore` handles (opened before
///    `memory.sqlite3` exists) remain bound to the original incarnation and fail closed
///    (`StoreError::Retired`) even AFTER the replacement target transitions to `switched`.
#[test]
fn embedded_retire_store_db_crash_blocks_memory_read_and_retained_handles_post_switch() {
    let emb_opts = umbel_store_embedded::StoreOptions::default();

    // --- Part A: `#134` retained TantivyIndex + LAZY SqliteMemoryStore blocked AFTER `switched` ---
    {
        let tmp = tempfile::tempdir().expect("retained tempdir");
        let sdir = tmp.path().join("target");
        let verifier = test_move_record_verifier();
        let emb_backend = umbel_store_embedded::EmbeddedBackend::new(tmp.path(), emb_opts)
            .with_move_record_verifier(verifier.clone());
        let retained = emb_backend
            .open_space_in(&sdir, "target")
            .expect("open retained embedded handles");
        assert!(
            !sdir.join("store/memory.sqlite3").exists(),
            "memory.sqlite3 should start absent (lazy)"
        );

        let mv_id = "mv-0123456789abcdef0123456789abcd01";
        let new_sid = umbel_store_embedded::prepare_embedded_move_target(
            &sdir,
            "target",
            mv_id,
            emb_opts,
            &verifier,
            |sid| {
                Ok(format!(
                    r#"{{"version":1,"id":"{mv_id}","space":"target","to":{{"backend":"embedded","storeId":"{sid}"}},"state":"copying"}}"#
                ))
            },
        )
        .expect("prepare copying target");
        let verified_json = format!(
            r#"{{"version":1,"id":"{mv_id}","space":"target","to":{{"backend":"embedded","storeId":"{new_sid}"}},"state":"verified"}}"#
        );
        umbel_store_embedded::transition_embedded_move_record_cas(
            &sdir,
            "target",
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
            r#"{{"version":1,"id":"{mv_id}","space":"target","to":{{"backend":"embedded","storeId":"{new_sid}"}},"state":"switched"}}"#
        );
        umbel_store_embedded::transition_embedded_move_record_cas(
            &sdir,
            "target",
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

        let idx_err = retained
            .handle
            .index
            .writer()
            .err()
            .expect("retained TantivyIndex::writer must fail even after switched");
        assert!(
            matches!(idx_err, StoreError::Retired { .. }),
            "expected Retired for retained TantivyIndex post-switch (D240), got {idx_err:?}"
        );
        let mut rogue_mem =
            samples::memory_entry(1, "human:ada", &["space"], "rogue-lazy", "must fail");
        rogue_mem.scope.space = "target".to_owned();
        rogue_mem.envelope.space = "target".to_owned();
        rogue_mem.class = MemoryClass::Semantic;
        samples::agree(&mut rogue_mem);
        let mem_err = retained
            .handle
            .memory
            .write(samples::memory_batch(T0, vec![rogue_mem]))
            .expect_err("retained lazy SqliteMemoryStore must fail even after switched");
        assert!(
            matches!(mem_err, StoreError::Retired { .. }),
            "expected Retired for retained lazy SqliteMemoryStore post-switch (D240), got {mem_err:?}"
        );
        assert!(
            !sdir.join("store/memory.sqlite3").exists(),
            "rejected lazy MemoryStore write must NOT provision memory.sqlite3"
        );
    }

    // --- Part B: `#133` crash at `retire-mark` blocks SqliteMemoryStore reads ---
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
            .expect("open emb");
        let mut mw = samples::memory_entry(1, "human:ada", &["space"], "m-retire", "secret note");
        mw.scope.space = "main".to_owned();
        mw.envelope.space = "main".to_owned();
        mw.class = MemoryClass::Semantic;
        samples::agree(&mut mw);
        opened
            .handle
            .memory
            .write(samples::memory_batch(T0, vec![mw]))
            .expect("write embedded memory");
        Arc::clone(&opened.handle.memory)
    };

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

    // Switch config to `pg1` and crash right after D240 `move.json` enters `retiring` (before
    // `store/` keys or DB files are destroyed)!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let _ = spawn_umbel_crash(
        ws.path(),
        &["call", "store-show", "space=main"],
        "retire-mark",
        Some(T0 + 1_000),
        &secrets,
    );

    // Verify `move.json` is `retiring` and `store/memory.sqlite3` is still present before resume.
    let mf_retiring: Value = serde_json::from_slice(
        &std::fs::read(space_dir.join("move.json")).expect("read retiring move.json"),
    )
    .expect("parse retiring move.json");
    assert_eq!(mf_retiring["state"], json!("retiring"));
    assert!(space_dir.join("store/memory.sqlite3").is_file());
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let get_err = retained_mem
        .get(
            "m-retire",
            AsOf::at(T0 + 2_000),
            ReadFlags::at(T0 + 2_000),
            &reader,
        )
        .expect_err("retained SqliteMemoryStore::get must fail Retired after store.sqlite3 mark");
    assert!(
        matches!(get_err, StoreError::Retired { .. }),
        "expected StoreError::Retired on get, got {get_err:?}"
    );
    let outbox_err = retained_mem
        .erasures_after("inst-a", 10)
        .expect_err("retained SqliteMemoryStore::erasures_after must fail Retired");
    assert!(
        matches!(outbox_err, StoreError::Retired { .. }),
        "expected StoreError::Retired on erasures_after, got {outbox_err:?}"
    );
}

/// 1. `#135`: Erasure outbox notices (`seq`, `ids`, `at`) and per-instance sweep cursors
///    (`erasure_swept`) survive moves in BOTH directions (`embedded -> pg1` and `pg1 -> embedded`)
///    so caught-up instances never re-sweep and lagging instances see only unread notices.
/// 2. `#136`: Auxiliary-only memory state (`erase_requests` + `erase_dry_runs` with zero live or
///    tombstoned memory records) moves cleanly `pg1 -> embedded` via move-bound provisioning.
#[test]
fn erasure_outbox_progress_and_aux_only_embedded_move_preserved() {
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

    // --- Part A: `#135` erasure outbox & sweep cursors survive `embedded -> pg1 -> embedded` ---
    let (id1, id2) = {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb");
        let mut m1 = samples::memory_entry(1, "human:ada", &["space"], "mem-outbox-1", "first");
        m1.scope.space = "main".to_owned();
        m1.envelope.space = "main".to_owned();
        m1.class = MemoryClass::Semantic;
        samples::agree(&mut m1);
        let mut m2 = samples::memory_entry(2, "human:ada", &["space"], "mem-outbox-2", "second");
        m2.scope.space = "main".to_owned();
        m2.envelope.space = "main".to_owned();
        m2.class = MemoryClass::Semantic;
        samples::agree(&mut m2);
        let r1 = opened
            .handle
            .memory
            .write(samples::memory_batch(T0, vec![m1]))
            .expect("write m1");
        let r2 = opened
            .handle
            .memory
            .write(samples::memory_batch(T0 + 5, vec![m2]))
            .expect("write m2");
        let id1 = r1.entries[0].id.clone();
        let id2 = r2.entries[0].id.clone();
        opened
            .handle
            .memory
            .forget(Forget {
                owner: "human:ada".to_owned(),
                equivalents: Vec::new(),
                selector: ForgetSelector::Ids(vec![id1.clone()]),
                at: T0 + 10,
                trace_id: Some("forget-1".to_owned()),
            })
            .expect("forget id1");
        opened
            .handle
            .memory
            .forget(Forget {
                owner: "human:ada".to_owned(),
                equivalents: Vec::new(),
                selector: ForgetSelector::Ids(vec![id2.clone()]),
                at: T0 + 20,
                trace_id: Some("forget-2".to_owned()),
            })
            .expect("forget id2");
        opened
            .handle
            .memory
            .erasure_swept("inst-caught-up", 2)
            .expect("ack caught-up");
        opened
            .handle
            .memory
            .erasure_swept("inst-lagging", 1)
            .expect("ack lagging");
        (id1, id2)
    };
    let _ = id1;

    // Move `embedded -> pg1` and switch.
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

    // Inspect PG erasure outbox directly: caught-up is empty, lagging gets exact seq 2!
    let pg1_pool = runtime_pool(&pg1);
    let ctx_pg1 = umbel_store_postgres::PgSpaceContext::new(
        pg1_pool,
        Arc::clone(&kr),
        "pg1",
        "main",
        schema_main.clone(),
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let pg1_mem = umbel_store_postgres::PgMemoryStore::new(ctx_pg1.clone());
    assert!(
        pg1_mem
            .erasures_after("inst-caught-up", 10)
            .expect("pg caught-up")
            .is_empty(),
        "caught-up instance must NOT re-sweep after embedded -> pg1 move"
    );
    let pg_lagging = pg1_mem
        .erasures_after("inst-lagging", 10)
        .expect("pg lagging");
    assert_eq!(pg_lagging.len(), 1, "expected 1 unread notice on pg1");
    assert_eq!(pg_lagging[0].seq, 2);
    assert_eq!(pg_lagging[0].ids, vec![id2.clone()]);
    assert_eq!(pg_lagging[0].at, T0 + 20);

    // Move `pg1 -> embedded` and switch back: exact same outbox state must survive!
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 300),
    );
    assert_no_secrets_leaked(&mv2_out, &secrets);
    assert!(
        mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"),
        "move pg1 -> embedded failed: {mv2_json}"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (sw2_out, sw2_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 400),
    );
    assert!(
        sw2_out.status.success(),
        "switch back to embedded failed: {sw2_json}"
    );

    {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
                .with_move_record_verifier(test_move_record_verifier());
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb after reverse move");
        assert!(
            opened
                .handle
                .memory
                .erasures_after("inst-caught-up", 10)
                .expect("emb caught-up")
                .is_empty(),
            "caught-up instance must NOT re-sweep after pg1 -> embedded move"
        );
        let emb_lagging = opened
            .handle
            .memory
            .erasures_after("inst-lagging", 10)
            .expect("emb lagging");
        assert_eq!(emb_lagging.len(), 1, "expected 1 unread notice on embedded");
        assert_eq!(emb_lagging[0].seq, 2);
        assert_eq!(emb_lagging[0].ids, vec![id2]);
        assert_eq!(emb_lagging[0].at, T0 + 20);
    }

    // --- Part B: `#136` aux-only memory state (0 live/tombstoned records) moves `pg1 -> embedded` ---
    let ws2 = write_workspace("");
    let pg_aux = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
        .expect("start pg_aux");
    let secrets2 = collect_secrets(&pg_aux, None, None);
    let opts2 = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg_aux,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    init_and_certify_backends(ws2.path(), &opts2("pg1"), &["pg1"], &secrets2);

    let kr2_files =
        FilesKeyring::open(ws2.path().join("state/keys/keyring")).expect("open keyring aux");
    let naming2 = kr2_files
        .get_or_create_long_lived(NAMING_KEY)
        .expect("naming aux");
    let schema_aux = SchemaName::for_space(&naming2, "main");
    let kr2 = Arc::new(Keyring::new(Arc::new(
        FilesKeyring::open(ws2.path().join("state/keys/keyring")).expect("open keyring aux 2"),
    )));
    let ctx_aux = umbel_store_postgres::PgSpaceContext::new(
        runtime_pool(&pg_aux),
        kr2,
        "pg1",
        "main",
        schema_aux,
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    ctx_aux
        .key_admin()
        .initialize_epoch()
        .expect("init aux epoch");
    let pg_aux_mem = umbel_store_postgres::PgMemoryStore::new(ctx_aux);
    // Write 1 episodic memory record and sweep it past retention so PG has `head.memory_rev > 0`
    // with ZERO live memory records and ZERO tombstones — leaving ONLY auxiliary erase state!
    let mut tmp_mem = samples::memory_entry(1, "human:ada", &["space"], "swept-1", "temporary");
    tmp_mem.scope.space = "main".to_owned();
    tmp_mem.envelope.space = "main".to_owned();
    tmp_mem.class = MemoryClass::Episodic;
    tmp_mem.valid_from = T0 - 400 * 86_400_000;
    tmp_mem.expires_at = T0 - 300 * 86_400_000;
    samples::agree(&mut tmp_mem);
    pg_aux_mem
        .write(samples::memory_batch(T0 - 400 * 86_400_000, vec![tmp_mem]))
        .expect("write temporary episodic memory");
    let swept = pg_aux_mem
        .sweep(Sweep {
            now: T0,
            limit: 10,
            retention: Retention::default(),
        })
        .expect("sweep temporary memory");
    assert_eq!(swept.purged, 1, "expected temporary memory to be purged");
    let empty_plan = erase_plan(&[]);
    pg_aux_mem
        .erase_dry_run_record(EraseDryRun {
            eraser: "human:bo".to_owned(),
            target: "human:cy".to_owned(),
            plan: empty_plan.clone(),
            at: T0,
            expires_at: T0 + 30 * 60_000,
        })
        .expect("seed aux-only dry run on pg1");
    pg_aux_mem
        .erase_request_create(
            EraseRequest {
                id: "x-0123456789abcdef6666".to_owned(),
                target: "human:cy".to_owned(),
                plan: empty_plan,
                first: "human:ada".to_owned(),
                at: T0,
                expires_at: T0 + 30 * 60_000,
            },
            T0,
        )
        .expect("seed aux-only erase request on pg1");

    // Move `pg1 -> embedded` when embedded has NO `memory.sqlite3` and PG has ZERO memory records!
    write_toml(ws2.path(), &render_move_toml(&opts2("pg1")));
    let (mv_aux_out, mv_aux_json) = run_umbel_json_at(
        ws2.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 1_000),
    );
    assert_no_secrets_leaked(&mv_aux_out, &secrets2);
    assert!(
        mv_aux_out.status.success() && mv_aux_json["data"]["state"] == json!("verified"),
        "aux-only memory move pg1 -> embedded must succeed: {mv_aux_json}"
    );
    write_toml(ws2.path(), &render_move_toml(&opts2("embedded")));
    let (sw_aux_out, sw_aux_json) = run_umbel_json_at(
        ws2.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 2_000),
    );
    assert!(
        sw_aux_out.status.success(),
        "switch aux-only embedded target failed: {sw_aux_json}"
    );
    let verifier = test_move_record_verifier();
    let aux_after = umbel_store_embedded::export_embedded_move_aux(
        &ws2.path().join("state/spaces/main"),
        "main",
        emb_opts,
        T0 + 2_000,
        None,
        None,
        Some(&verifier),
    )
    .expect("export embedded aux after switch");
    assert_eq!(aux_after.erase_requests.len(), 1);
    assert_eq!(aux_after.erase_requests[0].id, "x-0123456789abcdef6666");
    assert_eq!(aux_after.erase_dry_runs.len(), 1);
    assert_eq!(aux_after.erase_dry_runs[0].eraser, "human:bo");
}
