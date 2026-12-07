//! Embedded snapshot retirement/identity guards, mismatched pending retire parity, and
//! `prepare_embedded_move_target` aborted-state detection (`#227`, `#229`, `#231`).

use umbel_store::conformance::samples;
use umbel_store::{Backend as _, Expect, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 500,
    }
}

/// `#231`, `#229`, and `#227`:
/// 1. A retained `EmbeddedSpaceSnapshot` MUST refuse `export()`, `archive_digest()`, and
///    `content_digest()` (never invoking the first export callback) after `meta.move_retired` is
///    committed in `store.sqlite3` even when `moved.json` has not been written yet (crash at
///    `retire-after-store-db-mark`).
/// 2. `EmbeddedSpaceAdmin::retire` refuses a pending retirement for a different `move_id` with
///    `StoreError::Retired` (`#229`).
/// 3. `prepare_embedded_move_target` preserves `retired_aborted = true` when a pending retired
///    mark has `aborted = false` while `meta.move_record.state == "aborted"` (`#227`).
#[test]
fn retained_snapshot_db_retire_without_moved_json_mismatched_retire_and_prepare_aborted_state() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space("main").unwrap();
    let mut doc = samples::document("notes/snap-231", &["space"], "Secret", "d-231");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    space.documents.put_document(doc, Expect::Any).unwrap();
    let snap = space.admin.snapshot().unwrap();

    // Publish `move.json` with `state = "retiring"` bound to `store.sqlite3` `meta.store_id`
    // (simulating a crash right after Step 1 under D240).
    let store_db = space_dir.join("store").join("store.sqlite3");
    let live_sid: String = rusqlite::Connection::open(&store_db)
        .unwrap()
        .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap();
    let retiring_mark = serde_json::json!({
        "version": 1,
        "state": "retiring",
        "moveId": "mv-db-mark-231",
        "storeId": live_sid,
        "targetBackend": "pg1",
        "retiredAt": "2026-12-01T00:05:00.000Z"
    });
    std::fs::write(space_dir.join("move.json"), retiring_mark.to_string()).unwrap();

    let mut cb_called = false;
    assert!(
        matches!(
            snap.export(&mut |_| {
                cb_called = true;
                Ok(())
            }),
            Err(StoreError::Retired { .. })
        ),
        "retained snapshot MUST refuse export after durable retiring move.json (#231)"
    );
    assert!(
        !cb_called,
        "first export callback MUST NOT be invoked (#231)"
    );
    assert!(matches!(
        snap.archive_digest(),
        Err(StoreError::Retired { .. })
    ));
    assert!(matches!(
        snap.content_digest(),
        Err(StoreError::Retired { .. })
    ));

    // `#229`: Trait-level `retire` with a DIFFERENT `move_id` while pending MUST fail `Retired`.
    assert!(
        matches!(
            space.admin.retire(umbel_store::RetiredMark {
                move_id: "mv-other-229".to_owned(),
                target_backend: "pg2".to_owned(),
                retired_at: "2026-12-01T00:06:00.000Z".to_owned(),
                completed: false,
            }),
            Err(StoreError::Retired { .. })
        ),
        "EmbeddedSpaceAdmin::retire MUST refuse a different pending move_id (#229)"
    );
    drop(snap);
    drop(space);

    // `#227`: Prepare a fresh dir with `meta.move_record.state == "aborted"` and a pending
    // `meta.move_retired` / `moved.json` whose `aborted` flag is `false`, plus a stray file in
    // `index/v2/` so `prepare_embedded_move_target` rolls forward the incomplete retire
    // (preserving `aborted: true` in `moved.json`) and then refuses emptiness.
    let dir2 = tempfile::tempdir().unwrap();
    let backend2 = EmbeddedBackend::new(dir2.path(), opts());
    let sdir2 = backend2.space_dir("main");
    let accept_verifier_118: umbel_store_embedded::MoveRecordVerifier =
        std::sync::Arc::new(|_, _, _| Ok(()));
    let sid2 = umbel_store_embedded::prepare_embedded_move_target(
        &sdir2,
        "main",
        "mv-abort-227",
        opts(),
        &accept_verifier_118,
        |sid| {
            Ok(serde_json::json!({
                "version": 1,
                "id": "mv-abort-227",
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": sid }
            })
            .to_string())
        },
    )
    .unwrap();
    umbel_store_embedded::transition_embedded_move_record_cas(
        &sdir2,
        "main",
        opts(),
        "mv-abort-227",
        &sid2,
        &["copying"],
        &serde_json::json!({
            "version": 1,
            "id": "mv-abort-227",
            "space": "main",
            "state": "aborted",
            "to": { "backend": "embedded", "storeId": sid2 }
        })
        .to_string(),
        None,
        Some(&accept_verifier_118),
        |_| Ok(("mv-abort-227".to_owned(), "copying".to_owned())),
    )
    .unwrap();
    // D240: `aborted` CAS leaves `move.json` in `state = "aborted"`; `prepare_embedded_move_target`
    // rolls it forward (`aborted -> retiring { aborted: true } -> retired { aborted: true }`),
    // failing closed `Unavailable` without a verifier, and preserving `aborted: true` on disk.
    let unauth_err = umbel_store_embedded::prepare_embedded_move_target_with(
        &sdir2,
        "main",
        "mv-next-227",
        opts(),
        None,
        None,
        |_| Err(StoreError::Io("should fail auth first".to_owned())),
    )
    .expect_err("prepare without verifier must fail closed on aborted move.json");
    assert!(matches!(
        unauth_err,
        StoreError::Unavailable { retryable: false }
    ));
    let err = umbel_store_embedded::prepare_embedded_move_target_with(
        &sdir2,
        "main",
        "mv-next-227",
        opts(),
        None,
        Some(&accept_verifier_118),
        |_| Err(StoreError::Io("stop after roll-forward".to_owned())),
    )
    .expect_err("expected injected build_record failure");
    assert!(matches!(err, StoreError::Io(_)));
    let move_raw: serde_json::Value =
        serde_json::from_slice(&std::fs::read(sdir2.join("move.json")).unwrap()).unwrap();
    assert_eq!(
        move_raw.get("state").and_then(serde_json::Value::as_str),
        Some("retired")
    );
    assert_eq!(
        move_raw.get("aborted").and_then(serde_json::Value::as_bool),
        Some(true),
        "prepare_embedded_move_target MUST roll aborted move.json forward with aborted=true (#227): {move_raw}"
    );
}

/// `#243`: Retrying trait-level `EmbeddedSpaceAdmin::retire` with the SAME `move_id` on an
/// aborted embedded target whose durable retirement mark is pending (`completed: false`) MUST
/// preserve `aborted: true`, the original `targetBackend`, and the signed `moveRecord` in the
/// surviving `moved.json` rather than overwriting them with `aborted: false` and `moveRecord: None`.
#[test]
fn embedded_admin_retire_same_move_id_preserves_aborted_disposition_and_signed_record() {
    let dir = tempfile::tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space_dir = backend.space_dir("main");
    let move_id = "mv-retry-abort-243";
    let accept_verifier: umbel_store_embedded::MoveRecordVerifier =
        std::sync::Arc::new(|_, _, raw| {
            let v: serde_json::Value =
                serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
            if v.get("mac").and_then(serde_json::Value::as_str) == Some("hmac-sha256:deadbeef") {
                Ok(())
            } else {
                Err(StoreError::Corrupt("bad mac".to_owned()))
            }
        });
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &accept_verifier,
        |s| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": s },
                "mac": "hmac-sha256:deadbeef"
            })
            .to_string())
        },
    )
    .unwrap();
    let signed_aborted = serde_json::json!({
        "version": 1,
        "id": move_id,
        "space": "main",
        "state": "aborted",
        "to": { "backend": "embedded", "storeId": sid },
        "mac": "hmac-sha256:deadbeef"
    })
    .to_string();
    let space = backend
        .with_move_record_verifier(std::sync::Arc::clone(&accept_verifier))
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap()
        .handle;
    umbel_store_embedded::transition_embedded_move_record_cas(
        &space_dir,
        "main",
        opts(),
        move_id,
        &sid,
        &["copying"],
        &signed_aborted,
        None,
        Some(&accept_verifier),
        |_| Ok((move_id.to_owned(), "copying".to_owned())),
    )
    .unwrap();
    let pending_rec = serde_json::json!({
        "version": 1,
        "state": "retiring",
        "moveId": move_id,
        "storeId": sid,
        "targetBackend": "pg1",
        "retiredAt": "2026-12-01T00:08:00.000Z",
        "aborted": true,
        "moveRecord": signed_aborted
    });
    std::fs::write(space_dir.join("move.json"), pending_rec.to_string()).unwrap();

    space
        .admin
        .retire(umbel_store::RetiredMark {
            move_id: move_id.to_owned(),
            target_backend: "other-backend".to_owned(),
            retired_at: "2026-12-01T00:09:00.000Z".to_owned(),
            completed: false,
        })
        .expect("same-ID pending retire retry must complete cleanly (#243)");
    drop(space);

    assert!(
        !space_dir.join("store").join("store.sqlite3").exists(),
        "store.sqlite3 must be deleted once retry finishes cleanup"
    );
    let insp = umbel_store_embedded::inspect_embedded_move_state(&space_dir, opts()).unwrap();
    assert!(
        insp.retired_aborted,
        "same-ID retire retry MUST preserve aborted=true in moved.json (#243): {insp:?}"
    );
    let rmark = insp.retired.expect("completed retired mark");
    assert!(rmark.completed);
    assert_eq!(rmark.move_id, move_id);
    assert_eq!(
        rmark.target_backend, "pg1",
        "same-ID retire retry MUST preserve original destination target_backend (#243)"
    );
    assert_eq!(
        insp.move_record_json.as_deref(),
        Some(signed_aborted.as_str()),
        "same-ID retire retry MUST preserve signed move_record in moved.json (#243)"
    );
}

/// `#252`, `#254`, and `#255`:
/// 1. `#254`: A retained `EmbeddedSpaceAdmin` handle bound to an earlier store incarnation MUST
///    NOT `import()` into a replaced empty incarnation at the same path after retire + re-open.
/// 2. `#255`: `EmbeddedSpaceAdmin::freeze` MUST refuse unswitched `copying` and `verified`
///    documents-only embedded move targets with `StoreError::Busy` and leave `frozen.json` absent.
/// 3. `#252`: `EmbeddedBackend::with_move_record_verifier` authenticates `meta.move_record` on
///    public `snapshot()` and `freeze()`, returning `StoreError::Corrupt` on a tampered MAC or
///    mismatched `to.storeId` and admitting a genuinely verified `switched` record.
#[test]
fn embedded_stale_admin_import_unswitched_freeze_and_snapshot_record_auth() {
    use std::sync::Arc;
    use umbel_store::archive::{ArchiveItem, base64url_encode};
    use umbel_store::{FreezeMark, RetiredMark};

    // 1. `#254`: Stale bound `EmbeddedSpaceAdmin::import` refused on replaced empty incarnation.
    let dir1 = tempfile::tempdir().unwrap();
    let backend1 = EmbeddedBackend::new(dir1.path(), opts());
    let stale_space = backend1.open_space("main").unwrap();
    stale_space
        .admin
        .retire(RetiredMark {
            move_id: "mv-retire-254".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-01T00:01:00.000Z".to_owned(),
            completed: false,
        })
        .unwrap();
    // Simulate move-back: remove `move.json` and open a fresh empty replacement incarnation at
    // the exact same space directory.
    std::fs::remove_file(backend1.space_dir("main").join("move.json")).unwrap();
    let live_space = backend1.open_space("main").unwrap();

    let mut doc = samples::document("notes/stale-254", &["space"], "Must not import", "d-254");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    let doc_item = ArchiveItem::Document {
        id: doc.id.clone(),
        rev: 1,
        bytes: base64url_encode(&doc.bytes),
        metadata: serde_json::from_str(&doc.metadata_json().unwrap()).unwrap(),
        envelope: serde_json::to_value(&doc.envelope).unwrap(),
        access: doc.access.tokens().to_vec(),
        sensitivity: serde_json::to_value(doc.sensitivity)
            .unwrap()
            .as_str()
            .unwrap()
            .to_owned(),
        flags: Vec::new(),
        own: None,
        held: None,
    };
    let change_item = ArchiveItem::Change {
        rev: 1,
        change: "put".to_owned(),
        target: doc.id.clone(),
        content_hash: Some(doc.content_hash.as_str().to_owned()),
        trace_id: doc.envelope.trace_id.clone(),
        at: doc.envelope.observed_at.clone(),
        access: Some(doc.access.tokens().to_vec()),
        principal: doc.envelope.principal.clone(),
    };
    let mut items = vec![Ok(doc_item), Ok(change_item)].into_iter();
    let imp_err = stale_space
        .admin
        .import(&mut items)
        .expect_err("stale bound admin MUST NOT import into replacement incarnation (#254)");
    assert!(
        matches!(imp_err, StoreError::Retired { .. }),
        "expected Retired from stale bound admin import (D240), got: {imp_err:?}"
    );
    assert!(
        live_space
            .documents
            .get_document(
                "notes/stale-254",
                &umbel_store::ReaderFilter::tokens(["space"]).unwrap(),
            )
            .unwrap()
            .is_none(),
        "replacement incarnation MUST remain empty after stale import refusal (#254)"
    );
    drop(stale_space);
    drop(live_space);

    // 2. `#255` + `#252`: Unswitched documents-only embedded target (`copying` / `verified`)
    //    refuses `freeze()` with `Busy`, and `with_move_record_verifier` rejects tampered MACs
    //    and mismatched `to.storeId` with `Corrupt` while admitting a verified `switched` record.
    let dir2 = tempfile::tempdir().unwrap();
    let valid_verifier: umbel_store_embedded::MoveRecordVerifier = Arc::new(|_space, _sid, raw| {
        let val: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(format!("bad json: {e}")))?;
        if val.get("mac").and_then(serde_json::Value::as_str) != Some("hmac-sha256:valid") {
            return Err(StoreError::Corrupt("bad test mac".to_owned()));
        }
        Ok(())
    });
    let backend2 = EmbeddedBackend::new(dir2.path(), opts())
        .with_move_record_verifier(Arc::clone(&valid_verifier));
    let sdir2 = backend2.space_dir("main");
    let move_id = "mv-auth-252-255";
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &sdir2,
        "main",
        move_id,
        opts(),
        &valid_verifier,
        |s| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": s },
                "mac": "hmac-sha256:valid"
            })
            .to_string())
        },
    )
    .unwrap();
    assert!(!sdir2.join("store").join("memory.sqlite3").exists());
    assert!(
        matches!(backend2.open_space("main"), Err(StoreError::Busy)),
        "ordinary open_space MUST refuse unswitched copying target"
    );
    let target_space = backend2
        .open_space_for_move_admin(&sdir2, "main")
        .unwrap()
        .handle;
    assert!(
        matches!(
            target_space.admin.freeze(FreezeMark {
                move_id: "mv-other-255".to_owned(),
                target_backend: "pg1".to_owned(),
                frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
            }),
            Err(StoreError::Busy)
        ),
        "documents-only copying target MUST refuse freeze with Busy (#255)"
    );
    assert!(!sdir2.join("frozen.json").exists());

    // Transition to `verified` -> `freeze()` MUST STILL refuse with Busy.
    let accept_verifier_417: umbel_store_embedded::MoveRecordVerifier =
        std::sync::Arc::new(|_, _, _| Ok(()));
    umbel_store_embedded::transition_embedded_move_record_cas(
        &sdir2,
        "main",
        opts(),
        move_id,
        &sid,
        &["copying"],
        &serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "state": "verified",
            "to": { "backend": "embedded", "storeId": sid },
            "mac": "hmac-sha256:valid"
        })
        .to_string(),
        None,
        Some(&accept_verifier_417),
        |_| Ok((move_id.to_owned(), "copying".to_owned())),
    )
    .unwrap();
    assert!(
        matches!(
            target_space.admin.freeze(FreezeMark {
                move_id: "mv-other-255".to_owned(),
                target_backend: "pg1".to_owned(),
                frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
            }),
            Err(StoreError::Busy)
        ),
        "documents-only verified target MUST refuse freeze with Busy (#255)"
    );
    assert!(!sdir2.join("frozen.json").exists());

    // `#252`: Forge `state = "switched"` with invalid MAC in `move.json` -> `snapshot()` and
    // `freeze()` fail closed with `StoreError::Corrupt`!
    let write_move_json = |state: &str, rec: serde_json::Value| {
        let mf = serde_json::json!({
            "version": 1,
            "state": state,
            "moveId": move_id,
            "storeId": sid,
            "moveRecord": rec.to_string()
        });
        std::fs::write(sdir2.join("move.json"), mf.to_string()).unwrap();
    };
    write_move_json(
        "switched",
        serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "state": "switched",
            "to": { "backend": "embedded", "storeId": sid },
            "mac": "hmac-sha256:forged"
        }),
    );
    assert!(
        matches!(target_space.admin.snapshot(), Err(StoreError::Corrupt(_))),
        "forged MAC switched move.json MUST fail snapshot() with Corrupt (#252)"
    );
    assert!(
        matches!(
            target_space.admin.freeze(FreezeMark {
                move_id: "mv-after-forge".to_owned(),
                target_backend: "pg1".to_owned(),
                frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
            }),
            Err(StoreError::Corrupt(_))
        ),
        "forged MAC switched move.json MUST fail freeze() with Corrupt (#252)"
    );

    // `#252`: Mismatched `to.storeId` (even with valid MAC) -> `snapshot()` fails `Corrupt`!
    write_move_json(
        "switched",
        serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "state": "switched",
            "to": { "backend": "embedded", "storeId": "mv-wrong-store" },
            "mac": "hmac-sha256:valid"
        }),
    );
    assert!(
        matches!(target_space.admin.snapshot(), Err(StoreError::Corrupt(_))),
        "mismatched to.storeId MUST fail snapshot() with Corrupt (#252)"
    );

    // Valid authenticated `switched` record -> `snapshot()`, ordinary doc/memory/lexical reads
    // and writes MUST succeed on the verifier-equipped backend (`#252`, `#265`).
    write_move_json(
        "switched",
        serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "state": "switched",
            "to": { "backend": "embedded", "storeId": sid },
            "mac": "hmac-sha256:valid"
        }),
    );
    let reader = umbel_store::ReaderFilter::tokens(["space"]).unwrap();
    target_space
        .admin
        .snapshot()
        .expect("verified switched meta.move_record MUST allow snapshot() (#252)");
    let mut live_doc = samples::document("notes/live-265", &["space"], "Auth body", "d-265");
    live_doc.space = "main".to_owned();
    live_doc.envelope.space = "main".to_owned();
    target_space
        .documents
        .put_document(live_doc.clone(), Expect::Any)
        .expect("verified switched target MUST allow put_document (#265)");
    assert!(
        target_space
            .documents
            .get_document("notes/live-265", &reader)
            .expect("verified switched target MUST allow get_document (#265)")
            .is_some()
    );
    assert_eq!(
        target_space
            .index
            .applied()
            .expect("verified switched target MUST allow index.applied (#265)"),
        0
    );

    // `#266`: Default standalone `EmbeddedBackend::new` (with NO `.with_move_record_verifier`)
    // MUST fail closed with `StoreError::Unavailable { retryable: false }` on move-bound spaces
    // right at open (`open_space` and `open_space_for_move_admin`) and on direct handles!
    let standalone_backend = EmbeddedBackend::new(dir2.path(), opts());
    assert!(
        matches!(
            standalone_backend.open_space("main"),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone EmbeddedBackend::new without verifier MUST fail closed at open_space (#266)"
    );
    assert!(
        matches!(
            standalone_backend.open_space_for_move_admin(&sdir2, "main"),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone EmbeddedBackend::new without verifier MUST fail closed at open_space_for_move_admin"
    );
    // Direct constructors without verifier MUST fail closed immediately at open time (`#266`, R6).
    assert!(
        matches!(
            umbel_store_embedded::SqliteStore::open(&sdir2, "main", opts()),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone SqliteStore::open without verifier MUST fail closed on move-bound space (#266)"
    );
    assert!(
        matches!(
            umbel_store_embedded::TantivyIndex::open(&sdir2, "main", opts()),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone TantivyIndex::open without verifier MUST fail closed on move-bound space (#266)"
    );
    assert!(
        matches!(
            umbel_store_embedded::SqliteMemoryStore::open(&sdir2, "main", opts()),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone SqliteMemoryStore::open without verifier MUST fail closed on move-bound space (#266)"
    );

    // `#265`: Tamper `move.json` `moveRecord.mac` (keeping `state = "switched"` and matching
    // `to.storeId`): retained `target_space` document reads/writes, memory reads/writes, and
    // lexical index reads/writes MUST ALL fail closed with `StoreError::Corrupt`!
    write_move_json(
        "switched",
        serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "state": "switched",
            "to": { "backend": "embedded", "storeId": sid },
            "mac": "hmac-sha256:tampered-265"
        }),
    );
    assert!(
        matches!(
            target_space
                .documents
                .get_document("notes/live-265", &reader),
            Err(StoreError::Corrupt(_))
        ),
        "retained embedded doc read MUST fail Corrupt on tampered switched MAC (#265)"
    );
    assert!(
        matches!(
            target_space.documents.put_document(live_doc, Expect::Any),
            Err(StoreError::Corrupt(_))
        ),
        "retained embedded doc write MUST fail Corrupt on tampered switched MAC (#265)"
    );
    assert!(
        matches!(target_space.index.applied(), Err(StoreError::Corrupt(_))),
        "retained embedded index read MUST fail Corrupt on tampered switched MAC (#265)"
    );
    assert!(
        matches!(target_space.index.writer(), Err(StoreError::Corrupt(_))),
        "retained embedded index writer MUST fail Corrupt on tampered switched MAC (#265)"
    );
    assert!(
        matches!(target_space.memory.head(), Err(StoreError::Corrupt(_))),
        "retained embedded memory read MUST fail Corrupt on tampered switched MAC (#265)"
    );
    let mut entry = samples::memory_entry(1, "human:ada", &["space"], "tamper", "must fail");
    entry.scope.space = "main".to_owned();
    entry.envelope.space = "main".to_owned();
    let batch = samples::memory_batch(samples::MEMORY_AT, vec![entry]);
    let mem_res = target_space.memory.write(batch);
    assert!(
        matches!(mem_res, Err(StoreError::Corrupt(_))),
        "retained embedded memory write MUST fail Corrupt on tampered switched MAC (#265), got: {mem_res:?}"
    );
}

/// Pass 18 embedded guards (`#276`, `#277`, `#279`):
/// 1. `#276`: Standalone `EmbeddedBackend::new` (without verifier) fails closed (`Unavailable`) on
///    ordinary `StoreAdmin::check()`, and `TantivyIndex::applied_for_move` / `indexed_docs_for_move`
///    / `chunks_for_move` / `begin_write_for_move` fail closed without a verifier and return
///    `Corrupt` on tampered `meta.move_record` MACs.
/// 2. `#277`: All embedded copy-write paths (`verify_embedded_copying_target`,
///    `set_embedded_graph_applied_for_move`, `import_embedded_move_aux_for_move`, `import_for_move`,
///    and `TantivyIndex::begin_write_for_move`) authenticate `meta.move_record` under lock and fail
///    closed with `Corrupt` when `mac` is tampered while `state == "copying"`.
/// 3. `#279`: Streaming 64-row memory `check()` and `reindex()` work across >64 live + forgotten
///    records without buffering the whole table in RAM.
#[test]
fn embedded_pass18_admin_check_lexical_copy_auth_and_paged_memory_scan() {
    use umbel_store::archive::MoveAuxState;
    use umbel_store::memory::{AsOf, Forget, ForgetSelector, ReadFlags, RecallQuery, ScopeQuery};
    use umbel_store::{MemoryQuery, ReaderFilter};

    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-emb-pass18";
    let expected_mac = "hmac-sha256:valid-pass18-mac";
    let verifier: umbel_store_embedded::MoveRecordVerifier =
        std::sync::Arc::new(move |_space, _sid, raw| {
            let v: serde_json::Value =
                serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
            if v.get("mac").and_then(serde_json::Value::as_str) != Some(expected_mac) {
                return Err(StoreError::Corrupt("embedded MAC mismatch".to_owned()));
            }
            Ok(())
        });

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": expected_mac
            })
            .to_string())
        },
    )
    .expect("prepare copying target");

    // `#276` + R6: Standalone `TantivyIndex::open` without verifier fails closed immediately at
    // open time on an unauthenticated copying target (and `open_for_move_admin` without verifier
    // fails closed too).
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    assert!(matches!(
        umbel_store_embedded::TantivyIndex::open(&space_dir, "main", opts()),
        Err(StoreError::Unavailable { retryable: false })
    ));
    assert!(matches!(
        umbel_store_embedded::TantivyIndex::open_for_move_admin(
            &space_dir,
            "main",
            opts(),
            None,
            None,
        ),
        Err(StoreError::Unavailable { retryable: false })
    ));
    // Standalone `EmbeddedBackend::new` without verifier fails closed at ordinary `open_space`
    // AND `open_space_for_move_admin`!
    let standalone_backend = EmbeddedBackend::new(dir.path(), opts());
    assert!(
        matches!(
            standalone_backend.open_space("main"),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone EmbeddedBackend::new without verifier MUST fail closed at open_space"
    );
    assert!(
        matches!(
            standalone_backend.open_space_for_move_admin(&space_dir, "main"),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "standalone EmbeddedBackend::new without verifier MUST fail closed at open_space_for_move_admin"
    );

    // Open a valid pre-switch admin handle BEFORE tampering the MAC so we verify both fresh
    // open refusal and retained-handle copy-write/check refusal.
    let verified_backend =
        EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(verifier.clone());
    let opened = verified_backend
        .open_space_for_move_admin(&space_dir, "main")
        .unwrap();

    // Tamper `move.json` `moveRecord.mac` while keeping `state = "copying"`, `id`, `space`, `to`!
    let tampered = serde_json::json!({
        "version": 1,
        "state": "copying",
        "moveId": move_id,
        "storeId": sid,
        "moveRecord": serde_json::json!({
            "version": 1,
            "id": move_id,
            "space": "main",
            "state": "copying",
            "to": { "backend": "embedded", "storeId": sid },
            "mac": "hmac-sha256:tampered-pass18"
        }).to_string()
    });
    std::fs::write(space_dir.join("move.json"), tampered.to_string()).unwrap();

    assert!(matches!(
        verified_backend.open_space_concrete("main"),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        verified_backend.open_space_for_move_admin(&space_dir, "main"),
        Err(StoreError::Corrupt(_))
    ));

    // `#277`: ALL FIVE embedded copy-write paths + `check_for_move` + lexical move accessors MUST
    // fail closed with `StoreError::Corrupt`!
    assert!(matches!(
        umbel_store_embedded::verify_embedded_copying_target(
            &space_dir,
            "main",
            opts(),
            move_id,
            &sid,
            None,
            Some(&verifier),
        ),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        umbel_store_embedded::set_embedded_graph_applied_for_move(
            &space_dir,
            "main",
            opts(),
            move_id,
            &sid,
            0,
            None,
            Some(&verifier),
        ),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        umbel_store_embedded::import_embedded_move_aux_for_move(
            &space_dir,
            "main",
            opts(),
            move_id,
            &sid,
            &MoveAuxState::default(),
            None,
            Some(&verifier),
        ),
        Err(StoreError::Corrupt(_))
    ));
    let mut empty_iter =
        std::iter::empty::<Result<umbel_store::archive::ArchiveItem, StoreError>>();
    assert!(matches!(
        opened.admin.import_archive_for_move(
            &mut empty_iter,
            None,
            None,
            None,
            None,
            false,
            false,
            move_id,
            &sid,
        ),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        opened.admin.check_for_move(move_id, &sid, &["copying"]),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        opened.tantivy.begin_write_for_move(move_id, &sid),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        opened.tantivy.applied_for_move(move_id, &sid, &["copying"]),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        opened
            .tantivy
            .indexed_docs_for_move(&reader, move_id, &sid, &["copying"]),
        Err(StoreError::Corrupt(_))
    ));
    assert!(matches!(
        opened
            .tantivy
            .chunks_for_move("notes/a", &reader, move_id, &sid, &["copying"]),
        Err(StoreError::Corrupt(_))
    ));

    // `#279`: Streamed 64-row memory `check()` and `reindex()` across 75 records (> 1 batch)!
    let paged_dir = tempfile::tempdir().unwrap();
    let paged_backend = EmbeddedBackend::new(paged_dir.path(), opts());
    let paged_space = paged_backend.open_space("paged").unwrap();
    let mut entries = Vec::new();
    for i in 1..=75u64 {
        let mut e = samples::memory_entry(
            i,
            "human:ada",
            &["space"],
            &format!("subj-{i:03}"),
            &format!("paged-body-token-{i:03}"),
        );
        e.scope.space = "paged".to_owned();
        e.envelope.space = "paged".to_owned();
        entries.push(e);
    }
    let receipt = paged_space
        .memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write 75 memory records");
    assert_eq!(receipt.entries.len(), 75);
    // Forget 3 records spanning before and after the 64-row batch boundary.
    paged_space
        .memory
        .forget(Forget {
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![
                receipt.entries[0].id.clone(),
                receipt.entries[63].id.clone(),
                receipt.entries[74].id.clone(),
            ]),
            at: samples::MEMORY_AT + 10,
            trace_id: Some("paged-forget".to_owned()),
        })
        .expect("forget 3 records");
    let chk = paged_space.admin.check().expect("paged admin.check()");
    assert!(
        chk.healthy(),
        "paged 75-record admin.check() must be healthy (#279): {:?}",
        chk.findings
    );
    let reidx = paged_space.memory.reindex(true).expect("paged reindex");
    assert_eq!(
        reidx.reindexed, 72,
        "72 live records reindexed across pages"
    );
    assert_eq!(reidx.unreadable, 0);
    let mk_query = |q: &str| {
        let now = samples::MEMORY_AT + 20;
        RecallQuery {
            query: MemoryQuery::parse(q).unwrap(),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags: ReadFlags {
                include_flagged: true,
                include_expired: false,
                now,
            },
            limit: 10,
        }
    };
    let q_first = paged_space
        .memory
        .recall(&mk_query("paged-body-token-002"), &reader)
        .expect("recall batch 1");
    let q_last = paged_space
        .memory
        .recall(&mk_query("paged-body-token-074"), &reader)
        .expect("recall batch 2");
    assert_eq!(q_first.hits.len(), 1, "record in batch 1 must be indexed");
    assert_eq!(q_last.hits.len(), 1, "record in batch 2 must be indexed");
}

/// Pass 19 embedded guards (`#289`, `#290`, `#294`):
/// 1. `#289`: `compute_embedded_move_content_digest`, `export_embedded_move_aux`, and
///    `read_embedded_graph_applied` authenticate `meta.move_record` under `move.lock` + read tx:
///    they fail closed (`Unavailable`) without a verifier and `Corrupt` on a tampered MAC.
/// 2. `#290`: `import_embedded_move_aux_for_move` serializes against `store.sqlite3` write txs
///    under `move.lock` shared and re-authenticates `meta.move_record` inside its `store.sqlite3`
///    `BEGIN IMMEDIATE` tx before touching `memory.sqlite3`, so a concurrent transition out of
///    `copying` cannot leave orphaned `memory.sqlite3` writes behind.
/// 3. `#294`: The 64-row paged memory scan (`check()` and `reindex()`) includes valid nonpositive
///    SQLite `rowid <= 0` rows (`rowid = -5` and `rowid = 0`).
#[test]
fn embedded_pass19_move_target_read_auth_aux_atomicity_and_nonpositive_rowid_scan() {
    use umbel_store::archive::{MoveAuxState, MoveRecordKind};
    use umbel_store::memory::{AsOf, EraseRequest, ReadFlags, RecallQuery, ScopeQuery};
    use umbel_store::{MemoryQuery, ReaderFilter};

    let dir = tempfile::tempdir().unwrap();
    let space_dir = dir.path().join("main");
    let move_id = "mv-emb-pass19";
    let expected_mac = "hmac-sha256:valid-pass19-mac";
    let verifier: umbel_store_embedded::MoveRecordVerifier =
        std::sync::Arc::new(move |_space, _sid, raw| {
            let v: serde_json::Value =
                serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
            if v.get("mac").and_then(serde_json::Value::as_str) != Some(expected_mac) {
                return Err(StoreError::Corrupt("embedded MAC mismatch".to_owned()));
            }
            Ok(())
        });

    let sid = umbel_store_embedded::prepare_embedded_move_target(
        &space_dir,
        "main",
        move_id,
        opts(),
        &verifier,
        |store_id| {
            Ok(serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": store_id },
                "mac": expected_mac
            })
            .to_string())
        },
    )
    .expect("prepare copying target");

    // 1a. `#289`: Without a verifier, ALL THREE read helpers fail closed with `Unavailable`.
    assert!(
        matches!(
            umbel_store_embedded::compute_embedded_move_content_digest(
                &space_dir,
                "main",
                move_id,
                &sid,
                &["copying"],
                opts(),
                None,
                None,
            ),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "compute_embedded_move_content_digest MUST fail Unavailable without verifier (#289)"
    );
    assert!(
        matches!(
            umbel_store_embedded::export_embedded_move_aux(
                &space_dir,
                "main",
                opts(),
                1_000,
                Some((move_id, &sid, &["copying"])),
                None,
                None,
            ),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "export_embedded_move_aux MUST fail Unavailable without verifier (#289)"
    );
    assert!(
        matches!(
            umbel_store_embedded::read_embedded_graph_applied(
                &space_dir,
                "main",
                opts(),
                Some((move_id, &sid, &["copying"])),
                None,
                None,
            ),
            Err(StoreError::Unavailable { retryable: false })
        ),
        "read_embedded_graph_applied MUST fail Unavailable without verifier (#289)"
    );

    // 1b. With a valid verifier, all three succeed on a valid `copying` target.
    assert!(
        umbel_store_embedded::compute_embedded_move_content_digest(
            &space_dir,
            "main",
            move_id,
            &sid,
            &["copying"],
            opts(),
            None,
            Some(std::sync::Arc::clone(&verifier)),
        )
        .is_ok()
    );
    assert!(
        umbel_store_embedded::export_embedded_move_aux(
            &space_dir,
            "main",
            opts(),
            1_000,
            Some((move_id, &sid, &["copying"])),
            None,
            Some(&verifier),
        )
        .is_ok()
    );
    assert_eq!(
        umbel_store_embedded::read_embedded_graph_applied(
            &space_dir,
            "main",
            opts(),
            Some((move_id, &sid, &["copying"])),
            None,
            Some(&verifier),
        )
        .unwrap(),
        0
    );

    // 2. `#290`: While another connection holds a `BEGIN IMMEDIATE` write tx on `store.sqlite3`
    //    (e.g. a concurrent transition), `import_embedded_move_aux_for_move` MUST block on
    //    `store.sqlite3` and fail `Busy` WITHOUT creating `memory.sqlite3` or mutating state.
    let store_db = space_dir.join("store/store.sqlite3");
    let mem_db = space_dir.join("store/memory.sqlite3");
    assert!(!mem_db.exists());
    let aux_payload = MoveAuxState {
        record_kinds: vec![MoveRecordKind {
            ns: "custom".to_owned(),
            kind: "note".to_owned(),
            decl_hash: "h-1".to_owned(),
            decl_json: r#"{"fields":{}}"#.to_owned(),
            stale: false,
        }],
        erase_requests: vec![EraseRequest {
            id: "er-pass19".to_owned(),
            target: "human:ada".to_owned(),
            plan: "hash-pass19".to_owned(),
            first: "human:ada".to_owned(),
            at: 1_000,
            expires_at: 9_000_000,
        }],
        erase_dry_runs: Vec::new(),
        erasure_notices: Vec::new(),
        erasure_acks: Vec::new(),
    };
    {
        let mut locker = rusqlite::Connection::open(&store_db).unwrap();
        let tx = locker
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        let short_opts = StoreOptions {
            lock_timeout_ms: 80,
        };
        let busy_res = umbel_store_embedded::import_embedded_move_aux_for_move(
            &space_dir,
            "main",
            short_opts,
            move_id,
            &sid,
            &aux_payload,
            None,
            Some(&verifier),
        );
        assert!(
            matches!(busy_res, Err(StoreError::Busy)),
            "aux import MUST serialize on store.sqlite3 write tx (#290), got {busy_res:?}"
        );
        assert!(
            !mem_db.exists(),
            "blocked aux import MUST NOT create memory.sqlite3 before authenticating inside store.sqlite3 tx (#290)"
        );
        drop(tx);
    }

    // 1c. `#289`: Tamper `move.json` `moveRecord.mac` (keeping `state = "copying"` intact) and
    //     verify ALL THREE read helpers fail closed with `StoreError::Corrupt`.
    {
        let tampered = serde_json::json!({
            "version": 1,
            "state": "copying",
            "moveId": move_id,
            "storeId": sid,
            "moveRecord": serde_json::json!({
                "version": 1,
                "id": move_id,
                "space": "main",
                "state": "copying",
                "to": { "backend": "embedded", "storeId": sid },
                "mac": "hmac-sha256:tampered-pass19"
            }).to_string()
        });
        std::fs::write(space_dir.join("move.json"), tampered.to_string()).unwrap();
    }
    assert!(
        matches!(
            umbel_store_embedded::compute_embedded_move_content_digest(
                &space_dir,
                "main",
                move_id,
                &sid,
                &["copying"],
                opts(),
                None,
                Some(std::sync::Arc::clone(&verifier)),
            ),
            Err(StoreError::Corrupt(_))
        ),
        "compute_embedded_move_content_digest MUST fail Corrupt on tampered MAC (#289)"
    );
    assert!(
        matches!(
            umbel_store_embedded::export_embedded_move_aux(
                &space_dir,
                "main",
                opts(),
                1_000,
                Some((move_id, &sid, &["copying"])),
                None,
                Some(&verifier),
            ),
            Err(StoreError::Corrupt(_))
        ),
        "export_embedded_move_aux MUST fail Corrupt on tampered MAC (#289)"
    );
    assert!(
        matches!(
            umbel_store_embedded::read_embedded_graph_applied(
                &space_dir,
                "main",
                opts(),
                Some((move_id, &sid, &["copying"])),
                None,
                Some(&verifier),
            ),
            Err(StoreError::Corrupt(_))
        ),
        "read_embedded_graph_applied MUST fail Corrupt on tampered MAC (#289)"
    );

    // 3. `#294`: Valid SQLite rows with `rowid <= 0` (`-5` and `0`) MUST be scanned by BOTH
    //    `admin.check()` and `memory.reindex(true)` (not skipped by `WHERE rowid > 0`).
    let rowid_dir = tempfile::tempdir().unwrap();
    let rowid_backend = EmbeddedBackend::new(rowid_dir.path(), opts());
    let rowid_space = rowid_backend.open_space("nonpos").unwrap();
    let mut entries = Vec::new();
    for (idx, tok) in [
        (1u64, "neg-rowid-token-minus-five"),
        (2u64, "zero-rowid-token-zero"),
        (3u64, "pos-rowid-token-positive"),
    ] {
        let mut e = samples::memory_entry(idx, "human:ada", &["space"], &format!("s-{idx}"), tok);
        e.scope.space = "nonpos".to_owned();
        e.envelope.space = "nonpos".to_owned();
        entries.push(e);
    }
    let receipt = rowid_space
        .memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write 3 memory records");
    assert_eq!(receipt.entries.len(), 3);
    let neg_id = receipt.entries[0].id.clone();
    let zero_id = receipt.entries[1].id.clone();
    {
        let conn = rusqlite::Connection::open(rowid_dir.path().join("nonpos/store/memory.sqlite3"))
            .unwrap();
        conn.execute(
            "UPDATE records SET rowid = -5 WHERE id = ?1",
            [neg_id.as_str()],
        )
        .expect("set rowid = -5");
        conn.execute(
            "UPDATE records SET rowid = 0 WHERE id = ?1",
            [zero_id.as_str()],
        )
        .expect("set rowid = 0");
    }
    let chk = rowid_space.admin.check().expect("nonpos admin.check()");
    assert!(
        chk.healthy(),
        "admin.check() with rowid <= 0 must be healthy (#294): {:?}",
        chk.findings
    );
    let reidx = rowid_space.memory.reindex(true).expect("nonpos reindex");
    assert_eq!(
        reidx.reindexed, 3,
        "reindex(true) MUST include rowid = -5 and rowid = 0 (#294), got {reidx:?}"
    );
    assert_eq!(reidx.unreadable, 0);
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let mk_query = |q: &str| {
        let now = samples::MEMORY_AT + 20;
        RecallQuery {
            query: MemoryQuery::parse(q).unwrap(),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags: ReadFlags {
                include_flagged: true,
                include_expired: false,
                now,
            },
            limit: 10,
        }
    };
    assert_eq!(
        rowid_space
            .memory
            .recall(&mk_query("neg-rowid-token-minus-five"), &reader)
            .expect("recall rowid -5")
            .hits
            .len(),
        1,
        "rowid = -5 record must be recalled after reindex (#294)"
    );
    assert_eq!(
        rowid_space
            .memory
            .recall(&mk_query("zero-rowid-token-zero"), &reader)
            .expect("recall rowid 0")
            .hits
            .len(),
        1,
        "rowid = 0 record must be recalled after reindex (#294)"
    );
}

/// A snapshot retained across a real `store-move` source retirement authenticates the signed
/// `moveRecord` that `move.json` keeps (#4505). With the record as signed it answers `Retired`;
/// with its MAC tampered, `Corrupt`. Portable: the retirement deletes the databases itself, so
/// no test step unlinks a file the snapshot holds open.
#[test]
fn retained_snapshot_authenticates_the_retired_move_record_mac() {
    const GOOD: &str = "hmac-sha256:good-4505";
    let verifier: umbel_store_embedded::MoveRecordVerifier = std::sync::Arc::new(|_, _, raw| {
        let v: serde_json::Value =
            serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        if v.get("mac").and_then(serde_json::Value::as_str) == Some(GOOD) {
            Ok(())
        } else {
            Err(StoreError::Corrupt("bad test move record MAC".to_owned()))
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let backend =
        EmbeddedBackend::new(dir.path(), opts()).with_move_record_verifier(verifier.clone());
    let space_dir = backend.space_dir("main");
    let space = backend.open_space_concrete("main").unwrap();
    let mut doc = samples::document("notes/r", &["space"], "body", "d1");
    doc.space = "main".to_owned();
    doc.envelope.space = "main".to_owned();
    umbel_store::DocumentStore::put_document(space.sqlite.as_ref(), doc, Expect::Any).unwrap();
    let snap = umbel_store::StoreAdmin::snapshot(space.admin.as_ref()).unwrap();
    drop(space);

    let sid = umbel_store_embedded::read_embedded_store_id_fast(&space_dir, opts())
        .unwrap()
        .expect("store id");
    let record = serde_json::json!({
        "version": 1,
        "id": "mv-4505",
        "space": "main",
        "from": { "backend": "embedded", "storeId": sid },
        "to": { "backend": "pg1", "storeId": "pg-dst-4505" },
        "state": "switched",
        "frozenAt": "2026-12-07T00:00:00.000Z",
        "mac": GOOD
    })
    .to_string();
    umbel_store_embedded::retire_embedded_space_dir_with_record(
        &space_dir,
        "main",
        umbel_store::RetiredMark {
            move_id: "mv-4505".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-07T00:01:00.000Z".to_owned(),
            completed: false,
        },
        Some(&sid),
        false,
        Some(&record),
        opts(),
        None,
        Some(&verifier),
    )
    .expect("source retirement with a signed record");
    assert!(!space_dir.join("store/store.sqlite3").exists());
    assert!(!space_dir.join("moved.json").exists());

    let answers = |snap: &dyn umbel_store::SpaceSnapshot| {
        [
            snap.archive_digest().map(drop),
            snap.content_digest().map(drop),
            snap.export(&mut |_| Ok(())),
        ]
    };
    for answer in answers(snap.as_ref()) {
        assert!(
            matches!(answer, Err(StoreError::Retired { .. })),
            "a validly signed record answers Retired, got {answer:?}"
        );
    }

    let move_path = space_dir.join("move.json");
    let mut move_file: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&move_path).unwrap()).unwrap();
    let tampered = move_file["moveRecord"]
        .as_str()
        .expect("move.json keeps the signed record")
        .replace(GOOD, "hmac-sha256:TAMPERED");
    move_file["moveRecord"] = serde_json::Value::String(tampered);
    std::fs::write(&move_path, move_file.to_string()).unwrap();
    for answer in answers(snap.as_ref()) {
        assert!(
            matches!(answer, Err(StoreError::Corrupt(_))),
            "a tampered record MAC answers Corrupt, got {answer:?}"
        );
    }
}
