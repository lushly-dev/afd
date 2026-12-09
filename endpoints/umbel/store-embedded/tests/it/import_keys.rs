//! An embedded import fails closed on memory keys (#4539 review row 26, D251): a live memory
//! record with no key descriptor (case a), and one whose key material is neither supplied nor
//! destroyed (case b), refuse the whole archive and write nothing, documents included.

use std::path::{Path, PathBuf};

use tempfile::{TempDir, tempdir};
use umbel_store::StoreError;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey};
use umbel_store::conformance::samples;
use umbel_store::{Backend, Expect, SpaceHandle};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 2_000,
    }
}

/// An export of one document and two live memory records, the source's key file, and the
/// records' ids in order.
struct Source {
    _dir: TempDir,
    items: Vec<ArchiveItem>,
    keys: PathBuf,
    ids: [String; 2],
}

fn source() -> Source {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space("main").unwrap();
    space
        .documents
        .put_document(
            samples::document("notes/doc-1", &["space"], "kept or not at all", "tr-1"),
            Expect::Any,
        )
        .unwrap();
    let entries = vec![
        samples::memory_entry(1, "human:ada", &["space"], "one", "The first record."),
        samples::memory_entry(2, "human:ada", &["space"], "two", "The second record."),
    ];
    let mut ids = [entries[0].id.clone(), entries[1].id.clone()];
    ids.sort();
    space
        .memory
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .unwrap();
    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
    drop(space);
    let keys = backend.space_dir("main").join("store/memory.keys");
    Source {
        _dir: dir,
        items,
        keys,
        ids,
    }
}

/// A fresh target space, with the source's key file copied beside it when `keys` is given.
fn target(dir: &Path, keys: Option<&Path>) -> (EmbeddedBackend, SpaceHandle) {
    let backend = EmbeddedBackend::new(dir, opts());
    let space = backend.provision_space("main").unwrap();
    if let Some(from) = keys {
        std::fs::copy(from, backend.space_dir("main").join("store/memory.keys")).unwrap();
    }
    (backend, space)
}

fn refused(backend: &EmbeddedBackend, space: &SpaceHandle, items: Vec<ArchiveItem>) -> StoreError {
    let mut stream = items.into_iter().map(Ok);
    let err = space.admin.import(&mut stream).unwrap_err();
    assert!(
        umbel_store_embedded::is_space_empty_readonly(&backend.space_dir("main"), opts()).unwrap(),
        "a refused import writes nothing, documents included"
    );
    assert!(
        !backend
            .space_dir("main")
            .join("store/memory.sqlite3")
            .exists(),
        "a refused import leaves no memory database"
    );
    err
}

#[test]
fn a_live_memory_record_without_a_key_descriptor_is_refused() {
    let src = source();
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), Some(&src.keys));
    let first = src.ids[0].clone();
    let items: Vec<ArchiveItem> = src
        .items
        .into_iter()
        .filter(|item| !matches!(item, ArchiveItem::MemoryKey { id, .. } if *id == first))
        .collect();
    assert_eq!(
        refused(&backend, &space, items),
        StoreError::Invalid(format!(
            "live memory record `{first}` has no descriptor in memory-keys.jsonl"
        ))
    );
}

#[test]
fn live_memory_without_a_key_file_or_bundle_is_refused() {
    let src = source();
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), None);
    assert_eq!(
        refused(&backend, &space, src.items),
        StoreError::KeysMissing
    );
}

#[test]
fn a_key_file_or_bundle_without_the_records_entry_is_refused() {
    let src = source();
    let second = src.ids[1].clone();

    // The key file beside the target lacks the second record's entry.
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), Some(&src.keys));
    let conn =
        rusqlite::Connection::open(backend.space_dir("main").join("store/memory.keys")).unwrap();
    conn.execute("DELETE FROM record_keys WHERE id = ?1", [&second])
        .unwrap();
    drop(conn);
    assert_eq!(
        refused(&backend, &space, src.items.clone()),
        StoreError::KeyAbsent { id: second.clone() }
    );

    // So does a supplied bundle.
    let mut bundle = umbel_store_embedded::read_keyfile_entries(
        &src.keys,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    bundle.entries.remove(&second);
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space_concrete("main").unwrap();
    let mut stream = src.items.into_iter().map(Ok);
    assert_eq!(
        space
            .admin
            .import_with_memory_keys(&mut stream, Some(&bundle))
            .unwrap_err(),
        StoreError::KeyAbsent { id: second }
    );
    assert!(
        umbel_store_embedded::is_space_empty_readonly(&backend.space_dir("main"), opts()).unwrap()
    );
    assert!(!backend.space_dir("main").join("store/memory.keys").exists());
}

#[test]
fn an_unresolved_wrapped_descriptor_is_refused_even_beside_a_live_key() {
    let src = source();
    let dir = tempdir().unwrap();
    // The key file holds a live key for the record; its descriptor still names an epoch this
    // store cannot unwrap, so the record would be written under the wrong descriptor.
    let (backend, space) = target(dir.path(), Some(&src.keys));
    let first = src.ids[0].clone();
    let items: Vec<ArchiveItem> = src
        .items
        .into_iter()
        .map(|item| match item {
            ArchiveItem::MemoryKey { id, .. } if id == first => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Wrapped {
                    epoch: 5,
                    wrapped: umbel_store::base64url_encode(&[0x01; 73]),
                },
            },
            other => other,
        })
        .collect();
    assert_eq!(
        refused(&backend, &space, items),
        StoreError::EpochMissing { epoch: 5 }
    );
}

#[test]
fn wrapped_descriptors_without_any_key_file_name_their_epoch() {
    let src = source();
    let dir = tempdir().unwrap();
    // No key file and no bundle: a wrapped-only archive still answers with its epoch, since a
    // key file could never have opened it.
    let (backend, space) = target(dir.path(), None);
    let items: Vec<ArchiveItem> = src
        .items
        .into_iter()
        .map(|item| match item {
            ArchiveItem::MemoryKey { id, .. } => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Wrapped {
                    epoch: 7,
                    wrapped: umbel_store::base64url_encode(&[0x01; 73]),
                },
            },
            other => other,
        })
        .collect();
    assert_eq!(
        refused(&backend, &space, items),
        StoreError::EpochMissing { epoch: 7 }
    );
}

#[test]
fn a_bundle_from_another_store_is_refused() {
    let src = source();
    let mut bundle = umbel_store_embedded::read_keyfile_entries(
        &src.keys,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    bundle.store_id = "another-store".to_owned();
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space_concrete("main").unwrap();
    let mut stream = src.items.into_iter().map(Ok);
    assert_eq!(
        space
            .admin
            .import_with_memory_keys(&mut stream, Some(&bundle))
            .unwrap_err(),
        StoreError::KeysMismatch
    );
    assert!(
        umbel_store_embedded::is_space_empty_readonly(&backend.space_dir("main"), opts()).unwrap()
    );
}

#[test]
fn a_keyed_import_still_restores_everything() {
    let src = source();
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), Some(&src.keys));
    let mut stream = src.items.into_iter().map(Ok);
    space.admin.import(&mut stream).unwrap();
    assert!(
        !umbel_store_embedded::is_space_empty_readonly(&backend.space_dir("main"), opts()).unwrap()
    );
}
