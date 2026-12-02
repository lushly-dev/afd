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

    // Import into empty destination space (archive contains no key material).
    let dst = dst_backend.provision_space("main").unwrap();
    let mut iter = exported.into_iter().map(Ok);
    dst.admin.import(&mut iter).unwrap();

    // Without memory.keys placed beside memory.sqlite3, memory reads fail with KeysMissing.
    assert_eq!(
        dst.memory
            .get(&mem_id, AsOf::at(t0), ReadFlags::at(t0), &reader)
            .unwrap_err(),
        StoreError::KeysMissing
    );

    // Place memory.keys beside the imported database, triggering FTS rebuild and unlocking plaintext.
    std::fs::copy(
        src_backend.space_dir("main").join("store/memory.keys"),
        dst_backend.space_dir("main").join("store/memory.keys"),
    )
    .unwrap();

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

    // Data files are gone; moved.json stays.
    let space_dir = backend.space_dir("main");
    assert!(!space_dir.join("store/store.sqlite3").exists());
    assert!(!space_dir.join("store/memory.sqlite3").exists());
    assert!(!space_dir.join("store/memory.keys").exists());
    assert!(space_dir.join("moved.json").is_file());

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

    // Simulate a crash after step 1 (completed: false with data still on disk) in another space.
    let partial = backend.open_space("beta").unwrap();
    let mut bdoc = samples::document("notes/doc-b", &["space"], "beta body", "tr-b");
    bdoc.space = "beta".into();
    bdoc.envelope.space = "beta".into();
    partial.documents.put_document(bdoc, Expect::Any).unwrap();
    let beta_dir = backend.space_dir("beta");
    let mark = RetiredMark {
        move_id: "mv-partial".into(),
        target_backend: "pg-beta".into(),
        retired_at: "2026-11-29T13:05:00.000Z".into(),
        completed: false,
    };
    // Retire records its decision in `store.sqlite3` first, then `moved.json`.
    drop(partial);
    rusqlite::Connection::open(beta_dir.join("store/store.sqlite3"))
        .unwrap()
        .execute(
            "INSERT INTO meta (key, value) VALUES ('move_retired', ?1)",
            [serde_json::to_string(&mark).unwrap()],
        )
        .unwrap();
    std::fs::write(
        beta_dir.join("moved.json"),
        serde_json::to_string_pretty(&mark).unwrap(),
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
    let final_mark: RetiredMark =
        serde_json::from_str(&std::fs::read_to_string(beta_dir.join("moved.json")).unwrap())
            .unwrap();
    assert!(final_mark.completed);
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

/// #3701: embedded schema v3 stages unresolved PostgreSQL `Wrapped` descriptors and AD v2 mirrors
/// (`recordMirror` + per-version `versionMirror`), re-emits them verbatim on export, carries them
/// through D214 `MemoryStore::backup`, and deletes them atomically on `forget`.
#[test]
fn unresolved_pg_wrapped_records_and_ad_v2_mirrors_round_trip_backup_and_erase() {
    use std::collections::HashMap;
    use umbel_store::archive::{ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
    use umbel_store::memory::{Invalidate, InvalidationReason};
    use umbel_store::{MemoryStore, StoreAdmin};

    let src_dir = tempdir().unwrap();
    let src_backend = EmbeddedBackend::new(src_dir.path(), opts());
    let src = src_backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space", "principal:human:ada"]).unwrap();
    let t0 = samples::MEMORY_AT;

    // 1. Native AD v1 record (kept as keyfile), 2. Multi-version record (converted to unresolved
    //    AD v2 + Wrapped epoch 1), 3. Single-version record (converted to unresolved AD v1 +
    //    Wrapped epoch 3).
    let e_native = samples::memory_entry(1, "human:ada", &["space"], "native", "native body");
    let e_v2 = samples::memory_entry(2, "human:ada", &["space"], "pg-v2", "pg v2 body");
    let e_v1_wrap = samples::memory_entry(3, "human:ada", &["space"], "pg-v1", "pg v1 body");
    let id_native = e_native.id.clone();
    let id_v2 = e_v2.id.clone();
    let id_v1_wrap = e_v1_wrap.id.clone();

    src.memory
        .write(samples::memory_batch(t0, vec![e_native, e_v2, e_v1_wrap]))
        .unwrap();
    src.memory
        .invalidate(
            Invalidate {
                id: id_v2.clone(),
                by: "human:ada".into(),
                at: t0 + 10,
                valid_until: t0 + 5,
                reason: InvalidationReason::Outdated,
                note: Some("v2 note".into()),
                trace_id: Some("tr-inv".into()),
                expect_version: None,
            },
            &reader,
        )
        .unwrap();

    let mut items = Vec::new();
    src.admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();

    let mut ep1_bytes = [0x11_u8; 73];
    ep1_bytes[0] = 0x01;
    let mut ep3_bytes = [0x33_u8; 73];
    ep3_bytes[0] = 0x01;
    let wrapped_ep1 = base64url_encode(&ep1_bytes);
    let wrapped_ep3 = base64url_encode(&ep3_bytes);
    let record_mirror_b64 = base64url_encode(b"encrypted-record-mirror-v2");
    let ver1_mirror_b64 = base64url_encode(b"encrypted-version-mirror-1");
    let ver2_mirror_b64 = base64url_encode(b"encrypted-version-mirror-2");

    for item in &mut items {
        match item {
            ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                sealed,
                aad,
                ..
            } if id == &id_v2 => {
                *aad = 2;
                sealed.insert("recordMirror".to_owned(), record_mirror_b64.clone());
                let vm = if *version == 1 {
                    ver1_mirror_b64.clone()
                } else {
                    ver2_mirror_b64.clone()
                };
                sealed.insert("versionMirror".to_owned(), vm);
            }
            ArchiveItem::MemoryKey { id, key } if id == &id_v2 => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: wrapped_ep1.clone(),
                };
            }
            ArchiveItem::MemoryKey { id, key } if id == &id_v1_wrap => {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 3,
                    wrapped: wrapped_ep3.clone(),
                };
            }
            _ => {}
        }
    }

    // Export only the native record's key into the target keyfile (simulating PG -> Embedded where
    // epoch 2 was re-sealed to keyfile and epochs 1 & 3 were missing).
    let src_keys_path = src_dir.path().join("main/store/memory.keys");
    let mut exported_keys = umbel_store_embedded::read_keyfile_entries(
        &src_keys_path,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    let mut partial_entries = HashMap::new();
    partial_entries.insert(
        id_native.clone(),
        exported_keys.entries.remove(&id_native).unwrap(),
    );
    let partial_bundle = umbel_store_embedded::KeyfileExport {
        store_id: exported_keys.store_id.clone(),
        entries: partial_entries,
    };

    let dst_dir = tempdir().unwrap();
    let dst_backend = EmbeddedBackend::new(dst_dir.path(), opts());
    let dst = dst_backend.open_space_concrete("main").unwrap();
    dst.admin
        .import_with_memory_keys(
            &mut items.clone().into_iter().map(Ok),
            Some(&partial_bundle),
        )
        .expect("import mixed keyfile + unresolved PG wrapped records");

    // Native record is readable; unresolved PG records remain unreadable in embedded memory.
    let native_got = dst
        .sqlite_memory
        .get(&id_native, AsOf::at(t0), ReadFlags::at(t0), &reader)
        .expect("native read")
        .expect("native present");
    assert_eq!(native_got.text, "native body");

    // Export from embedded must preserve Wrapped descriptors, aad=2, and mirrors verbatim.
    let snap = dst.admin.snapshot().unwrap();
    let first_digest = snap.archive_digest().unwrap();
    let mut reexported = Vec::new();
    snap.export(&mut |item| {
        reexported.push(item);
        Ok(())
    })
    .unwrap();
    drop(snap);

    assert!(reexported.iter().any(|i| matches!(
        i,
        ArchiveItem::Memory { id, version: 1, aad: 2, sealed, .. }
            if id == &id_v2
                && sealed.get("recordMirror") == Some(&record_mirror_b64)
                && sealed.get("versionMirror") == Some(&ver1_mirror_b64)
    )));
    assert!(reexported.iter().any(|i| matches!(
        i,
        ArchiveItem::Memory { id, version: 2, aad: 2, sealed, .. }
            if id == &id_v2
                && sealed.get("recordMirror") == Some(&record_mirror_b64)
                && sealed.get("versionMirror") == Some(&ver2_mirror_b64)
    )));
    assert!(reexported.iter().any(|i| matches!(
        i,
        ArchiveItem::Memory { id, version: 1, aad: 1, sealed, .. }
            if id == &id_v1_wrap
                && !sealed.contains_key("recordMirror")
                && !sealed.contains_key("versionMirror")
    )));
    assert!(reexported.iter().any(|i| matches!(
        i,
        ArchiveItem::MemoryKey { id, key: ArchiveMemoryKey::Wrapped { epoch: 1, wrapped } }
            if id == &id_v2 && wrapped == &wrapped_ep1
    )));
    assert!(reexported.iter().any(|i| matches!(
        i,
        ArchiveItem::MemoryKey { id, key: ArchiveMemoryKey::Wrapped { epoch: 3, wrapped } }
            if id == &id_v1_wrap && wrapped == &wrapped_ep3
    )));
    assert!(reexported.iter().any(|i| matches!(
        i,
        ArchiveItem::MemoryKey { id, key: ArchiveMemoryKey::Keyfile { store_id } }
            if id == &id_native && store_id == &exported_keys.store_id
    )));

    // Re-importing the re-exported archive into a third embedded space preserves the exact
    // `archive_digest` (even without `memory.keys`).
    let third_dir = tempdir().unwrap();
    let third_backend = EmbeddedBackend::new(third_dir.path(), opts());
    let third = third_backend.open_space("main").unwrap();
    third
        .admin
        .import(&mut reexported.into_iter().map(Ok))
        .expect("re-import without keyfile");
    let third_digest = third.admin.snapshot().unwrap().archive_digest().unwrap();
    assert_eq!(third_digest, first_digest);

    // D214 physical `MemoryStore::backup` copies `unresolved_pg_records` and
    // `unresolved_pg_versions` alongside `records` and `versions`.
    let phys_dir = tempdir().unwrap();
    let receipt = dst.sqlite_memory.backup(phys_dir.path()).expect("backup");
    let bconn = rusqlite::Connection::open(&receipt.file).expect("open backup");
    let b_ver: u32 = bconn
        .pragma_query_value(None, "user_version", |r| r.get(0))
        .unwrap();
    assert_eq!(b_ver, umbel_store_embedded::MEMORY_SCHEMA_VERSION);
    let b_rec_count: i64 = bconn
        .query_row("SELECT COUNT(*) FROM unresolved_pg_records", [], |r| {
            r.get(0)
        })
        .unwrap();
    let b_ver_count: i64 = bconn
        .query_row("SELECT COUNT(*) FROM unresolved_pg_versions", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(b_rec_count, 2);
    assert_eq!(b_ver_count, 2);
    drop(bconn);

    // Forgetting an unresolved PG record removes its staging rows atomically.
    let fg = dst
        .sqlite_memory
        .forget(Forget {
            owner: "human:ada".into(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![id_v2.clone()]),
            at: t0 + 20,
            trace_id: Some("tr-fg-unresolved".into()),
        })
        .expect("forget unresolved PG record");
    assert_eq!(fg.erased, 1);

    let mem_conn = rusqlite::Connection::open(dst_dir.path().join("main/store/memory.sqlite3"))
        .expect("open live memory.sqlite3");
    let rem_rec: i64 = mem_conn
        .query_row(
            "SELECT COUNT(*) FROM unresolved_pg_records WHERE id = ?1",
            [&id_v2],
            |r| r.get(0),
        )
        .unwrap();
    let rem_ver: i64 = mem_conn
        .query_row(
            "SELECT COUNT(*) FROM unresolved_pg_versions WHERE id = ?1",
            [&id_v2],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(rem_rec, 0, "forget must remove unresolved_pg_records row");
    assert_eq!(rem_ver, 0, "forget must remove unresolved_pg_versions rows");
    let kept_rec: i64 = mem_conn
        .query_row(
            "SELECT COUNT(*) FROM unresolved_pg_records WHERE id = ?1",
            [&id_v1_wrap],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(kept_rec, 1, "unrelated unresolved PG record must remain");
}

/// #3701: embedded archive import rejects malformed `aad`, missing/unexpected mirrors, cross-version
/// mirror mismatches, `aad=2` paired with `Keyfile`, and orphan `Wrapped` keys, rolling back cleanly.
#[test]
fn unresolved_pg_import_rejects_tampered_aad_mirrors_and_orphan_wrapped_keys() {
    use umbel_store::archive::{ArchiveMemoryKey, MemoryArchiveState, base64url_encode};
    use umbel_store::memory::{Invalidate, InvalidationReason};

    let src_dir = tempdir().unwrap();
    let src_backend = EmbeddedBackend::new(src_dir.path(), opts());
    let src = src_backend.open_space("main").unwrap();
    let reader = ReaderFilter::tokens(["space", "principal:human:ada"]).unwrap();
    let t0 = samples::MEMORY_AT;

    let entry = samples::memory_entry(1, "human:ada", &["space"], "check", "body");
    let id = entry.id.clone();
    src.memory
        .write(samples::memory_batch(t0, vec![entry]))
        .unwrap();
    src.memory
        .invalidate(
            Invalidate {
                id: id.clone(),
                by: "human:ada".into(),
                at: t0 + 10,
                valid_until: t0 + 5,
                reason: InvalidationReason::Outdated,
                note: Some("note".into()),
                trace_id: Some("tr-inv".into()),
                expect_version: None,
            },
            &reader,
        )
        .unwrap();
    let mut base_items = Vec::new();
    src.admin
        .export(&mut |item| {
            base_items.push(item);
            Ok(())
        })
        .unwrap();

    let mut wrapped_bytes = [0x55_u8; 73];
    wrapped_bytes[0] = 0x01;
    let wrapped = base64url_encode(&wrapped_bytes);
    let rm = base64url_encode(b"record-mirror");
    let vm = base64url_encode(b"version-mirror");

    let assert_rejected = |label: &str, mutated: Vec<ArchiveItem>| {
        let dir = tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let space = backend.open_space("main").unwrap();
        let err = space
            .admin
            .import(&mut mutated.into_iter().map(Ok))
            .expect_err(label);
        assert!(
            matches!(err, StoreError::Invalid(_)),
            "{label}: expected StoreError::Invalid, got {err:?}"
        );
        assert!(
            umbel_store_embedded::is_space_empty_readonly(&dir.path().join("main"), opts())
                .unwrap(),
            "{label}: rejected import must leave target space empty"
        );
    };

    // 1. aad=2 missing recordMirror
    {
        let mut items = base_items.clone();
        for item in &mut items {
            match item {
                ArchiveItem::Memory { sealed, aad, .. } => {
                    *aad = 2;
                    sealed.insert("versionMirror".to_owned(), vm.clone());
                }
                ArchiveItem::MemoryKey { key, .. } => {
                    *key = ArchiveMemoryKey::Wrapped {
                        epoch: 1,
                        wrapped: wrapped.clone(),
                    };
                }
                _ => {}
            }
        }
        assert_rejected("aad=2 missing recordMirror", items);
    }

    // 2. aad=2 missing versionMirror on v2
    {
        let mut items = base_items.clone();
        for item in &mut items {
            match item {
                ArchiveItem::Memory {
                    version,
                    sealed,
                    aad,
                    ..
                } => {
                    *aad = 2;
                    sealed.insert("recordMirror".to_owned(), rm.clone());
                    if *version == 1 {
                        sealed.insert("versionMirror".to_owned(), vm.clone());
                    }
                }
                ArchiveItem::MemoryKey { key, .. } => {
                    *key = ArchiveMemoryKey::Wrapped {
                        epoch: 1,
                        wrapped: wrapped.clone(),
                    };
                }
                _ => {}
            }
        }
        assert_rejected("aad=2 missing versionMirror", items);
    }

    // 3. aad=1 carrying recordMirror
    {
        let mut items = base_items.clone();
        for item in &mut items {
            if let ArchiveItem::Memory { sealed, .. } = item {
                sealed.insert("recordMirror".to_owned(), rm.clone());
            }
        }
        assert_rejected("aad=1 carrying recordMirror", items);
    }

    // 4. Multi-version aad=2 disagreeing on recordMirror
    {
        let mut items = base_items.clone();
        for item in &mut items {
            match item {
                ArchiveItem::Memory {
                    version,
                    sealed,
                    aad,
                    ..
                } => {
                    *aad = 2;
                    sealed.insert(
                        "recordMirror".to_owned(),
                        if *version == 1 {
                            rm.clone()
                        } else {
                            base64url_encode(b"different-record-mirror")
                        },
                    );
                    sealed.insert("versionMirror".to_owned(), vm.clone());
                }
                ArchiveItem::MemoryKey { key, .. } => {
                    *key = ArchiveMemoryKey::Wrapped {
                        epoch: 1,
                        wrapped: wrapped.clone(),
                    };
                }
                _ => {}
            }
        }
        assert_rejected("disagreeing recordMirror across versions", items);
    }

    // 5. aad=2 paired with Keyfile instead of Wrapped
    {
        let mut items = base_items.clone();
        for item in &mut items {
            if let ArchiveItem::Memory { sealed, aad, .. } = item {
                *aad = 2;
                sealed.insert("recordMirror".to_owned(), rm.clone());
                sealed.insert("versionMirror".to_owned(), vm.clone());
            }
        }
        assert_rejected("aad=2 with Keyfile descriptor", items);
    }

    // 6. Orphan Wrapped key with other memory items present
    {
        let mut items = base_items.clone();
        items.push(ArchiveItem::MemoryKey {
            id: "mem_orphan_wrapped".to_owned(),
            key: ArchiveMemoryKey::Wrapped {
                epoch: 1,
                wrapped: wrapped.clone(),
            },
        });
        assert_rejected("orphan Wrapped key with memory", items);
    }

    // 7. Orphan Wrapped key with ZERO memory items (no pending_mem opened)
    {
        assert_rejected(
            "orphan Wrapped key alone",
            vec![ArchiveItem::MemoryKey {
                id: "mem_orphan_only".to_owned(),
                key: ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: wrapped.clone(),
                },
            }],
        );
    }

    // 8. Unsupported aad=3
    {
        let mut items = base_items.clone();
        for item in &mut items {
            if let ArchiveItem::Memory {
                state: MemoryArchiveState::Live,
                aad,
                ..
            } = item
            {
                *aad = 3;
            }
        }
        assert_rejected("unsupported aad=3", items);
    }

    // 9. Bad wrapped key length (48 bytes instead of 73) and bad version byte (0x02).
    for (label, bad_bytes) in [
        ("short wrapped key", vec![0x01_u8; 48]),
        ("wrong wrapped version byte", vec![0x02_u8; 73]),
    ] {
        let mut items = base_items.clone();
        for item in &mut items {
            if let ArchiveItem::MemoryKey { key, .. } = item {
                *key = ArchiveMemoryKey::Wrapped {
                    epoch: 1,
                    wrapped: base64url_encode(&bad_bytes),
                };
            }
        }
        assert_rejected(label, items);
    }

    // 10. Provided `memory.keys` carrying a `Live` entry colliding with a staged `Wrapped` record.
    {
        let mut items = base_items.clone();
        for item in &mut items {
            match item {
                ArchiveItem::Memory { sealed, aad, .. } => {
                    *aad = 2;
                    sealed.insert("recordMirror".to_owned(), rm.clone());
                    sealed.insert("versionMirror".to_owned(), vm.clone());
                }
                ArchiveItem::MemoryKey { key, .. } => {
                    *key = ArchiveMemoryKey::Wrapped {
                        epoch: 1,
                        wrapped: wrapped.clone(),
                    };
                }
                _ => {}
            }
        }
        let exported = umbel_store_embedded::read_keyfile_entries(
            &src_dir.path().join("main/store/memory.keys"),
            None,
            std::time::Duration::from_secs(2),
        )
        .unwrap();
        let dir = tempdir().unwrap();
        let backend = EmbeddedBackend::new(dir.path(), opts());
        let concrete = backend.open_space_concrete("main").unwrap();
        let err = concrete
            .admin
            .import_with_memory_keys(&mut items.into_iter().map(Ok), Some(&exported))
            .expect_err("live keyfile collision with wrapped descriptor must fail");
        assert!(matches!(err, StoreError::Invalid(_)), "got {err:?}");
        assert!(
            umbel_store_embedded::is_space_empty_readonly(&dir.path().join("main"), opts())
                .unwrap(),
            "rejected collision import must leave target space empty"
        );
    }
}
