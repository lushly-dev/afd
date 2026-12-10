//! An import restores a memory version's `declared` confirmation carrying its evidence, and
//! refuses one without it, writing nothing (#3855; the auth profiles specification, 6.3; D237).
//! Nothing writes such a confirmation before step U3, so the archive's version 5 envelope (D259)
//! is edited; the embedded store keeps the archive's envelope as it is.

use serde_json::{Value, json};
use tempfile::tempdir;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState};
use umbel_store::conformance::samples;
use umbel_store::{Assurance, Backend, Evidence, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};

fn opts() -> StoreOptions {
    StoreOptions {
        lock_timeout_ms: 5_000,
    }
}

fn export(backend: &EmbeddedBackend) -> Vec<ArchiveItem> {
    let space = backend.open_space("main").unwrap();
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

/// The live memory version's envelope in `items`.
fn envelope(items: &mut [ArchiveItem]) -> &mut Value {
    items
        .iter_mut()
        .find_map(|item| match item {
            ArchiveItem::Memory {
                state: MemoryArchiveState::Live,
                metadata,
                ..
            } => metadata.get_mut("envelope"),
            _ => None,
        })
        .expect("the export holds a live memory version")
}

/// A source export whose memory version is confirmed by a `declared` login at version 5, and the
/// source's key file bytes, which an import of its live memory needs (D251).
fn confirmed_export(evidence: bool) -> (Vec<ArchiveItem>, Vec<u8>) {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    backend
        .open_space("main")
        .unwrap()
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "Fact",
                "a memory",
            )],
        ))
        .unwrap();
    let mut items = export(&backend);
    let mut assurance = serde_json::to_value(Assurance::declared(
        "work",
        "2026-12-02T08:00:00Z",
        "c1",
        Evidence {
            rule: "entra-passkey".to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned()],
        },
    ))
    .unwrap();
    if !evidence {
        assurance.as_object_mut().unwrap().remove("evidence");
    }
    let envelope = envelope(&mut items);
    envelope["version"] = json!(umbel_store::ENVELOPE_VERSION);
    envelope["confirmation"] = json!({
        "by": "human:ada",
        "at": "2026-12-02T08:00:00Z",
        "priorAuthority": "agent",
        "assurance": assurance,
    });
    let keys = std::fs::read(backend.space_dir("main").join("store/memory.keys")).unwrap();
    (items, keys)
}

#[test]
fn an_import_keeps_a_declared_memory_confirmation_only_with_its_evidence() {
    let dir = tempdir().unwrap();
    let backend = EmbeddedBackend::new(dir.path(), opts());
    let space = backend.provision_space("main").unwrap();
    let err = space
        .admin
        .import(&mut confirmed_export(false).0.into_iter().map(Ok))
        .unwrap_err();
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    assert!(err.to_string().contains("archived memory"), "{err}");
    // A refused import leaves the memory store as a fresh one: never provisioned, or empty.
    assert!(
        matches!(space.memory.head(), Ok(0) | Err(StoreError::NotProvisioned)),
        "a refused import wrote memory"
    );

    let (items, keys) = confirmed_export(true);
    std::fs::write(backend.space_dir("main").join("store/memory.keys"), keys).unwrap();
    let wanted = envelope(&mut items.clone()).clone();
    space.admin.import(&mut items.into_iter().map(Ok)).unwrap();
    let mut restored = export(&backend);
    assert_eq!(*envelope(&mut restored), wanted);
}
