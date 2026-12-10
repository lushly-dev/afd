//! Pass 11 whole-diff review regression tests:
//! - `#199`: An old embedded snapshot holding `handle.lock` during retirement must not keep the
//!   switched PostgreSQL target unavailable; cleanup completes on the next open once the lock drops.
//! - `#200`: `prepare_embedded_move_target` rolling forward an incomplete retirement must preserve
//!   `aborted = true` and the signed `moveRecord` in `move.json`.
//! - `#202` / `#194`: Fast reconciliation (`MoveState::Retired`) and embedded
//!   `load_verified_move_record` must fail closed when `rec.to.backend` or `rec.space` disagrees.
//! - `#197`: Cold PostgreSQL open rejects an unapproved replacement incarnation via
//!   `open_space_checked` and retries reconciliation instead of serving it.
//! - `#205`: Freeze-expiry abort suggestion names `store.max_freeze_minutes`.

use std::fs::OpenOptions;

use serde_json::json;
use umbel_store::conformance::CertificationScope;
use umbel_store::{RetiredMark, StoreError};
use umbel_store_embedded::{
    StoreOptions, inspect_embedded_move_state, prepare_embedded_move_target,
    retire_embedded_space_dir_with_record, transition_embedded_move_record_cas,
};
use umbel_store_postgres::{FilesKeyring, Keyring, NAMING_KEY, SchemaName};
use umbel_testkit_pg::PgCluster;

use super::{
    HANDLE_LOCK_PG_TIMEOUT_MS, MoveTomlOpts, T0, call, certify_cluster_with_scope, human,
    render_move_toml, run_umbel_json_at, seal_probes_at, seed_rich_space,
    test_move_record_verifier, write_toml,
};
use crate::backends_pg::{
    assert_no_secrets_leaked, collect_secrets, runtime_pool, write_workspace,
};

/// `#199`: While another process holds `handle.lock` shared on the old embedded source (e.g. an
/// active `SpaceSnapshot`), opening the switched `pg1` target commits the source's durable
/// retirement mark (`completed: false`) and immediately serves `pg1` reads and writes. Once
/// `handle.lock` is released, the next open finishes physical cleanup (`completed: true`) and
/// advances the target move record from `switched` to `retired`.
#[tokio::test]
async fn switched_pg_target_serves_while_old_embedded_snapshot_holds_handle_lock() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let render_with_timeout = |main_backend: &str, include_probes: bool| {
        let mut toml = render_move_toml(&MoveTomlOpts {
            main_backend,
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes,
        });
        toml = toml.replacen(
            "[store]\n",
            &format!("[store]\nlock_timeout_ms = {HANDLE_LOCK_PG_TIMEOUT_MS}\n"),
            1,
        );
        toml
    };

    write_toml(ws.path(), &render_with_timeout("embedded", false));
    let (init_out, init_json) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success(), "store-init failed: {init_json}");
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(ws.path(), &render_with_timeout("embedded", true));
    let host_src = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_src, "main").await;
    drop(host_src);

    write_toml(ws.path(), &render_with_timeout("embedded", false));
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "store-move embedded -> pg1 failed: {mv_json}"
    );
    let move_id = mv_json["data"]["moveId"]
        .as_str()
        .expect("moveId")
        .to_owned();

    // Phase 1 (D240): holding `handle.lock` BEFORE `retire` starts is a pre-check failure that
    // mutates NOTHING on the old embedded source (`move.json` is not written) and refuses to serve
    // `pg1` (`STORE_BUSY`) until `handle.lock` drops so an unretired source cannot stay active.
    let space_dir = ws.path().join("state/spaces/main");
    let handle_lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .expect("open handle.lock");
    handle_lock
        .lock_shared()
        .expect("acquire shared handle.lock");

    write_toml(ws.path(), &render_with_timeout("pg1", true));
    let host_pre = seal_probes_at(ws.path(), T0 + 180);
    let pre_res = call(
        &host_pre,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert_eq!(
        pre_res.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_BUSY"),
        "D240 pre-retire handle.lock contention must fail closed with STORE_BUSY: {pre_res:?}"
    );
    drop(host_pre);
    assert!(
        !space_dir.join("move.json").exists(),
        "D240 pre-check handle.lock failure must mutate nothing on embedded source"
    );

    // Phase 2 (`#199` / `#212`): release `handle.lock`, crash right after `retire-mark` so
    // embedded `move.json` is durably `retiring` (`completed: false`), then re-acquire
    // `handle.lock` to simulate an old snapshot pinning physical cleanup. Now `pg1` MUST serve
    // reads and writes immediately while leaving `pg1` in `switched` until cleanup finishes!
    drop(handle_lock);
    write_toml(ws.path(), &render_with_timeout("pg1", false));
    let _crash_out = super::spawn_umbel_crash(
        ws.path(),
        &["call", "store-check", "space=main"],
        "retire-mark",
        Some(T0 + 190),
        &secrets,
    );
    let handle_lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .expect("reopen handle.lock");
    handle_lock
        .lock_shared()
        .expect("reacquire shared handle.lock");

    write_toml(ws.path(), &render_with_timeout("pg1", true));
    let host_pg = seal_probes_at(ws.path(), T0 + 200);
    let ada = human("ada");
    let read_res = call(
        &host_pg,
        ada.clone(),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(
        read_res.success,
        "switched pg1 target MUST serve reads while old embedded handle.lock pins post-mark cleanup (#199): {read_res:?}"
    );
    let write_res = call(
        &host_pg,
        ada.clone(),
        "sp-write",
        json!({
            "space": "main",
            "op": "doc-put",
            "args": { "id": "notes/after-switch-199", "text": "written while old snapshot open", "access": ["space"] }
        }),
    )
    .await;
    assert!(
        write_res.success,
        "switched pg1 target MUST serve writes while old embedded handle.lock is held (#199): {write_res:?}"
    );
    drop(host_pg);

    // Embedded source must already carry the durable retired mark (`completed: false`), while
    // `pg1`'s move row stays `switched` until cleanup completes.
    let (emb_mid, mid_row) = umbel_store::blocking::in_blocking(|| {
        let emb = inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 200,
            },
        )
        .expect("inspect embedded mid-retire");
        let pool = runtime_pool(&pg1);
        let row = umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move record mid")
            .expect("move row present");
        (emb, row)
    });
    let rm_mid = emb_mid
        .retired
        .expect("embedded source must be durably marked retired");
    assert_eq!(rm_mid.move_id, move_id);
    assert!(
        !rm_mid.completed,
        "cleanup must remain incomplete while handle.lock is held"
    );
    assert_eq!(
        mid_row.state, "switched",
        "target move record must remain switched until physical cleanup finishes"
    );

    // `#212`: Reverting to the durably retired embedded source WHILE `handle.lock` is STILL held
    // MUST answer `SPACE_MOVED` (never retryable `STORE_BUSY`) and keep `pg1` in `switched` until
    // cleanup actually completes!
    write_toml(ws.path(), &render_with_timeout("embedded", true));
    let host_reverted = seal_probes_at(ws.path(), T0 + 250);
    let rev_res = call(
        &host_reverted,
        ada.clone(),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(
        !rev_res.success,
        "reverted embedded source MUST refuse reads while handle.lock is held (#212): {rev_res:?}"
    );
    assert_eq!(
        rev_res.error.as_ref().map(|e| e.code.as_str()),
        Some("SPACE_MOVED"),
        "reverted embedded source MUST answer SPACE_MOVED (not STORE_BUSY) while handle.lock is held (#212): {rev_res:?}"
    );
    drop(host_reverted);
    let mid_row_after_revert = umbel_store::blocking::in_blocking(|| {
        let pool = runtime_pool(&pg1);
        umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move record after revert")
            .expect("move row present")
    });
    assert_eq!(
        mid_row_after_revert.state, "switched",
        "source-side open during handle.lock contention must NOT advance target to retired prematurely"
    );

    // Release `handle.lock`, restore config to `pg1`, and reopen: physical cleanup finishes and
    // move reaches `retired`.
    drop(handle_lock);
    write_toml(ws.path(), &render_with_timeout("pg1", true));
    let host_pg_after = seal_probes_at(ws.path(), T0 + 300);
    let read_after = call(
        &host_pg_after,
        ada,
        "sp-read",
        json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/after-switch-199" } }),
    )
    .await;
    assert!(
        read_after.success,
        "read after cleanup failed: {read_after:?}"
    );
    drop(host_pg_after);

    let (emb_done, done_row, attest_key) = umbel_store::blocking::in_blocking(|| {
        let emb = inspect_embedded_move_state(
            &space_dir,
            StoreOptions {
                lock_timeout_ms: 200,
            },
        )
        .expect("inspect embedded after cleanup");
        let pool = runtime_pool(&pg1);
        let row = umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move record done")
            .expect("move row present");
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        let attest = kr
            .load_long_lived_key(umbel_store_postgres::ATTEST_KEY)
            .expect("load attest key");
        (emb, row, attest)
    });
    assert!(
        emb_done.retired.as_ref().is_some_and(|r| r.completed),
        "embedded source retirement must finish once handle.lock is released: {emb_done:?}"
    );
    assert!(
        !space_dir.join("store").exists() && !space_dir.join("index").exists(),
        "embedded store/ and index/ must be deleted after retirement finishes"
    );
    assert_eq!(
        done_row.state, "retired",
        "target move record must advance to retired once cleanup finishes"
    );

    // `#213`: Surviving source `move.json` MUST embed the authenticated signed `MoveRecord` even
    // on an ordinary embedded -> PG source retirement whose record originally lived on PG (§§2.3,
    // 6.3), and its HMAC-SHA256 MAC must verify after `store.sqlite3` is deleted!
    let survived_raw = emb_done
        .move_record_json
        .expect("retired embedded source move.json MUST preserve signed moveRecord (#213)");
    let mut rec_val: serde_json::Value =
        serde_json::from_str(&survived_raw).expect("parse surviving moveRecord JSON");
    assert_eq!(rec_val["id"], json!(move_id));
    assert_eq!(rec_val["space"], json!("main"));
    assert_eq!(rec_val["from"]["backend"], json!("embedded"));
    assert_eq!(rec_val["to"]["backend"], json!("pg1"));
    let mac_str = rec_val["mac"]
        .as_str()
        .expect("moveRecord mac field")
        .to_owned();
    rec_val.as_object_mut().unwrap().remove("mac");
    let canonical = umbel_store::canonical_json(&rec_val);
    let expected_tag = umbel_store_postgres::attest_mac(&attest_key, canonical.as_bytes());
    let expected_hex: String = expected_tag.iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(
        mac_str,
        format!("hmac-sha256:{expected_hex}"),
        "surviving source move.json moveRecord MAC must verify under ATTEST_KEY (#213)"
    );
}

/// `#200`: Rolling forward an incomplete aborted retirement inside `prepare_embedded_move_target`
/// must preserve `aborted = true` and the signed `moveRecord` in `move.json` if target
/// preparation stops before committing the new target record.
#[test]
fn prepare_embedded_target_preserves_signed_abort_record_across_incomplete_retire() {
    let dir = tempfile::tempdir().expect("tempdir");
    let space_dir = dir.path().join("space-main");
    let opts = StoreOptions {
        lock_timeout_ms: 200,
    };
    let verifier = test_move_record_verifier();

    // 1. Prepare target #1 (`copying`) and transition `copying -> aborted`.
    let sid1 =
        prepare_embedded_move_target(&space_dir, "main", "mv-abort-200", opts, &verifier, |sid| {
            Ok(json!({
                "version": 1,
                "id": "mv-abort-200",
                "space": "main",
                "to": { "backend": "embedded", "storeId": sid },
                "state": "copying",
                "mac": "placeholder-signed-copying-mac"
            })
            .to_string())
        })
        .expect("prepare target 1");
    let signed_abort_json = json!({
        "version": 1,
        "id": "mv-abort-200",
        "space": "main",
        "to": { "backend": "embedded", "storeId": sid1 },
        "state": "aborted",
        "mac": "placeholder-signed-abort-mac"
    })
    .to_string();
    transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts,
        "mv-abort-200",
        &sid1,
        &["copying"],
        &signed_abort_json,
        None,
        Some(&verifier),
        |_| Ok(("mv-abort-200".to_owned(), "copying".to_owned())),
    )
    .expect("CAS copying -> aborted");

    // 2. Hold `handle.lock` shared while calling `retire_embedded_space_dir_with_record(...,
    // aborted = true)`: step 1 durably writes `move.json` (`retiring`, `aborted: true`,
    // `moveRecord: Some`), then step 2 fails `Busy` on `handle.lock` leaving an incomplete aborted
    // retirement on disk!
    let handle_lock = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("handle.lock"))
        .expect("open handle.lock");
    handle_lock.lock_shared().expect("lock handle.lock shared");
    let retire_res = retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        RetiredMark {
            move_id: "mv-abort-200".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T00:05:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid1),
        true,
        Some(&signed_abort_json),
        opts,
        None,
        Some(&verifier),
    );
    assert!(
        matches!(retire_res, Err(StoreError::Busy)),
        "expected Busy on held handle.lock, got: {retire_res:?}"
    );
    drop(handle_lock);

    // 3. Call `prepare_embedded_move_target` for a new move whose `build_record` aborts BEFORE
    // committing the new target record. Rolling forward the incomplete retirement MUST preserve
    // `aborted: true` and `moveRecord` in `move.json`!
    let prep2 =
        prepare_embedded_move_target(&space_dir, "main", "mv-next-200", opts, &verifier, |_| {
            Err(StoreError::Io("simulated stop before commit".to_owned()))
        });
    assert!(
        matches!(prep2, Err(StoreError::Io(ref msg)) if msg.contains("simulated stop before commit")),
        "expected injected build_record error after roll-forward, got: {prep2:?}"
    );

    let inspected = inspect_embedded_move_state(&space_dir, opts).expect("inspect after stop");
    assert!(
        inspected.retired_aborted,
        "incomplete abort rolled forward by prepare_embedded_move_target MUST preserve aborted=true (#200)"
    );
    assert_eq!(
        inspected.move_record_json.as_deref(),
        Some(signed_abort_json.as_str()),
        "incomplete abort rolled forward by prepare_embedded_move_target MUST preserve signed move_record (#200)"
    );
    assert!(
        inspected.retired.as_ref().is_some_and(|r| r.completed),
        "rolled-forward retirement should be marked completed=true"
    );

    // `#207`: Parity with `retire_dir_resume` — rolling forward an ordinary (non-aborted)
    // retirement for move B on a space previously moved in under move A MUST preserve move B's
    // signed retirement record and NEVER copy unrelated move A's record into `move.json` for move B.
    let space_dir_b = dir.path().join("space-parity-207");
    let sid_a = prepare_embedded_move_target(
        &space_dir_b,
        "main",
        "mv-old-a-207",
        opts,
        &verifier,
        |sid| {
            Ok(json!({
                "version": 1,
                "id": "mv-old-a-207",
                "space": "main",
                "to": { "backend": "embedded", "storeId": sid },
                "state": "copying",
                "mac": "old-a-mac"
            })
            .to_string())
        },
    )
    .expect("prepare target A");
    let rec_a_verified = json!({
        "version": 1,
        "id": "mv-old-a-207",
        "space": "main",
        "to": { "backend": "embedded", "storeId": sid_a },
        "state": "verified",
        "mac": "old-a-mac"
    })
    .to_string();
    let rec_a_switched = json!({
        "version": 1,
        "id": "mv-old-a-207",
        "space": "main",
        "to": { "backend": "embedded", "storeId": sid_a },
        "state": "switched",
        "mac": "old-a-mac"
    })
    .to_string();
    transition_embedded_move_record_cas(
        &space_dir_b,
        "main",
        opts,
        "mv-old-a-207",
        &sid_a,
        &["copying"],
        &rec_a_verified,
        None,
        Some(&verifier),
        |_| Ok(("mv-old-a-207".to_owned(), "copying".to_owned())),
    )
    .expect("CAS A copying -> verified");
    transition_embedded_move_record_cas(
        &space_dir_b,
        "main",
        opts,
        "mv-old-a-207",
        &sid_a,
        &["verified"],
        &rec_a_switched,
        None,
        Some(&verifier),
        |_| Ok(("mv-old-a-207".to_owned(), "verified".to_owned())),
    )
    .expect("CAS A verified -> switched");

    let rec_b_switched = json!({
        "version": 1,
        "id": "mv-new-b-207",
        "space": "main",
        "from": { "backend": "embedded", "storeId": sid_a },
        "to": { "backend": "pg1", "storeId": "mv:mv-new-b-207:pg" },
        "state": "switched",
        "mac": "new-b-mac"
    })
    .to_string();
    let hl_b = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir_b.join("handle.lock"))
        .expect("open handle.lock B");
    hl_b.lock_shared().expect("lock handle.lock B shared");
    let ret_b = retire_embedded_space_dir_with_record(
        &space_dir_b,
        "main",
        RetiredMark {
            move_id: "mv-new-b-207".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T00:06:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid_a),
        false,
        Some(&rec_b_switched),
        opts,
        None,
        Some(&verifier),
    );
    // D240: holding `handle.lock` before `retiring` is written is a pre-check failure that mutates
    // nothing (leaving move A's `switched` `move.json` intact).
    assert!(matches!(ret_b, Err(StoreError::Busy)));
    let before_crash_b =
        inspect_embedded_move_state(&space_dir_b, opts).expect("inspect B after pre-check Busy");
    assert!(
        before_crash_b.retired.is_none()
            && before_crash_b.move_record_json.as_deref() == Some(rec_a_switched.as_str()),
        "D240 pre-check handle.lock failure must leave switched move A intact: {before_crash_b:?}"
    );
    drop(hl_b);

    // Simulate a crash right at `retire-mark` (`move.json` durably `retiring` for move B with
    // `rec_b_switched`, while `store.sqlite3` from move A is still on disk). Rolling forward via
    // `prepare_embedded_move_target` MUST preserve B's record and NEVER adopt unrelated record A.
    let retiring_b = json!({
        "version": 1,
        "state": "retiring",
        "moveId": "mv-new-b-207",
        "storeId": sid_a,
        "targetBackend": "pg1",
        "retiredAt": "2026-12-01T00:06:00.000Z",
        "aborted": false,
        "moveRecord": rec_b_switched,
    });
    std::fs::write(
        space_dir_b.join("move.json"),
        serde_json::to_vec_pretty(&retiring_b).expect("encode retiring move.json"),
    )
    .expect("write post-retire-mark move.json for B");

    let prep_b = prepare_embedded_move_target(
        &space_dir_b,
        "main",
        "mv-next-c-207",
        opts,
        &verifier,
        |_| Err(StoreError::Io("simulated stop before commit".to_owned())),
    );
    assert!(
        matches!(prep_b, Err(StoreError::Io(ref msg)) if msg.contains("simulated stop before commit")),
        "expected injected build_record error proving roll-forward ran before stop, got: {prep_b:?}"
    );
    let inspected_b = inspect_embedded_move_state(&space_dir_b, opts).expect("inspect B");
    assert!(
        !inspected_b.retired_aborted
            && inspected_b
                .retired
                .as_ref()
                .is_some_and(|r| r.move_id == "mv-new-b-207" && r.completed)
            && !space_dir_b.join("store/store.sqlite3").exists(),
        "prepare roll-forward MUST complete retirement for move B and delete old store.sqlite3: {inspected_b:?}"
    );
    assert_eq!(
        inspected_b.move_record_json.as_deref(),
        Some(rec_b_switched.as_str()),
        "non-aborted retirement B rolled forward by prepare MUST preserve B's record and NEVER adopt unrelated record A (#207)"
    );
}

/// `#202`: The fast reconciliation path (`MoveState::Retired`) MUST reject a completed move record
/// whose `to.backend` does not match the configured backend id (for example, pointing a differently
/// named backend `[backends.pg_alias]` at the same PostgreSQL database).
#[tokio::test]
async fn fast_reconcile_rejects_completed_move_under_mismatched_backend_id() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    // Seed `main` on embedded, move to `pg1`, switch & complete to `state == "retired"`.
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host, "main").await;
    drop(host);

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host_pg1 = seal_probes_at(ws.path(), T0 + 200);
    let ok = call(
        &host_pg1,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(ok.success, "switch to pg1 must succeed: {ok:?}");
    drop(host_pg1);

    // Reconfigure the workspace to call the SAME PostgreSQL database `pg-alias` instead of `pg1`
    // so open reaches the fast reconciliation path (`MoveState::Retired`).
    let alias_toml = render_move_toml(&MoveTomlOpts {
        main_backend: "pg1",
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: true,
    })
    .replace("[backends.pg1]", "[backends.pg-alias]")
    .replace("backend = \"pg1\"", "backend = \"pg-alias\"");
    write_toml(ws.path(), &alias_toml);

    // Certify under the alias backend id so only move reconciliation decides whether `pg_alias` is valid.
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming");
        let schema = SchemaName::for_space(&naming, "main");
        // Verify the retired move row is indeed present in `umbel_meta.moves`.
        let pool = runtime_pool(&pg1);
        let rows = umbel_store_postgres::list_space_move_records(
            &pool,
            zeroize::Zeroizing::new(*naming),
            "main",
        )
        .expect("list moves");
        assert!(
            rows.iter().any(|r| r.state == "retired"),
            "expected retired move row in umbel_meta.moves"
        );
        let _ = schema;
    });

    // Opening `main` under `pg_alias` MUST fail closed (`STORE_CORRUPT`) on the fast path instead
    // of accepting a `Retired` move record signed for `to.backend = "pg1"` (`#202`).
    let host_alias = seal_probes_at(ws.path(), T0 + 300);
    let err = call(
        &host_alias,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(
        !err.success,
        "fast reconciliation MUST reject Retired record whose to.backend (`pg1`) != configured (`pg_alias`) (#202): {err:?}"
    );
    let code = err.error.as_ref().map(|e| e.code.as_str()).unwrap_or("");
    assert_eq!(
        code, "STORE_CORRUPT",
        "expected STORE_CORRUPT for mismatched to.backend on fast path, got: {err:?}"
    );
    drop(host_alias);

    // `#214`: `workspace-doctor`'s `spaces.moves` check MUST ALSO report `fail` for the same
    // alias configuration that open refused!
    let alias_cli_toml = render_move_toml(&MoveTomlOpts {
        main_backend: "pg1",
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    })
    .replace("[backends.pg1]", "[backends.pg-alias]")
    .replace("backend = \"pg1\"", "backend = \"pg-alias\"");
    write_toml(ws.path(), &alias_cli_toml);
    let (_doc_out, doc_json) =
        run_umbel_json_at(ws.path(), &["call", "workspace-doctor"], Some(T0 + 310));
    let mv_check = crate::backends_pg::find_check(&doc_json, "spaces.moves");
    assert_eq!(
        mv_check["status"],
        json!("fail"),
        "spaces.moves MUST fail for pg-alias backend that open refuses (#214): {mv_check}"
    );
}

/// `#197`: A cold PostgreSQL open that reconciles incarnation `S1` and then races with another
/// host retiring `S1` and preparing an unswitched replacement `mv:...` MUST detect the incarnation
/// mismatch in `open_space_checked`, retry reconciliation, and fail closed with
/// `SPACE_BACKEND_UNSYNCED` instead of serving the unapproved replacement.
#[tokio::test]
async fn cold_pg_open_reconciles_instead_of_serving_replaced_incarnation() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    // Seed `main` on `pg1`.
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host_seed = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_seed, "main").await;
    drop(host_seed);

    // Pause a cold CLI reader right AFTER `reconcile_space_on_open` approves `S1` and right BEFORE
    // `open_space_checked` opens the PG handles.
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let pause_dir = tempfile::tempdir().expect("pause dir");
    let (child, go_file) = super::spawn_umbel_paused(
        ws.path(),
        &["call", "store-check", "space=main"],
        "pg-open-after-reconcile",
        pause_dir.path(),
        Some(T0 + 50),
    );

    // While the cold reader is paused, retire `S1` and prepare an unswitched `'copying'`
    // replacement target (`mv:...`) on `pg1`!
    umbel_store::blocking::in_blocking(|| {
        let kr = std::sync::Arc::new(Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        )));
        let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming");
        let attest = kr
            .load_long_lived_key(umbel_store_postgres::ATTEST_KEY)
            .expect("attest");
        let schema = SchemaName::for_space(&naming, "main");
        let pool = runtime_pool(&pg1);
        let ctx = umbel_store_postgres::PgSpaceContext::new(
            pool,
            kr,
            "pg1",
            "main",
            schema,
            umbel_store_postgres::DEFAULT_ROTATE_HOURS,
        );
        let orig_sid = ctx.read_head_hint().expect("orig head").store_id;
        use umbel_store::StoreAdmin as _;
        umbel_store_postgres::PgSpaceAdmin::new(ctx.clone())
            .retire(RetiredMark {
                move_id: "mv-retire-197".to_owned(),
                target_backend: "embedded".to_owned(),
                retired_at: "2026-12-01T00:02:00.000Z".to_owned(),
                completed: false,
            })
            .expect("retire S1");

        let sl = umbel_store_postgres::space_lookup_bytes(&naming, "main");
        let move_id = "mv-19700000000000000000000000000197";
        umbel_store_postgres::prepare_pg_move_target(
            &ctx,
            zeroize::Zeroizing::new(*naming),
            move_id,
            |new_sid| {
                // Build a genuinely MAC-signed `copying` move record (authenticated with `"space"`
                // present, then serialized to PostgreSQL `record_json` without plaintext `"space"`
                // per §§4.3/4.12).
                let mut rec_val = json!({
                    "version": 1,
                    "id": move_id,
                    "space": "main",
                    "from": { "backend": "embedded", "storeId": orig_sid },
                    "to": { "backend": "pg1", "storeId": new_sid },
                    "digest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
                    "heads": { "documents": 0, "memory": 0 },
                    "state": "copying",
                    "frozenAt": "2026-12-01T00:03:00.000Z"
                });
                let canonical = umbel_store::canonical_json(&rec_val);
                let tag = umbel_store_postgres::attest_mac(&attest, canonical.as_bytes());
                let mac_hex: String = tag.iter().map(|b| format!("{b:02x}")).collect();
                rec_val["mac"] = json!(format!("hmac-sha256:{mac_hex}"));
                rec_val.as_object_mut().unwrap().remove("space");
                Ok(umbel_store_postgres::StoredMoveRecord {
                    move_id: move_id.to_owned(),
                    space_lookup: sl.clone(),
                    state: "copying".to_owned(),
                    record_json: umbel_store::canonical_json(&rec_val).into_bytes(),
                    mac: tag.to_vec(),
                    updated_at: T0 + 60,
                })
            },
        )
        .expect("prepare unswitched copying replacement on pg1");
    });

    // Release the paused reader: it MUST detect the mismatched `store_id`, retry reconciliation,
    // and fail closed (`SPACE_BACKEND_UNSYNCED`) instead of serving the unswitched replacement!
    let mut child = child;
    assert!(
        child.try_wait().expect("poll paused child").is_none(),
        "paused reader child must still be waiting before releasing .go"
    );
    std::fs::write(&go_file, b"go\n").expect("release child");
    let out = child.wait_with_output().expect("wait child");
    assert_no_secrets_leaked(&out, &secrets);
    let parsed: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_else(|e| {
        panic!(
            "child stdout not JSON ({e}): stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    });
    assert!(
        !out.status.success() && parsed["success"] == json!(false),
        "cold open MUST NOT serve unapproved replacement incarnation (#197): {parsed}"
    );
    let err_msg = parsed["error"]["message"].as_str().unwrap_or("");
    assert!(
        err_msg.contains("SPACE_BACKEND_UNSYNCED"),
        "expected SPACE_BACKEND_UNSYNCED after reconciliation retry, got: {parsed}"
    );
}

/// `#210`: A completed embedded target (`move.json` carries authentic `state == "switched"` with
/// a `retired` `moveRecord`) whose `meta.store_id` was replaced with an ordinary non-`mv:` store id
/// MUST be rejected with `STORE_CORRUPT` on cold open (fast reconciliation) AND fail `spaces.moves`
/// in doctor.
#[tokio::test]
async fn completed_embedded_target_with_mismatched_non_mv_store_id_fails_corrupt() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (init_out, _) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success());
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    // Seed `main` on `pg1`, move `pg1 -> embedded`, switch & complete to `state == "retired"`.
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host_pg = seal_probes_at(ws.path(), T0 + 10);
    let _ = seed_rich_space(&host_pg, "main").await;
    drop(host_pg);

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "pg1",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 100),
    );
    assert!(mv_out.status.success() && mv_json["data"]["state"] == json!("verified"));

    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: true,
        }),
    );
    let host_emb = seal_probes_at(ws.path(), T0 + 200);
    let ok = call(
        &host_emb,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(ok.success, "switch pg1 -> embedded must succeed: {ok:?}");
    drop(host_emb);

    // Replace `store.sqlite3` `meta.store_id` with an ordinary non-`mv:` hex id while keeping the
    // authentic signed `retired` `moveRecord` in `move.json` intact.
    let db_path = ws.path().join("state/spaces/main/store/store.sqlite3");
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open store.sqlite3");
        conn.execute(
            "UPDATE meta SET value = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE key = 'store_id'",
            [],
        )
        .expect("overwrite meta.store_id");
    }

    // Cold open on embedded MUST fail closed with `STORE_CORRUPT` (`#210`).
    let host_tampered = seal_probes_at(ws.path(), T0 + 300);
    let err = call(
        &host_tampered,
        human("ada"),
        "sp-read",
        json!({ "space": "main", "op": "doc-list" }),
    )
    .await;
    assert!(
        !err.success,
        "completed embedded target with mismatched non-mv store_id MUST fail (#210): {err:?}"
    );
    assert_eq!(
        err.error.as_ref().map(|e| e.code.as_str()),
        Some("STORE_CORRUPT"),
        "expected STORE_CORRUPT for mismatched non-mv store_id, got: {err:?}"
    );
    drop(host_tampered);

    // `spaces.moves` doctor MUST ALSO fail (`#214`).
    write_toml(
        ws.path(),
        &render_move_toml(&MoveTomlOpts {
            main_backend: "embedded",
            pg1: &pg1,
            pg1_port_override: None,
            pg2: None,
            pg_keyring: None,
            max_freeze_minutes: 60,
            include_probes: false,
        }),
    );
    let (_doc_out, doc_json) =
        run_umbel_json_at(ws.path(), &["call", "workspace-doctor"], Some(T0 + 310));
    let mv_check = crate::backends_pg::find_check(&doc_json, "spaces.moves");
    assert_eq!(
        mv_check["status"],
        json!("fail"),
        "spaces.moves MUST fail for mismatched non-mv store_id (#210/#214): {mv_check}"
    );
}

/// `#206` / `#209` / `#218`: A transient `move.lock` timeout during a cold `Host` memory open MUST
/// NOT poison `EmbeddedStores`'s cached handle; once the lock is released, retrying the command on
/// the EXACT SAME `Host` succeeds cleanly (direct `MemoryPool::new` retry under `move.lock` is
/// additionally covered in `store-embedded/tests/it/import_rollback.rs` Case B).
#[tokio::test]
async fn same_host_retries_memory_after_transient_move_lock_busy() {
    let ws = write_workspace(
        r#"config_version = 10
default_space = "main"

[principal]
local_id = "ada"

[store]
lock_timeout_ms = 100

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["mem"]

[plugins.mem]
source = "compiled:mem"
[plugins.mem.grants.memory_write]
allow = ["main"]
"#,
    );

    // Seed a memory-only space (`store.sqlite3` absent so only `MemoryPool::new` probes
    // `move.lock`), then drop the seeding host.
    let ada = human("ada");
    let seed_host = seal_probes_at(ws.path(), T0);
    let wr = call(
        &seed_host,
        ada.clone(),
        "mem-remember",
        json!({
            "space": "main",
            "args": {
                "n": 1,
                "share": "space",
                "subject": "TransientRetry",
                "text": "Retrying memory on the same host after move.lock clears",
                "tags": ["retry"]
            }
        }),
    )
    .await;
    assert!(wr.success, "seed mem-remember failed: {wr:?}");
    drop(seed_host);

    // Open ONE long-lived `Host`, hold `move.lock` exclusively before its first memory call.
    let live_host = seal_probes_at(ws.path(), T0 + 60_000);
    let space_dir = ws.path().join("state/spaces/main");
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(space_dir.join("move.lock"))
        .expect("open move.lock");
    lock_file.lock().expect("lock move.lock exclusively");

    let busy_res = call(
        &live_host,
        ada.clone(),
        "mem-read",
        json!({ "space": "main", "args": { "op": "recall", "query": "TransientRetry" } }),
    )
    .await;
    assert!(
        !busy_res.success,
        "memory call while move.lock held exclusively must fail Busy: {busy_res:?}"
    );
    assert_eq!(
        busy_res.error.as_ref().map(|e| e.code.as_str()),
        Some("BUSY"),
        "expected BUSY while move.lock is held, got: {busy_res:?}"
    );

    // Release `move.lock` and retry on the EXACT SAME `live_host` -> MUST SUCCEED (`#206`/`#209`)!
    drop(lock_file);
    let ok_res = call(
        &live_host,
        ada,
        "mem-read",
        json!({ "space": "main", "args": { "op": "recall", "query": "TransientRetry" } }),
    )
    .await;
    assert!(
        ok_res.success,
        "retrying memory on the SAME Host after move.lock drops MUST succeed (#206/#209): {ok_res:?}"
    );
}
