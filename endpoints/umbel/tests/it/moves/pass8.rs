//! Pass 8 regression tests for space moves (#3319):
//! - `#161`: Legacy embedded store whose forgets predate `erasure_log` preserves pending erasure
//!   notices across `embedded -> pg1`
//! - `#162`: Retained lazy `MemoryPool::read` cannot read an unswitched `copying`/`verified`
//!   embedded target even after `import_in_progress` clears
//! - `#163`: An `i64::MAX` acknowledgement cursor in `erasure_swept` does NOT exhaust SQLite
//!   `AUTOINCREMENT` on `erasure_log` after moving `pg1 -> embedded`
//! - `#164`: Aborting an embedded freeze crashed after `memory.sqlite3` mark (before `frozen.json`
//!   and `store.sqlite3`) clears the memory freeze and reports `sourceThawed: true`
//! - `#165`: A failed pre-read snapshot on a memory-only embedded space thaws `store.sqlite3`
//!   using the newly opened document `store_id` instead of leaving the source frozen
//! - `#166`: A warm host caching an initially-absent lazy memory handle keeps a fresh handle when
//!   a documents-only move switches to an `mv:` embedded store (no permanent `STORE_BUSY`)
//! - `#167`: A supported schema v1 embedded document store (`store-v1.sql`), once `umbel workspace
//!   migrate` collapses it (D259), opens and migrates
//!   cleanly when a PostgreSQL backend is declared in `umbel.toml`.

use std::sync::Arc;

use serde_json::json;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, Forget, ForgetSelector, MemoryClass, MemoryStore as _, ReadFlags};
use umbel_store::{ReaderFilter, StoreError};
use umbel_store_postgres::{FilesKeyring, Keyring, KeyringBackend, NAMING_KEY, SchemaName};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

/// 1. `#161`: Legacy embedded store with tombstones and NO `erasure_log` table preserves its
///    pending erasure notice across `embedded -> pg1`.
/// 2. `#163`: Moving an `i64::MAX` acknowledgement cursor from `pg1 -> embedded` does NOT exhaust
///    `erasure_log` `AUTOINCREMENT` — subsequent forgets succeed on `embedded` with `seq = 2`.
/// 3. `#162`: A retained lazy `SqliteMemoryStore` handle opened before `prepare_embedded_move_target`
///    fails with `StoreError::Busy` when reading an unswitched `verified` embedded target after
///    `import_in_progress` clears.
#[test]
fn legacy_pre_log_outbox_max_cursor_and_retained_lazy_read_blocked() {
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

    // --- Part A: `#161` legacy embedded store whose forgets predate `erasure_log` ---
    let forgotten_id = {
        let emb_backend =
            umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts);
        let opened = emb_backend
            .open_space_in(&space_dir, "main")
            .expect("open emb");
        let mut m1 = samples::memory_entry(1, "human:ada", &["space"], "legacy-forget", "secret");
        m1.scope.space = "main".to_owned();
        m1.envelope.space = "main".to_owned();
        m1.class = MemoryClass::Semantic;
        samples::agree(&mut m1);
        let r1 = opened
            .handle
            .memory
            .write(samples::memory_batch(T0, vec![m1]))
            .expect("write m1");
        let id1 = r1.entries[0].id.clone();
        opened
            .handle
            .memory
            .forget(Forget {
                owner: "human:ada".to_owned(),
                equivalents: Vec::new(),
                selector: ForgetSelector::Ids(vec![id1.clone()]),
                at: T0 + 10,
                trace_id: Some("legacy-f1".to_owned()),
            })
            .expect("forget id1");
        id1
    };
    // Simulate a legacy pre-`erasure_log` database (tombstone exists, `erasure_log` absent).
    {
        let conn = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3"))
            .expect("open memory.sqlite3");
        conn.execute_batch("DROP TABLE erasure_log; DROP TABLE erasure_swept;")
            .expect("drop erasure tables for legacy fixture");
    }

    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert_no_secrets_leaked(&mv1_out, &secrets);
    assert!(
        mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"),
        "move legacy embedded -> pg1 failed: {mv1_json}"
    );
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (sw1_out, sw1_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 200),
    );
    assert!(sw1_out.status.success(), "switch to pg1 failed: {sw1_json}");

    let ctx_pg1 = umbel_store_postgres::PgSpaceContext::new(
        runtime_pool(&pg1),
        Arc::clone(&kr),
        "pg1",
        "main",
        schema_main,
        umbel_store_postgres::DEFAULT_ROTATE_HOURS,
    );
    let pg1_mem = umbel_store_postgres::PgMemoryStore::new(ctx_pg1);
    let notices = pg1_mem
        .erasures_after("inst-new-sweeper", 10)
        .expect("pg1 erasures_after");
    assert_eq!(
        notices.len(),
        1,
        "legacy tombstone notice MUST survive embedded -> pg1 move"
    );
    assert_eq!(notices[0].ids, vec![forgotten_id]);

    // --- Part B: `#163` `i64::MAX` cursor + `#162` retained lazy read blocked on unswitched target ---
    // Write a live memory record on `pg1` AND acknowledge `i64::MAX` for an instance.
    let mut m_live = samples::memory_entry(2, "human:ada", &["space"], "live-pg", "live note");
    m_live.scope.space = "main".to_owned();
    m_live.envelope.space = "main".to_owned();
    m_live.class = MemoryClass::Semantic;
    samples::agree(&mut m_live);
    let live_id = pg1_mem
        .write(samples::memory_batch(T0 + 250, vec![m_live]))
        .expect("write live on pg1")
        .entries[0]
        .id
        .clone();
    pg1_mem
        .erasure_swept("inst-max-cursor", i64::MAX)
        .expect("ack i64::MAX on pg1");

    // Clear retired embedded dir and retain a lazy `SqliteMemoryStore` handle BEFORE moving back!
    std::fs::remove_dir_all(&space_dir).expect("clear retired embedded dir");
    let retained_lazy_mem =
        umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", emb_opts)
            .expect("retain lazy memory handle before move")
            .with_move_record_verifier(test_move_record_verifier());

    // Move `pg1 -> embedded` (`verified`, NOT YET SWITCHED!):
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

    // `#162`: `import_in_progress` is now cleared, `memory.sqlite3` exists, target is `verified`
    // (unswitched). Retained lazy `SqliteMemoryStore::get` MUST fail with `StoreError::Busy`!
    let reader = ReaderFilter::tokens(vec!["space".to_owned()]).expect("reader");
    let read_err = retained_lazy_mem
        .get(
            &live_id,
            AsOf::at(T0 + 350),
            ReadFlags::at(T0 + 350),
            &reader,
        )
        .expect_err("retained lazy MemoryStore::get MUST reject unswitched verified target");
    assert!(
        matches!(read_err, StoreError::Busy),
        "expected StoreError::Busy on unswitched target read, got {read_err:?}"
    );

    // Switch to `embedded` and forget `live_id` (`#163`): MUST succeed with seq == 2 (NOT SQLITE_FULL)!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (sw2_out, sw2_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 400),
    );
    assert!(
        sw2_out.status.success(),
        "switch to embedded failed: {sw2_json}"
    );
    let emb_backend =
        umbel_store_embedded::EmbeddedBackend::new(ws.path().join("state/spaces"), emb_opts)
            .with_move_record_verifier(test_move_record_verifier());
    let fresh_emb = emb_backend
        .open_space_in(&space_dir, "main")
        .expect("open fresh embedded space after switch");
    let fresh_emb_mem = fresh_emb.handle.memory;
    fresh_emb_mem
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![live_id.clone()]),
            at: T0 + 450,
            trace_id: Some("post-max-ack-forget".to_owned()),
        })
        .expect("forget after i64::MAX cursor move must NOT exhaust AUTOINCREMENT");
    let emb_notices = fresh_emb_mem
        .erasures_after("inst-new-sweeper", 10)
        .expect("emb erasures_after");
    assert_eq!(emb_notices.len(), 2);
    assert_eq!(emb_notices[1].seq, 2);
    assert_eq!(emb_notices[1].ids, vec![live_id]);
}

/// 1. `#164`: Aborting an embedded freeze crashed after `memory.sqlite3` mark (before `frozen.json`
///    and `store.sqlite3`) clears the memory freeze and reports `sourceThawed: true`.
/// 2. `#165`: A failed pre-read snapshot on a memory-only embedded space thaws `store.sqlite3`
///    using the newly opened document `store_id` instead of leaving the source frozen.
/// 3. `#166`: A warm host caching an initially-absent lazy memory handle accepts memory writes
///    after a documents-only move switches to an `mv:` embedded store.
/// 4. `#167`: A supported schema v1 embedded document store (`store-v1.sql`) opens and migrates
///    cleanly when `[backends.pg1]` is configured.
#[test]
fn partial_memory_freeze_abort_preread_thaw_warm_host_mv_and_v1_migration() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let emb_opts = umbel_store_embedded::StoreOptions::default();

    // --- Part A: `#164` partial freeze in `memory.sqlite3` only ---
    {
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
        {
            let emb_backend = umbel_store_embedded::EmbeddedBackend::new(
                ws.path().join("state/spaces"),
                emb_opts,
            );
            let opened = emb_backend
                .open_space_in(&space_dir, "main")
                .expect("open emb");
            let mut m = samples::memory_entry(1, "human:ada", &["space"], "s", "t");
            m.scope.space = "main".to_owned();
            m.envelope.space = "main".to_owned();
            m.class = MemoryClass::Semantic;
            samples::agree(&mut m);
            opened
                .handle
                .memory
                .write(samples::memory_batch(T0, vec![m]))
                .expect("write mem");
        }
        // Inject `meta.move_frozen` ONLY into `memory.sqlite3` (no `frozen.json`, no
        // `store.sqlite3` `meta.move_frozen`), reproducing a crash mid-`freeze()`!
        {
            let conn = rusqlite::Connection::open(space_dir.join("store/memory.sqlite3"))
                .expect("open memory.sqlite3");
            let freeze_json = r#"{"moveId":"mv-0123456789abcdef0123456789abcd44","targetBackend":"pg1","frozenAt":"2026-12-01T10:00:00.000Z"}"#;
            conn.execute(
                "INSERT OR REPLACE INTO meta (key, value) VALUES ('move_frozen', ?1)",
                [freeze_json],
            )
            .expect("inject memory-only move_frozen");
        }
        write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
        let (ab_out, ab_json) =
            run_umbel_json_at(ws.path(), &["store", "move-abort", "main"], Some(T0 + 500));
        assert_no_secrets_leaked(&ab_out, &secrets);
        assert!(
            ab_out.status.success()
                && ab_json["data"]["state"] == json!("aborted")
                && ab_json["data"]["sourceThawed"] == json!(true),
            "abort of partial memory freeze must thaw memory and report sourceThawed=true: {ab_json}"
        );
        // Verify memory writes now succeed on `embedded`!
        let fresh_mem = umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", emb_opts)
            .expect("reopen memory");
        let mut m2 = samples::memory_entry(2, "human:ada", &["space"], "after-abort", "works");
        m2.scope.space = "main".to_owned();
        m2.envelope.space = "main".to_owned();
        m2.class = MemoryClass::Semantic;
        samples::agree(&mut m2);
        fresh_mem
            .write(samples::memory_batch(T0 + 600, vec![m2]))
            .expect("memory write after aborting partial memory freeze must succeed");
    }

    // --- Part B: `#165` memory-only source whose pre-read fails thaws `store.sqlite3` ---
    {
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
        // Seed memory-only space (NO `store.sqlite3` yet), then corrupt `memory.keys` so
        // `snapshot()` in Phase A pre-read fails AFTER `open_stores_on_backend` created
        // `store.sqlite3` and `freeze()` froze it!
        {
            let mem = umbel_store_embedded::SqliteMemoryStore::open(&space_dir, "main", emb_opts)
                .expect("open mem-only");
            let mut m = samples::memory_entry(1, "human:ada", &["space"], "m", "body");
            m.scope.space = "main".to_owned();
            m.envelope.space = "main".to_owned();
            m.class = MemoryClass::Semantic;
            samples::agree(&mut m);
            mem.write(samples::memory_batch(T0, vec![m]))
                .expect("write mem");
        }
        assert!(!space_dir.join("store/store.sqlite3").exists());
        write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));

        // Pause AFTER `freeze()` commits durably (`move-after-freeze`) so we confirm the source
        // actually froze `store.sqlite3` + `memory.sqlite3`, then remove `memory.keys` so Phase A's
        // `snapshot()` pre-read fails and exercises the post-freeze thaw cleanup path!
        let pause_dir = tempfile::tempdir().expect("pause dir");
        let (mut child, go_file) = spawn_umbel_paused(
            ws.path(),
            &["store", "move", "main", "--to", "pg1"],
            "move-after-freeze",
            pause_dir.path(),
            Some(T0),
        );
        let st_frozen = umbel_store_embedded::inspect_embedded_move_state(&space_dir, emb_opts)
            .expect("inspect paused frozen source");
        assert!(
            space_dir.join("frozen.json").exists() && st_frozen.frozen.is_some(),
            "precondition: source must be durably frozen at move-after-freeze before injecting snapshot failure: {st_frozen:?}"
        );
        std::fs::remove_file(space_dir.join("store/memory.keys")).expect("remove memory.keys");
        assert!(
            child.try_wait().expect("poll paused move").is_none(),
            "paused move child must still be waiting before releasing .go"
        );
        std::fs::write(&go_file, b"go\n").expect("release move-after-freeze");
        let mv_out = child.wait_with_output().expect("wait paused move");
        let mv_json: serde_json::Value =
            serde_json::from_slice(&mv_out.stdout).expect("parse failed move json");
        assert!(
            !mv_out.status.success() && mv_json["success"] == json!(false),
            "move with missing memory.keys after freeze must fail pre-read: {mv_json}"
        );
        let st_after = umbel_store_embedded::inspect_embedded_move_state(&space_dir, emb_opts)
            .expect("inspect after failed pre-read");
        assert!(
            !space_dir.join("frozen.json").exists() && st_after.frozen.is_none(),
            "failed pre-read on memory-only source MUST thaw store.sqlite3 (not leave frozen): {st_after:?}"
        );
    }

    // --- Part C: `#166` warm host caching absent lazy memory handle works after docs-only move ---
    {
        let pg_warm = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
            .expect("start pg_warm");
        let secrets_w = collect_secrets(&pg_warm, None, None);
        let ws = write_workspace("");
        let opts_cli = |main_backend: &'static str| MoveTomlOpts {
            main_backend,
            pg1: &pg_warm,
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
        init_and_certify_backends(ws.path(), &opts_cli("pg1"), &["pg1"], &secrets_w);

        // Open a WARM host configured for `embedded` while both backends are empty (neither
        // embedded DB exists on disk) and call `mem-read` so `EmbeddedStores` caches an
        // initially-absent lazy memory handle under `(None, None)`.
        let emb_dir = ws.path().join("state/spaces/main");
        assert!(!emb_dir.join("store/store.sqlite3").exists());
        assert!(!emb_dir.join("store/memory.sqlite3").exists());
        write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
        let warm_host = seal_probes_at(ws.path(), T0);
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("rt");
        rt.block_on(async {
            let r = call(
                &warm_host,
                human("ada"),
                "mem-read",
                json!({ "space": "main", "args": { "op": "recall", "query": "anything" } }),
            )
            .await;
            assert_eq!(
                r.error.as_ref().map(|e| e.code.as_str()),
                Some("NOT_PROVISIONED"),
                "initial empty recall on warm host should cache lazy memory handle and return NOT_PROVISIONED: {r:?}"
            );
        });

        // Now seed docs-only space on `pg1`.
        write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
        rt.block_on(async {
            let host_pg = seal_probes_at(ws.path(), T0 + 1_000);
            let dw = call(
                &host_pg,
                agent("writer"),
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-put",
                    "args": { "id": "notes/warm", "text": "docs only move", "access": ["space"] }
                }),
            )
            .await;
            assert!(dw.success, "seed pg1 doc failed: {dw:?}");
        });

        // Now move `pg1 -> embedded` (`verified`) via CLI, and switch `umbel.toml` -> `embedded`.
        write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
        let (mv_out, mv_json) = run_umbel_json_at(
            ws.path(),
            &["store", "move", "main", "--to", "embedded"],
            Some(T0 + 2_000),
        );
        assert!(
            mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
            "move pg1 -> embedded failed: {mv_json}"
        );
        write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
        // Complete switch via CLI so `embedded` is `switched`/`retired` with `mv:` `store_id`.
        let (sw_out, sw_json) = run_umbel_json_at(
            ws.path(),
            &["call", "store-show", "space=main"],
            Some(T0 + 2_500),
        );
        assert!(sw_out.status.success(), "switch failed: {sw_json}");
        write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));

        // On the SAME `warm_host`, read doc (triggers `EmbeddedStores::space()` seeing new `mv:`
        // `store_id`) AND then write memory (`mem-remember`) — MUST SUCCEED (NOT STORE_BUSY)!
        rt.block_on(async {
            let dg = call(
                &warm_host,
                human("ada"),
                "sp-read",
                json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/warm" } }),
            )
            .await;
            assert!(dg.success, "warm host doc-get failed: {dg:?}");

            let mw = call(
                &warm_host,
                human("ada"),
                "mem-remember",
                json!({
                    "space": "main",
                    "args": { "n": 1, "subject": "after-mv", "text": "warm host memory write works", "tags": ["t"] }
                }),
            )
            .await;
            assert!(
                mw.success,
                "warm host memory write after docs-only move MUST succeed (not STORE_BUSY): {mw:?}"
            );
        });
    }

    // --- Part D: `#167` schema v1 embedded document store migrates cleanly with `[backends.pg1]` ---
    {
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
        let store_dir = ws.path().join("state/spaces/main/store");
        std::fs::create_dir_all(&store_dir).expect("mkdir store");
        let v1_sql = include_str!("../../../store-embedded/tests/fixtures/store-v1.sql");
        {
            let conn = rusqlite::Connection::open(store_dir.join("store.sqlite3"))
                .expect("create v1 store.sqlite3");
            conn.execute_batch(v1_sql).expect("apply store-v1.sql");
            // Ensure empty v1 store (so `is_store_tx_empty` reaches past `documents`/`records`!).
            conn.execute_batch("DELETE FROM documents; DELETE FROM records; DELETE FROM changes;")
                .expect("empty v1 store");
        }
        write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
        // Its store traits are version 3, from before the collapse to one version (D259,
        // #1931): `umbel workspace migrate` brings it forward first, `[backends.pg1]` declared
        // and no space on it.
        let (mig_out, mig_json) = run_umbel_json_at(
            ws.path(),
            &["workspace", "migrate", "backup=before-migrate"],
            Some(T0),
        );
        assert_no_secrets_leaked(&mig_out, &secrets);
        assert!(
            mig_out.status.success(),
            "a v1 embedded store must migrate with [backends.pg1] declared: {mig_json}"
        );
        let (show_out, show_json) =
            run_umbel_json_at(ws.path(), &["call", "store-show", "space=main"], Some(T0));
        assert_no_secrets_leaked(&show_out, &secrets);
        assert!(
            show_out.status.success(),
            "supported v1 embedded store must open and migrate cleanly with [backends.pg1]: {show_json}"
        );
    }
}
