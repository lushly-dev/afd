//! Integration tests for `EmbeddedBackend`, `EmbeddedSpaceAdmin` (`StoreAdmin`),
//! `EmbeddedSpaceSnapshot`, archive export/import/digests, freeze/thaw, and retire/resume.

use serde_json::json;
use tempfile::tempdir;
use umbel_store::archive::ArchiveItem;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, Forget, ForgetSelector};
use umbel_store::{
    Backend, BackendKind, DocGraph, Edge, Expect, FreezeMark, GraphBatch, Node, ReadFlags,
    ReaderFilter, RetiredMark, STORE_TRAITS_VERSION, StoreError,
};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 2_000,
    }
}

#[test]
fn backend_descriptor_provision_and_list_spaces() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());

    let desc = backend.descriptor().unwrap();
    assert_eq!(desc.kind, BackendKind::Embedded);
    assert_eq!(desc.crate_name, "umbel-store-embedded");
    assert!(!desc.has_epochs);
    assert!(backend.list_spaces().unwrap().is_empty());

    let space = backend.provision_space("alpha").unwrap();
    assert_eq!(backend.list_spaces().unwrap(), vec!["alpha"]);

    // Provisioning an already-populated space refuses with Conflict.
    let mut doc = samples::document("notes/doc-1", &["space"], "hello", "tr-1");
    doc.space = "alpha".into();
    doc.envelope.space = "alpha".into();
    space.documents.put_document(doc, Expect::Any).unwrap();
    assert!(matches!(
        backend.provision_space("alpha"),
        Err(StoreError::Conflict { .. })
    ));

    // Keys admin is explicitly unsupported on embedded.
    assert!(matches!(
        space.admin.keys(),
        Err(StoreError::Unsupported(_))
    ));
}

#[test]
fn show_check_and_stable_store_id() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();

    let first_show = space.admin.show(&reader, true).unwrap();
    assert_eq!(first_show.space, "main");
    assert_eq!(first_show.backend, BackendKind::Embedded);
    assert_eq!(first_show.store_version, STORE_TRAITS_VERSION);
    assert!(!first_show.store_id.is_empty());
    assert!(!first_show.memory.provisioned);
    assert!(first_show.totals.is_some());
    assert!(first_show.frozen.is_none());

    // Reopening returns the exact same store_id.
    drop(space);
    let reopened = backend.open_space("main").unwrap();
    let second_show = reopened.admin.show(&reader, false).unwrap();
    assert_eq!(second_show.store_id, first_show.store_id);
    assert!(second_show.totals.is_none());

    let report = reopened.admin.check().unwrap();
    assert!(report.healthy(), "findings: {:?}", report.findings);
}

#[test]
fn freeze_blocks_writes_allows_reads_persists_across_reopen_and_thaws() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let t0 = samples::MEMORY_AT;

    space
        .documents
        .put_document(
            samples::document("notes/doc-1", &["space"], "before freeze", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let entry = samples::memory_entry(1, "human:ada", &["space"], "fact", "secret fact");
    let mem_id = entry.id.clone();
    space
        .memory
        .write(samples::memory_batch(t0, vec![entry]))
        .unwrap();

    let mark = FreezeMark {
        move_id: "mv-1".into(),
        target_backend: "pg-main".into(),
        frozen_at: "2026-11-29T12:00:00.000Z".into(),
    };
    space.admin.freeze(mark.clone()).unwrap();

    // Double freeze refuses with Frozen.
    assert!(matches!(space.admin.freeze(mark), Err(StoreError::Frozen)));

    // Reads continue to succeed while frozen.
    assert!(
        space
            .documents
            .get_document("notes/doc-1", &reader)
            .unwrap()
            .is_some()
    );
    assert!(
        space
            .memory
            .get(&mem_id, AsOf::at(t0), ReadFlags::at(t0), &reader)
            .unwrap()
            .is_some()
    );
    assert!(
        space
            .memory
            .erase_targets(&["human:ada".into()], None)
            .is_ok()
    );
    assert!(
        space
            .memory
            .erase_request("nonexistent", t0)
            .unwrap()
            .is_none()
    );
    let show = space.admin.show(&reader, false).unwrap();
    assert!(show.frozen.is_some());

    // Every write surface refuses with StoreError::Frozen.
    assert!(matches!(
        space.documents.put_document(
            samples::document("notes/doc-2", &["space"], "nope", "tr-2"),
            Expect::Any
        ),
        Err(StoreError::Frozen)
    ));
    assert!(matches!(
        space.graph.apply(
            GraphBatch {
                entries: vec![(
                    "notes/doc-1".into(),
                    Some(DocGraph {
                        nodes: vec![Node {
                            id: "n-1".into(),
                            kind: "concept".into(),
                            label: "N1".into(),
                        }],
                        edges: vec![],
                    }),
                )],
            },
            1,
        ),
        Err(StoreError::Frozen)
    ));
    assert!(matches!(space.index.writer(), Err(StoreError::Frozen)));
    // Only this space's backup guard takes its index's writer lock, which keeps out every other
    // holder.
    {
        let concrete = backend.open_space_concrete("main").unwrap();
        let guard = umbel_store_embedded::lock_space_for_backup(
            &dir.path().join("main"),
            std::time::Duration::from_millis(opts().lock_timeout_ms),
        )
        .unwrap();
        let held = concrete.tantivy.writer_for_backup(&guard).unwrap();
        assert!(matches!(
            concrete.tantivy.writer_for_backup(&guard),
            Err(StoreError::Busy)
        ));
        drop(held);
        drop(concrete.tantivy.writer_for_backup(&guard).unwrap());
        drop(backend.open_space("other").unwrap());
        let foreign = umbel_store_embedded::lock_space_for_backup(
            &dir.path().join("other"),
            std::time::Duration::from_millis(opts().lock_timeout_ms),
        )
        .unwrap();
        assert!(matches!(
            concrete.tantivy.writer_for_backup(&foreign),
            Err(StoreError::Invalid(_))
        ));
    }
    let entry2 = samples::memory_entry(2, "human:ada", &["space"], "fact", "nope");
    assert!(matches!(
        space
            .memory
            .write(samples::memory_batch(t0 + 1, vec![entry2])),
        Err(StoreError::Frozen)
    ));
    assert!(matches!(
        space.memory.forget(Forget {
            owner: "human:ada".into(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![mem_id.clone()]),
            at: t0 + 1,
            trace_id: Some("tr-f".into()),
        }),
        Err(StoreError::Frozen)
    ));

    // Freeze survives reopening in a fresh handle.
    drop(space);
    let reopened = backend.open_space("main").unwrap();
    assert!(matches!(
        reopened.documents.put_document(
            samples::document("notes/doc-2", &["space"], "still frozen", "tr-3"),
            Expect::Any
        ),
        Err(StoreError::Frozen)
    ));

    // Thaw re-enables writes and is idempotent.
    reopened.admin.thaw().unwrap();
    reopened.admin.thaw().unwrap();
    reopened
        .documents
        .put_document(
            samples::document("notes/doc-2", &["space"], "after thaw", "tr-4"),
            Expect::Any,
        )
        .unwrap();
    assert!(
        reopened
            .documents
            .get_document("notes/doc-2", &reader)
            .unwrap()
            .is_some()
    );
}

#[test]
fn export_import_round_trip_preserves_digests_and_snapshot_isolates_writes() {
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    let src_backend = EmbeddedBackend::new(src_dir.path(), opts());
    let dst_backend = EmbeddedBackend::new(dst_dir.path(), opts());

    let src = src_backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let t0 = samples::MEMORY_AT;

    // Populate documents, records, graph, index, and memory (with non-ASCII).
    let doc = samples::document(
        "notes/Doc-Ü1",
        &["space"],
        "Body with Ünïcödé and 日本語",
        "tr-1",
    );
    let expected_bytes = doc.bytes.clone();
    let rev = src.documents.put_document(doc, Expect::Any).unwrap().rev;
    src.documents
        .put_record(
            "notes",
            "item",
            "Rec-1",
            json!({ "text": "hello café" }),
            samples::envelope(&["space"], "tr-rec", "2026-11-29T10:00:00.000Z"),
            Expect::Any,
        )
        .unwrap();
    src.graph
        .apply(
            GraphBatch {
                entries: vec![(
                    "notes/Doc-Ü1".into(),
                    Some(DocGraph {
                        nodes: vec![
                            Node {
                                id: "n-1".into(),
                                kind: "entity".into(),
                                label: "Café".into(),
                            },
                            Node {
                                id: "n-2".into(),
                                kind: "entity".into(),
                                label: "Tea".into(),
                            },
                        ],
                        edges: vec![Edge {
                            from: "n-1".into(),
                            to: "n-2".into(),
                            kind: "related".into(),
                            weight: 1,
                        }],
                    }),
                )],
            },
            rev,
        )
        .unwrap();
    let mut writer = src.index.writer().unwrap();
    let doc_id = "notes/Doc-Ü1".to_owned();
    writer
        .replace(
            &doc_id,
            vec![samples::chunk(
                "notes/Doc-Ü1",
                0,
                "Intro",
                "Body with Ünïcödé",
                &["space"],
            )],
        )
        .unwrap();
    writer.commit(rev).unwrap();
    let entry = samples::memory_entry(1, "human:ada", &["space"], "café", "Remember café au lait");
    let mem_id = entry.id.clone();
    src.memory
        .write(samples::memory_batch(t0, vec![entry]))
        .unwrap();

    // Open snapshot BEFORE writing an extra document.
    let snap = src.admin.snapshot().unwrap();
    let snap_digests = snap.digests().unwrap();

    // Write after snapshot: must NOT appear in snapshot's export or digests.
    src.documents
        .put_document(
            samples::document(
                "notes/doc-later",
                &["space"],
                "written after snapshot",
                "tr-2",
            ),
            Expect::Any,
        )
        .unwrap();

    let mut exported = Vec::new();
    snap.export(&mut |item| {
        exported.push(item);
        Ok(())
    })
    .unwrap();
    assert_eq!(snap.digests().unwrap(), snap_digests);
    assert!(
        !exported.iter().any(|item| matches!(
            item,
            ArchiveItem::Document { id, .. } if id == "notes/doc-later"
        )),
        "snapshot must isolate post-snapshot writes"
    );

    // The archive holds no key material: without memory.keys beside the target, the import
    // refuses its live memory and writes nothing, documents included (#4539 row 26, D251).
    let dst = dst_backend.provision_space("main").unwrap();
    let mut keyless = exported.clone().into_iter().map(Ok);
    assert_eq!(
        dst.admin.import(&mut keyless).unwrap_err(),
        StoreError::KeysMissing
    );
    assert!(
        dst.documents
            .get_document(&doc_id, &reader)
            .unwrap()
            .is_none()
    );
    assert_eq!(dst.admin.snapshot().unwrap().heads().documents, 0);

    // Place memory.keys first; the import adopts it and unlocks plaintext.
    std::fs::copy(
        src_backend.space_dir("main").join("store/memory.keys"),
        dst_backend.space_dir("main").join("store/memory.keys"),
    )
    .unwrap();
    let mut iter = exported.into_iter().map(Ok);
    dst.admin.import(&mut iter).unwrap();

    // Digests (both archive and content) must match!
    let dst_digests = dst.admin.digest().unwrap();
    assert_eq!(dst_digests.archive, snap_digests.archive);
    assert_eq!(dst_digests.content, snap_digests.content);

    // Verify imported data is readable, including memory plaintext.
    let got_doc = dst
        .documents
        .get_document(&doc_id, &reader)
        .unwrap()
        .unwrap();
    assert_eq!(got_doc.bytes, expected_bytes);
    let got_mem = dst
        .memory
        .get(&mem_id, AsOf::at(t0), ReadFlags::at(t0), &reader)
        .unwrap()
        .unwrap();
    assert_eq!(got_mem.text, "Remember café au lait");

    // Importing again into a non-empty space refuses with Conflict.
    let mut empty_iter = std::iter::empty();
    assert!(matches!(
        dst.admin.import(&mut empty_iter),
        Err(StoreError::Conflict { .. })
    ));
}

#[test]
fn retire_invalidates_open_handles_removes_files_and_resume_completes_partial_retire() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let t0 = samples::MEMORY_AT;

    space
        .documents
        .put_document(
            samples::document("notes/doc-1", &["space"], "retire canary", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let entry = samples::memory_entry(1, "human:ada", &["space"], "secret", "retire memory canary");
    let mem_id = entry.id.clone();
    space
        .memory
        .write(samples::memory_batch(t0, vec![entry]))
        .unwrap();

    space
        .admin
        .retire(RetiredMark {
            move_id: "mv-retire".into(),
            target_backend: "pg-prod".into(),
            retired_at: "2026-11-29T13:00:00.000Z".into(),
            completed: false,
        })
        .unwrap();

    // Existing open handles must immediately return Retired { to: Some("pg-prod") }.
    for err in [
        space
            .documents
            .get_document("notes/doc-1", &reader)
            .unwrap_err(),
        space.graph.nodes(&["n-1".into()], &reader).unwrap_err(),
        space
            .memory
            .get(&mem_id, AsOf::at(t0), ReadFlags::at(t0), &reader)
            .unwrap_err(),
        space.index.applied().unwrap_err(),
    ] {
        assert_eq!(
            err,
            StoreError::Retired {
                to: Some("pg-prod".into())
            }
        );
    }

    // Data files are gone; move.json stays (D240).
    let space_dir = backend.space_dir("main");
    assert!(!space_dir.join("store/store.sqlite3").exists());
    assert!(!space_dir.join("store/memory.sqlite3").exists());
    assert!(!space_dir.join("store/memory.keys").exists());
    assert!(space_dir.join("move.json").is_file());

    // Reopening returns Retired.
    assert_eq!(
        backend.open_space("main").err(),
        Some(StoreError::Retired {
            to: Some("pg-prod".into())
        })
    );
    // retire_resume on already-completed space returns false; calling retire again returns Retired.
    assert!(!space.admin.retire_resume().unwrap());
    assert_eq!(
        space
            .admin
            .retire(RetiredMark {
                move_id: "mv-other".into(),
                target_backend: "pg-other".into(),
                retired_at: "2026-11-29T13:10:00.000Z".into(),
                completed: false,
            })
            .unwrap_err(),
        StoreError::Retired {
            to: Some("pg-prod".into())
        }
    );

    // Simulate a crash after step 1 (state = "retiring" with data still on disk) in another space.
    let partial = backend.open_space("beta").unwrap();
    let mut bdoc = samples::document("notes/doc-b", &["space"], "beta body", "tr-b");
    bdoc.space = "beta".into();
    bdoc.envelope.space = "beta".into();
    partial.documents.put_document(bdoc, Expect::Any).unwrap();
    let beta_dir = backend.space_dir("beta");
    drop(partial);
    let beta_sid: String = rusqlite::Connection::open(beta_dir.join("store/store.sqlite3"))
        .unwrap()
        .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
            r.get(0)
        })
        .unwrap();
    // D240: Step 1 publishes authoritative `move.json` with `state = "retiring"` bound to storeId.
    let retiring_json = serde_json::json!({
        "version": 1,
        "state": "retiring",
        "moveId": "mv-partial",
        "storeId": beta_sid,
        "targetBackend": "pg-beta",
        "retiredAt": "2026-11-29T13:05:00.000Z"
    });
    std::fs::write(
        beta_dir.join("move.json"),
        serde_json::to_string_pretty(&retiring_json).unwrap(),
    )
    .unwrap();
    // open_space rolls the unfinished retire forward and returns Retired.
    assert_eq!(
        backend.open_space("beta").err(),
        Some(StoreError::Retired {
            to: Some("pg-beta".into())
        })
    );
    assert!(!beta_dir.join("store/store.sqlite3").exists());
    let final_move: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(beta_dir.join("move.json")).unwrap())
            .unwrap();
    assert_eq!(final_move["state"], "retired");
}

#[test]
fn import_validates_memory_items_before_committing_documents() {
    let src_dir = tempdir().unwrap();
    let dst_dir = tempdir().unwrap();
    let src_backend = EmbeddedBackend::new(src_dir.path(), opts());
    let dst_backend = EmbeddedBackend::new(dst_dir.path(), opts());
    let src = src_backend.open_space("main").unwrap();
    src.documents
        .put_document(
            samples::document("notes/atomic", &["space"], "must not commit", "tr-a"),
            Expect::Any,
        )
        .unwrap();
    let mut items = Vec::new();
    src.admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
    items.push(ArchiveItem::Memory {
        id: "mem-1".into(),
        version: 1,
        state: umbel_store::archive::MemoryArchiveState::Live,
        metadata: json!({}),
        sealed: std::collections::BTreeMap::from([("body".into(), "!!!not-base64!!!".into())]),
        aad: 1,
        capture_erased: None,
    });
    let dst = dst_backend.provision_space("main").unwrap();
    let mut iter = items.into_iter().map(Ok);
    assert!(matches!(
        dst.admin.import(&mut iter).unwrap_err(),
        StoreError::Invalid(_)
    ));
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    assert!(
        dst.documents
            .get_document("notes/atomic", &reader)
            .unwrap()
            .is_none(),
        "malformed memory item must prevent earlier documents from committing"
    );
}

/// Generator for the golden embedded AD v1 archive fixture verified by
/// `umbel-store-postgres`'s `memory_lookup::review_embedded_exporter_v1_fixture_restores_reads_recalls_and_rotates`.
/// Run with:
/// `cargo test -p umbel-store-embedded --test it admin_archive::generate_postgres_embedded_v1_fixture -- --ignored --nocapture`
#[test]
#[ignore = "fixture generator for store-postgres cross-backend AD v1 restore test"]
fn generate_postgres_embedded_v1_fixture() {
    use umbel_store::memory::{Invalidate, InvalidationReason, MemoryWrite};

    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.provision_space("mem-embedded-v1").unwrap();
    let reader = ReaderFilter::tokens(["principal:human:ada"]).unwrap();

    let mut entry: MemoryWrite = samples::memory_entry(
        10,
        "human:ada",
        &["principal:human:ada"],
        "Embedded v1 fixture",
        "Genuine rusqlite embedded archive body with sealed constraints and note.",
    );
    entry.scope.space = "mem-embedded-v1".into();
    entry.envelope.space = "mem-embedded-v1".into();
    entry.envelope.constraints = Some(vec!["no-external-share".into()]);
    samples::agree(&mut entry);

    space
        .memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
        .expect("write v1");

    let id = samples::memory_id(10);
    space
        .memory
        .invalidate(
            Invalidate {
                id: id.clone(),
                by: "human:ada".into(),
                at: samples::MEMORY_AT + 50,
                valid_until: samples::MEMORY_AT + 10,
                reason: InvalidationReason::Outdated,
                note: Some("Superseded by newer calibration measurement.".into()),
                trace_id: Some("tr-inv-v1".into()),
                expect_version: None,
            },
            &reader,
        )
        .expect("invalidate to v2");

    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");

    assert!(
        items.iter().any(|i| matches!(
            i,
            ArchiveItem::Memory {
                version: 1,
                aad: 1,
                sealed,
                ..
            } if sealed.get("version").is_some_and(|v| !v.is_empty())
        )),
        "exported v1 must have aad=1 and non-empty sealed.version"
    );
    assert!(
        items.iter().any(|i| matches!(
            i,
            ArchiveItem::Memory {
                version: 2,
                aad: 1,
                sealed,
                ..
            } if sealed.get("version").is_some_and(|v| !v.is_empty())
        )),
        "exported v2 must have aad=1 and non-empty sealed.version"
    );

    let concrete = backend.open_space_concrete("mem-embedded-v1").unwrap();
    let keyfile_path = concrete.sqlite_memory.keys_path();
    let conn = rusqlite::Connection::open_with_flags(
        &keyfile_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .expect("open memory.keys");
    let raw_key: Vec<u8> = conn
        .query_row("SELECT key FROM record_keys WHERE id = ?1", [&id], |r| {
            r.get(0)
        })
        .expect("read record key");
    assert_eq!(raw_key.len(), 32);

    let b64 = umbel_store::base64url_encode(&raw_key);
    let json = serde_json::to_string(&items).expect("serialize items");
    println!("TEST_EMBEDDED_V1_RECORD_KEY_B64 = {b64:?}");
    println!("TEST_EMBEDDED_V1_ARCHIVE_JSON = {json}");
}

/// #3701, as #4539 row 26 (D251) amends it: an embedded import refuses an unresolved PostgreSQL
/// `Wrapped` descriptor (this store has no keyring) and writes nothing; one whose key a forget
/// destroyed restores erased; and malformed wrapped/mirror invariants are refused atomically.
#[test]
fn embedded_v3_refuses_unresolved_pg_wrapped_keys_and_checks_ad_v2_mirrors() {
    use umbel_store::StoreAdmin as _;
    use umbel_store::archive::{ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
    use umbel_store::memory::{Invalidate, InvalidationReason};

    let dir = tempdir().unwrap();
    let src_backend = EmbeddedBackend::new(dir.path().join("src"), opts());
    let src = src_backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    let t0 = samples::MEMORY_AT;

    let e1 = samples::memory_entry(
        1,
        "human:ada",
        &["space"],
        "live-v1",
        "Readable local record.",
    );
    let id1 = e1.id.clone();
    let e2 = samples::memory_entry(
        2,
        "human:ada",
        &["space"],
        "wrapped-v2",
        "Pending AD v2 record.",
    );
    let id2 = e2.id.clone();
    let e3 = samples::memory_entry(
        3,
        "human:ada",
        &["space"],
        "wrapped-mixed",
        "Pending migrated v1+v2 record.",
    );
    let id3 = e3.id.clone();

    src.memory
        .write(samples::memory_batch(t0, vec![e1, e2, e3]))
        .unwrap();
    for (target, note) in [(&id2, "v2 invalidation"), (&id3, "v3 invalidation")] {
        src.memory
            .invalidate(
                Invalidate {
                    id: target.clone(),
                    by: "human:ada".into(),
                    at: t0 + 10,
                    valid_until: t0 + 5,
                    reason: InvalidationReason::Outdated,
                    note: Some(note.into()),
                    trace_id: Some(format!("tr-inv-{target}")),
                    expect_version: None,
                },
                &reader,
            )
            .unwrap();
    }

    let mut base_items = Vec::new();
    src.admin
        .export(&mut |item| {
            base_items.push(item);
            Ok(())
        })
        .unwrap();

    let rec2_mirror = base64url_encode(b"opaque-pg-record-mirror-v2");
    let rec2_v1_mirror = base64url_encode(b"opaque-pg-version-mirror-rec2-v1");
    let rec2_v2_mirror = base64url_encode(b"opaque-pg-version-mirror-rec2-v2");
    let rec3_v2_mirror = base64url_encode(b"opaque-pg-version-mirror-rec3-v2");
    let rec2_wrapped = base64url_encode(&[0x01; 73]);
    let rec3_wrapped = base64url_encode(&[0x01; 73]);

    let mixed_items: Vec<ArchiveItem> = base_items
        .into_iter()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                metadata,
                mut sealed,
                capture_erased,
                ..
            } if id == id2 => {
                sealed
                    .entry("version".to_owned())
                    .or_insert_with(|| base64url_encode(b"opaque-pg-version-v2"));
                sealed.insert("recordMirror".to_owned(), rec2_mirror.clone());
                sealed.insert(
                    "versionMirror".to_owned(),
                    if version == 1 {
                        rec2_v1_mirror.clone()
                    } else {
                        rec2_v2_mirror.clone()
                    },
                );
                ArchiveItem::Memory {
                    id,
                    version,
                    state: MemoryArchiveState::Live,
                    metadata,
                    sealed,
                    aad: 2,
                    capture_erased,
                }
            }
            ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id3 => {
                if version == 2 {
                    sealed.insert("versionMirror".to_owned(), rec3_v2_mirror.clone());
                }
                ArchiveItem::Memory {
                    id,
                    version,
                    state: MemoryArchiveState::Live,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            ArchiveItem::MemoryKey { id, .. } if id == id2 => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Wrapped {
                    epoch: 7,
                    wrapped: rec2_wrapped.clone(),
                },
            },
            ArchiveItem::MemoryKey { id, .. } if id == id3 => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Wrapped {
                    epoch: 9,
                    wrapped: rec3_wrapped.clone(),
                },
            },
            other => other,
        })
        .collect();

    // Extract keyfile containing ONLY `id1` (matching a partial PG->Embedded restore where `id2`
    // and `id3` had missing epochs).
    let src_keys_path = src_backend
        .space_dir("main")
        .join("store")
        .join(umbel_store_embedded::KEYS_FILE);
    let mut partial_keys = umbel_store_embedded::read_keyfile_entries(
        &src_keys_path,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    partial_keys.entries.retain(|k, _| k == &id1);

    let dst_backend = EmbeddedBackend::new(dir.path().join("dst"), opts());
    let dst = dst_backend.open_space_concrete("main").unwrap();
    // Fail closed (#4539 row 26, D251): this store has no keyring, so `id2` and `id3` stay
    // unresolved, and the import refuses with the first one's epoch and writes nothing.
    let mut stream = mixed_items.clone().into_iter().map(Ok);
    assert_eq!(
        dst.admin
            .import_with_memory_keys(&mut stream, Some(&partial_keys))
            .unwrap_err(),
        StoreError::EpochMissing { epoch: 7 }
    );
    assert!(
        umbel_store_embedded::is_space_empty_readonly(&dst_backend.space_dir("main"), opts())
            .unwrap(),
        "a refused import leaves the target empty"
    );

    // A forget recorded on embedded destroys their keys (D83), which covers them.
    for id in [&id2, &id3] {
        partial_keys.entries.insert(
            id.clone(),
            umbel_store_embedded::ExportedKeyEntry::Destroyed {
                kind: umbel_store_embedded::DestroyedKeyKind::Forget,
                at: t0 + 50,
                settled: true,
            },
        );
    }
    let mut stream = mixed_items.clone().into_iter().map(Ok);
    dst.admin
        .import_with_memory_keys(&mut stream, Some(&partial_keys))
        .expect("import mixed Keyfile + Wrapped AD v2 items whose wrapped keys are destroyed");

    // The destroyed keys erase both records on import (D83): each restores as a
    // `forget-recovered` tombstone with an `erased` change, no `wrapped` descriptor or pending
    // wrapped row survives, and the keyfile record re-exports verbatim.
    let mut reexported = Vec::new();
    dst.admin
        .snapshot()
        .unwrap()
        .export(&mut |item| {
            reexported.push(item);
            Ok(())
        })
        .unwrap();
    for id in [&id2, &id3] {
        assert!(reexported.iter().any(|item| matches!(
            item,
            ArchiveItem::Memory { id: m, state: MemoryArchiveState::Tombstone, metadata, .. }
                if m == id && metadata["tombstoneKind"] == "forget-recovered"
        )));
        assert!(reexported.iter().any(|item| matches!(
            item,
            ArchiveItem::MemoryChange { id: m, change, .. } if m == id && change == "erased"
        )));
    }
    assert!(!reexported.iter().any(|item| matches!(
        item,
        ArchiveItem::MemoryKey {
            key: ArchiveMemoryKey::Wrapped { .. },
            ..
        }
    )));
    for item in mixed_items.iter().filter(|item| {
        matches!(item, ArchiveItem::Memory { id, .. } | ArchiveItem::MemoryKey { id, .. } if *id == id1)
    }) {
        assert!(reexported.contains(item), "{item:?} re-exports verbatim");
    }
    let live_conn =
        rusqlite::Connection::open(dst_backend.space_dir("main").join("store/memory.sqlite3"))
            .unwrap();
    for table in ["pending_wrapped_records", "pending_wrapped_versions"] {
        let left: i64 = live_conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 0, "{table}");
    }

    // The keyfile record opens normally; the erased ones read as nothing.
    let at = AsOf {
        valid: t0,
        recorded: t0 + 100,
    };
    let got1 = dst
        .handle
        .memory
        .get(&id1, at, ReadFlags::at(t0 + 100), &reader)
        .unwrap()
        .expect("id1 must remain readable");
    assert_eq!(got1.text, "Readable local record.");
    for id in [&id2, &id3] {
        assert!(
            dst.handle
                .memory
                .get(id, at, ReadFlags::at(t0 + 100), &reader)
                .unwrap()
                .is_none()
        );
    }

    // Negative validation cases must reject with `StoreError::Invalid` naming the specific cause
    // and leave target empty.
    let check_rejected = |label: &str, expected_substr: &str, mut bad: Vec<ArchiveItem>| {
        // In canonical order (D253), so the case meets the check it names, not the order check.
        bad.sort_by_key(ArchiveItem::sort_key);
        let bad_backend = EmbeddedBackend::new(dir.path().join(format!("bad-{label}")), opts());
        let bad_space = bad_backend.open_space("main").unwrap();
        let mut iter = bad.into_iter().map(Ok);
        let err = bad_space
            .admin
            .import(&mut iter)
            .expect_err(&format!("{label} must be rejected"));
        match &err {
            StoreError::Invalid(reason) => assert!(
                reason.contains(expected_substr),
                "{label}: expected reason containing `{expected_substr}`, got `{reason}`"
            ),
            other => panic!("{label}: expected StoreError::Invalid, got {other:?}"),
        }
        assert!(
            umbel_store_embedded::is_space_empty_readonly(&bad_backend.space_dir("main"), opts())
                .unwrap(),
            "{label}: target space must stay empty after rejection"
        );
    };

    // 1. aad == 2 paired with Keyfile descriptor (not Wrapped).
    let bad_keyfile_aad2: Vec<ArchiveItem> = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::MemoryKey { id, .. } if id == id2 => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Keyfile {
                    store_id: partial_keys.store_id.clone(),
                },
            },
            other => other,
        })
        .collect();
    // With `id2`'s key supplied live, the seal check before commit leaves an AD v2 record to
    // this check, which names the cause (#4735).
    let full_keys = umbel_store_embedded::read_keyfile_entries(
        &src_keys_path,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    assert!(matches!(
        full_keys.entries.get(&id2),
        Some(umbel_store_embedded::ExportedKeyEntry::Live(_))
    ));
    let mut sorted: Vec<ArchiveItem> = bad_keyfile_aad2.clone();
    sorted.sort_by_key(ArchiveItem::sort_key);
    let keyed_backend = EmbeddedBackend::new(dir.path().join("bad-aad2-keyed"), opts());
    let keyed = keyed_backend.open_space_concrete("main").unwrap();
    let mut stream = sorted.into_iter().map(Ok);
    match keyed
        .admin
        .import_with_memory_keys(&mut stream, Some(&full_keys))
    {
        Err(StoreError::Invalid(reason)) => assert!(
            reason.contains("without a wrapped key descriptor"),
            "aad2-with-keyfile, keyed: got `{reason}`"
        ),
        other => panic!("aad2-with-keyfile, keyed: expected Invalid, got {other:?}"),
    }
    check_rejected(
        "aad2-with-keyfile",
        "without a wrapped key descriptor",
        bad_keyfile_aad2,
    );

    // 2. aad == 2 missing `recordMirror`.
    let bad_missing_rm = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id2 => {
                sealed.remove("recordMirror");
                ArchiveItem::Memory {
                    id,
                    version,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "aad2-missing-record-mirror",
        "missing sealed.recordMirror",
        bad_missing_rm,
    );

    // 3. Orphan `Wrapped` key referencing no live record.
    let mut bad_orphan = mixed_items.clone();
    bad_orphan.push(ArchiveItem::MemoryKey {
        id: "mem_orphan_wrapped".to_owned(),
        key: ArchiveMemoryKey::Wrapped {
            epoch: 7,
            wrapped: rec2_wrapped.clone(),
        },
    });
    check_rejected(
        "orphan-wrapped-key",
        "memory-keys.jsonl names non-live memory record `mem_orphan_wrapped`",
        bad_orphan,
    );

    // 4. Versions of one record sealed at different AD versions.
    let bad_mixed_aad = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version: 2,
                state,
                metadata,
                mut sealed,
                capture_erased,
                ..
            } if id == id2 => {
                sealed.remove("recordMirror");
                ArchiveItem::Memory {
                    id,
                    version: 2,
                    state,
                    metadata,
                    sealed,
                    aad: 1,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "mixed-aad",
        "disagrees with earlier versions on aad",
        bad_mixed_aad,
    );

    // A `recordMirror` that differs across versions is no conflict (#5424): a reseal gives each
    // version fresh bytes. Without its key the record is refused for the missing epoch, as the
    // archive above is, and with its key destroyed it restores erased.
    let differing_rm: Vec<ArchiveItem> = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version: 2,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id2 => {
                sealed.insert(
                    "recordMirror".to_owned(),
                    base64url_encode(b"different-mirror"),
                );
                ArchiveItem::Memory {
                    id,
                    version: 2,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    let differing = EmbeddedBackend::new(dir.path().join("differing-mirror"), opts());
    let differing_space = differing.open_space_concrete("main").unwrap();
    let mut unresolved = umbel_store_embedded::read_keyfile_entries(
        &src_keys_path,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    unresolved.entries.retain(|k, _| k == &id1);
    let mut stream = differing_rm.clone().into_iter().map(Ok);
    assert_eq!(
        differing_space
            .admin
            .import_with_memory_keys(&mut stream, Some(&unresolved))
            .unwrap_err(),
        StoreError::EpochMissing { epoch: 7 }
    );
    let mut stream = differing_rm.into_iter().map(Ok);
    differing_space
        .admin
        .import_with_memory_keys(&mut stream, Some(&partial_keys))
        .expect("a differing recordMirror does not keep a destroyed record from restoring erased");
    let mut states = Vec::new();
    differing_space
        .admin
        .snapshot()
        .unwrap()
        .export(&mut |item| {
            if let ArchiveItem::Memory { id, state, .. } = item
                && id == id2
            {
                states.push(state);
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(states, [MemoryArchiveState::Tombstone]);

    // 5. aad == 2 missing `versionMirror`.
    let bad_missing_vm = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version: 1,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id2 => {
                sealed.remove("versionMirror");
                ArchiveItem::Memory {
                    id,
                    version: 1,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "aad2-missing-version-mirror",
        "missing sealed.versionMirror",
        bad_missing_vm,
    );

    // 6. aad == 2 missing `sealed.version`.
    let bad_missing_ver = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version: 1,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id2 => {
                sealed.remove("version");
                ArchiveItem::Memory {
                    id,
                    version: 1,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "aad2-missing-version",
        "missing non-empty sealed.version",
        bad_missing_ver,
    );

    // 7. Empty `recordMirror` and empty `versionMirror`.
    let bad_empty_rm = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id2 => {
                sealed.insert("recordMirror".to_owned(), String::new());
                ArchiveItem::Memory {
                    id,
                    version,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "empty-record-mirror",
        "empty sealed.recordMirror",
        bad_empty_rm,
    );

    let bad_empty_vm = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version: 2,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id3 => {
                sealed.insert("versionMirror".to_owned(), String::new());
                ArchiveItem::Memory {
                    id,
                    version: 2,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "empty-version-mirror",
        "empty sealed.versionMirror",
        bad_empty_vm,
    );

    // 8. aad == 1 carrying a `recordMirror`.
    let bad_aad1_rm = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::Memory {
                id,
                version: 1,
                state,
                metadata,
                mut sealed,
                aad,
                capture_erased,
            } if id == id3 => {
                sealed.insert("recordMirror".to_owned(), rec2_mirror.clone());
                ArchiveItem::Memory {
                    id,
                    version: 1,
                    state,
                    metadata,
                    sealed,
                    aad,
                    capture_erased,
                }
            }
            other => other,
        })
        .collect();
    check_rejected(
        "aad1-with-record-mirror",
        "must not carry sealed.recordMirror",
        bad_aad1_rm,
    );

    // 9. aad == 1 with `versionMirror` paired with `Keyfile` key (instead of `Wrapped`).
    let bad_aad1_vm_keyfile = mixed_items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::MemoryKey { id, .. } if id == id3 => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Keyfile {
                    store_id: partial_keys.store_id.clone(),
                },
            },
            other => other,
        })
        .collect();
    check_rejected(
        "aad1-version-mirror-with-keyfile",
        "without a wrapped key descriptor",
        bad_aad1_vm_keyfile,
    );

    // 10. Duplicate `Wrapped` key descriptor for the same record ID.
    let mut bad_dup_wrapped = mixed_items.clone();
    bad_dup_wrapped.push(ArchiveItem::MemoryKey {
        id: id2.clone(),
        key: ArchiveMemoryKey::Wrapped {
            epoch: 7,
            wrapped: rec2_wrapped.clone(),
        },
    });
    check_rejected(
        "duplicate-wrapped-key",
        "names one memory-keys.jsonl item twice",
        bad_dup_wrapped,
    );
}

#[test]
fn a_frozen_document_space_refuses_its_first_memory_write_without_provisioning() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc-1", &["space"], "before freeze", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    space
        .admin
        .freeze(FreezeMark {
            move_id: "mv-1".into(),
            target_backend: "pg-main".into(),
            frozen_at: "2026-11-29T12:00:00.000Z".into(),
        })
        .unwrap();
    let db = backend.space_dir("main").join("store/memory.sqlite3");
    assert!(!db.exists());
    let entry = samples::memory_entry(1, "human:ada", &["space"], "fact", "first");
    let batch = samples::memory_batch(samples::MEMORY_AT, vec![entry]);
    assert_eq!(space.memory.write(batch.clone()), Err(StoreError::Frozen));
    assert!(!db.exists());
    space.admin.thaw().unwrap();
    assert_eq!(space.memory.write(batch).unwrap().to_rev, Some(1));
    assert!(db.is_file());
}
