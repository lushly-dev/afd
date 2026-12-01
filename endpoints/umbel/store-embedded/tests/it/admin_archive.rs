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
