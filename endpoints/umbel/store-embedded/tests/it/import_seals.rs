//! An embedded import opens every live memory record's stored sealed parts before it commits
//! (#4735), as PostgreSQL's importer does: a damaged body or version refuses the whole archive with
//! `SealInvalid` and writes nothing, whichever key source the import uses, even when the damage
//! is in the archive's last record. A record whose key is a destroyed marker is erased and is not
//! opened.

use std::path::{Path, PathBuf};

use tempfile::{TempDir, tempdir};
use umbel_store::archive::{ArchiveItem, MemoryArchiveState, base64url_decode, base64url_encode};
use umbel_store::conformance::samples;
use umbel_store::memory::{Invalidate, InvalidationReason};
use umbel_store::{Backend, Expect, ReaderFilter, SpaceHandle, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 2_000,
    }
}

/// An export of a document, a plugin record and three live memory records, the last invalidated
/// with a note so its second version carries a sealed part, and the source's key file.
struct Source {
    _dir: TempDir,
    items: Vec<ArchiveItem>,
    keys: PathBuf,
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
    space
        .documents
        .put_record(
            "notes",
            "note",
            "n1",
            serde_json::json!({ "text": "kept or not at all" }),
            samples::envelope(&["space"], "tr-2", "2026-11-02T10:00:00.000Z"),
            Expect::Absent,
        )
        .unwrap();
    let mut last = String::new();
    for n in 1..=3 {
        let text = format!("Record {n} of the archive.");
        let entry = samples::memory_entry(n, "human:ada", &["space"], &format!("r{n}"), &text);
        last.clone_from(&entry.id);
        space
            .memory
            .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
            .unwrap();
    }
    space
        .memory
        .invalidate(
            Invalidate {
                id: last,
                at: samples::MEMORY_AT + 500,
                valid_until: samples::MEMORY_AT + 500,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Outdated,
                note: Some("moved to Lisbon".to_owned()),
                expect_version: None,
                trace_id: Some("tr-invalidate".to_owned()),
            },
            &ReaderFilter::tokens(["space", "principal:human:ada"]).unwrap(),
        )
        .unwrap();
    let items = export(&space);
    drop(space);
    let keys = backend.space_dir("main").join("store/memory.keys");
    Source {
        _dir: dir,
        items,
        keys,
    }
}

fn export(space: &SpaceHandle) -> Vec<ArchiveItem> {
    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .unwrap();
    items
}

/// How much of a record's sealed `part` to damage.
#[derive(Clone, Copy)]
enum Copies {
    /// Only the archive's last live item carrying it: for a version's own part.
    Last,
    /// Every live item of that item's record carrying it: for the record's body, which each of
    /// its versions repeats and the importer stores once.
    All,
}

/// `items` with a bit flipped in the middle of `part`'s sealed blob, inside its ciphertext so the
/// authentication tag is what fails, in the archive's last live memory item that carries it (and,
/// for [`Copies::All`], in each of its record's live items), and the record's id.
fn damaged(items: &[ArchiveItem], part: &str, copies: Copies) -> (Vec<ArchiveItem>, String) {
    let mut items = items.to_vec();
    let carries = |i: &ArchiveItem| {
        matches!(i, ArchiveItem::Memory { state: MemoryArchiveState::Live, sealed, .. }
            if sealed.contains_key(part))
    };
    let at = items
        .iter()
        .rposition(carries)
        .unwrap_or_else(|| panic!("no live memory item carries sealed.{part}"));
    let ArchiveItem::Memory { id: target, .. } = &items[at] else {
        unreachable!()
    };
    let target = target.clone();
    for (k, item) in items.iter_mut().enumerate() {
        if !(k == at || matches!(copies, Copies::All) && carries(item)) {
            continue;
        }
        let ArchiveItem::Memory { id, sealed, .. } = item else {
            continue;
        };
        if *id != target {
            continue;
        }
        let value = sealed.get_mut(part).unwrap();
        *value = flipped(value);
    }
    (items, target)
}

/// `blob` (unpadded base64url) with one bit flipped past its format byte and nonce.
fn flipped(blob: &str) -> String {
    let mut bytes = base64url_decode(blob).unwrap();
    let mid = bytes.len() / 2;
    assert!(mid > 25, "the flipped byte is in the ciphertext");
    bytes[mid] ^= 0x01;
    base64url_encode(&bytes)
}

/// Mark record `id`'s key destroyed in the key file at `keys`, as a forget after the export
/// would.
fn destroy_key(keys: &Path, id: &str) {
    let conn = rusqlite::Connection::open(keys).unwrap();
    conn.execute(
        "UPDATE record_keys SET key = NULL, destroyed_at = ?1, kind = 'forget', settled = 1
         WHERE id = ?2",
        rusqlite::params![samples::MEMORY_AT + 1_000, id],
    )
    .unwrap();
}

/// Whether the target's export holds record `id` and none of it live: it came back erased.
fn assert_erased(space: &SpaceHandle, id: &str) {
    let items = export(space);
    let of = |live: bool| {
        items.iter().any(|i| {
            matches!(i, ArchiveItem::Memory { id: got, state, .. }
                if got == id && (*state == MemoryArchiveState::Live) == live)
        })
    };
    assert!(!of(true), "the record is not live");
    assert!(of(false), "the record is kept erased");
}

/// A fresh target space with the source's key file copied beside it.
fn target(dir: &Path, keys: &Path) -> (EmbeddedBackend, SpaceHandle) {
    let backend = EmbeddedBackend::new(dir, opts());
    let space = backend.provision_space("main").unwrap();
    std::fs::copy(keys, backend.space_dir("main").join("store/memory.keys")).unwrap();
    (backend, space)
}

fn import(space: &SpaceHandle, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
    space.admin.import(&mut items.into_iter().map(Ok))
}

fn assert_untouched(backend: &EmbeddedBackend, keys_before: Option<&[u8]>) {
    let dir = backend.space_dir("main");
    assert!(
        umbel_store_embedded::is_space_empty_readonly(&dir, opts()).unwrap(),
        "a refused import writes nothing, documents and records included"
    );
    assert!(
        !dir.join("store/memory.sqlite3").exists(),
        "a refused import leaves no memory database"
    );
    let keys = dir.join("store/memory.keys");
    match keys_before {
        Some(bytes) => assert_eq!(
            std::fs::read(&keys).unwrap(),
            bytes,
            "the target's key file is unchanged"
        ),
        None => assert!(!keys.exists(), "a refused import creates no key file"),
    }
}

#[test]
fn a_damaged_body_late_in_the_archive_refuses_it_and_the_target_takes_the_intact_archive() {
    let src = source();
    let (items, id) = damaged(&src.items, "body", Copies::All);
    assert!(
        matches!(items.last(), Some(i) if !matches!(i, ArchiveItem::Document { .. })),
        "documents and records come before the damaged record"
    );
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), &src.keys);
    let keys_before = std::fs::read(backend.space_dir("main").join("store/memory.keys")).unwrap();
    assert_eq!(import(&space, items), Err(StoreError::SealInvalid { id }));
    assert_untouched(&backend, Some(&keys_before));

    // Nothing was kept, so the same target takes the intact archive and gives it back whole.
    import(&space, src.items.clone()).unwrap();
    assert_eq!(export(&space), src.items);
}

#[test]
fn a_damaged_version_part_refuses_the_archive() {
    let src = source();
    let (items, id) = damaged(&src.items, "version", Copies::Last);
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), &src.keys);
    let keys_before = std::fs::read(backend.space_dir("main").join("store/memory.keys")).unwrap();
    assert_eq!(import(&space, items), Err(StoreError::SealInvalid { id }));
    assert_untouched(&backend, Some(&keys_before));
}

#[test]
fn a_supplied_key_bundle_refuses_a_damaged_body_and_creates_no_key_file() {
    let src = source();
    let bundle = umbel_store_embedded::read_keyfile_entries(
        &src.keys,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    let (items, id) = damaged(&src.items, "body", Copies::All);
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space_concrete("main").unwrap();
    let mut stream = items.into_iter().map(Ok);
    assert_eq!(
        space
            .admin
            .import_with_memory_keys(&mut stream, Some(&bundle))
            .unwrap_err(),
        StoreError::SealInvalid { id }
    );
    assert_untouched(&backend, None);

    let mut stream = src.items.clone().into_iter().map(Ok);
    space
        .admin
        .import_with_memory_keys(&mut stream, Some(&bundle))
        .unwrap();
    drop(space);
    assert_eq!(export(&backend.open_space("main").unwrap()), src.items);
}

#[test]
fn a_record_whose_key_is_destroyed_is_not_opened() {
    let src = source();
    let (items, id) = damaged(&src.items, "body", Copies::All);
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), &src.keys);
    // The key file is newer than the archive: the record was forgotten after it was taken.
    destroy_key(&backend.space_dir("main").join("store/memory.keys"), &id);
    import(&space, items).unwrap();
    assert_erased(&space, &id);
}

#[test]
fn a_destroyed_records_differing_later_body_copy_still_restores_it_erased() {
    // Each importer stores a record's body from its first version only, and opens nothing of a
    // record whose key is destroyed, so a later copy that differs keeps no backup from restoring.
    let src = source();
    let (items, id) = damaged(&src.items, "body", Copies::Last);
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), &src.keys);
    destroy_key(&backend.space_dir("main").join("store/memory.keys"), &id);
    import(&space, items).unwrap();
    assert_erased(&space, &id);
}

#[test]
fn an_empty_version_part_is_no_sealed_part() {
    // PostgreSQL's importer reads an empty `sealed.version` as none; so does embedded's, rather
    // than storing an empty blob that does not open.
    let src = source();
    let mut items = src.items.clone();
    let item = items
        .iter_mut()
        .find(|i| {
            matches!(i, ArchiveItem::Memory { state: MemoryArchiveState::Live, sealed, .. }
                if !sealed.contains_key("version"))
        })
        .expect("a live item with no version part");
    let ArchiveItem::Memory { sealed, .. } = item else {
        unreachable!()
    };
    sealed.insert("version".to_owned(), String::new());
    let dir = tempdir().unwrap();
    let (_backend, space) = target(dir.path(), &src.keys);
    import(&space, items).unwrap();
}

#[test]
fn another_stores_key_file_is_refused_as_a_mismatch_not_opened() {
    let src = source();
    let other = source();
    let (items, _) = damaged(&src.items, "body", Copies::All);
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), &other.keys);
    let keys_before = std::fs::read(backend.space_dir("main").join("store/memory.keys")).unwrap();
    assert_eq!(import(&space, items), Err(StoreError::KeysMismatch));
    assert_untouched(&backend, Some(&keys_before));
}

#[test]
fn another_stores_key_bundle_is_refused_as_a_mismatch_not_opened() {
    let src = source();
    let other = source();
    let bundle = umbel_store_embedded::read_keyfile_entries(
        &other.keys,
        None,
        std::time::Duration::from_secs(2),
    )
    .unwrap();
    let (items, _) = damaged(&src.items, "body", Copies::All);
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.open_space_concrete("main").unwrap();
    let mut stream = items.into_iter().map(Ok);
    assert_eq!(
        space
            .admin
            .import_with_memory_keys(&mut stream, Some(&bundle))
            .unwrap_err(),
        StoreError::KeysMismatch
    );
    assert_untouched(&backend, None);
}

#[test]
fn a_damaged_record_with_no_descriptor_is_refused_by_coverage() {
    let src = source();
    let (mut items, id) = damaged(&src.items, "body", Copies::All);
    items.retain(|i| !matches!(i, ArchiveItem::MemoryKey { id: got, .. } if *got == id));
    let dir = tempdir().unwrap();
    let (backend, space) = target(dir.path(), &src.keys);
    let keys_before = std::fs::read(backend.space_dir("main").join("store/memory.keys")).unwrap();
    assert_eq!(
        import(&space, items),
        Err(StoreError::invalid(format!(
            "live memory record `{id}` has no descriptor in memory-keys.jsonl"
        )))
    );
    assert_untouched(&backend, Some(&keys_before));
}
