//! A PostgreSQL import fails closed on memory keys (#4539 review row 26, D251): a live memory
//! record with no key descriptor (case a), and one whose key material is neither supplied nor
//! destroyed (case b: its epoch missing from the target's keyring, or a `Keyfile` descriptor with
//! no provided key), refuse the whole archive and write nothing, documents included.

use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{ArchiveItem, ArchiveMemoryKey};
use umbel_store::conformance::{SPACE, samples};
use umbel_store::memory::MemoryStore;
use umbel_store::{DocumentStore, Expect, StoreError};
use umbel_store_postgres::{
    PgDocumentStore, PgMemoryStore, PgSpaceAdmin, PgSpaceContext, carry_memory_keys_between_schemas,
};

use crate::pair::PgTestEnv;

/// A PostgreSQL space holding one document and two live memory records, its export, and the
/// records' ids in order.
struct Source {
    env: PgTestEnv,
    cache: tempfile::TempDir,
    ctx: PgSpaceContext,
    items: Vec<ArchiveItem>,
    ids: [String; 2],
}

fn source() -> Source {
    let env = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let ctx = env.provision_space(SPACE, cache.path());
    PgDocumentStore::new(ctx.clone())
        .put_document(
            samples::document("notes/doc-1", &["space"], "kept or not at all", "tr-1"),
            Expect::Any,
        )
        .expect("put document");
    let entries = vec![
        samples::memory_entry(1, "human:ada", &["space"], "one", "The first record."),
        samples::memory_entry(2, "human:ada", &["space"], "two", "The second record."),
    ];
    let mut ids = [entries[0].id.clone(), entries[1].id.clone()];
    ids.sort();
    PgMemoryStore::new(ctx.clone())
        .write(samples::memory_batch(samples::MEMORY_AT, entries))
        .expect("write memory");
    let mut items = Vec::new();
    PgSpaceAdmin::new(ctx.clone())
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");
    Source {
        env,
        cache,
        ctx,
        items,
        ids,
    }
}

impl Source {
    /// A fresh schema of the same space; with `carry`, the source's epochs carried into it first,
    /// as a restore into the same keyring has them.
    fn target(&self, tag: &str, carry: bool) -> PgSpaceAdmin {
        let target = self
            .env
            .provision_space_as(SPACE, &format!("st-{tag}"), self.cache.path());
        if carry {
            carry_memory_keys_between_schemas(&self.ctx, &target).expect("carry memory keys");
        }
        PgSpaceAdmin::new(target)
    }
}

fn import(admin: &PgSpaceAdmin, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
    admin.import(&mut items.into_iter().map(Ok))
}

/// Nothing was written: no document and no memory revision.
fn assert_empty(admin: &PgSpaceAdmin) {
    let snap = admin.snapshot().expect("snapshot after refusal");
    assert_eq!(
        snap.heads().documents,
        0,
        "a refused import wrote documents"
    );
    assert_eq!(snap.heads().memory, 0, "a refused import wrote memory");
}

#[test]
fn a_live_memory_record_without_a_key_descriptor_is_refused() {
    let src = source();
    let target = src.target("no-descriptor", true);
    let items: Vec<ArchiveItem> = src
        .items
        .iter()
        .filter(|item| !matches!(item, ArchiveItem::MemoryKey { id, .. } if *id == src.ids[0]))
        .cloned()
        .collect();
    let err = import(&target, items).expect_err("a live record without a descriptor");
    assert_eq!(
        err.to_string(),
        StoreError::invalid(format!(
            "live memory record `{}` has no descriptor in memory-keys.jsonl",
            src.ids[0]
        ))
        .to_string(),
        "{err:?}"
    );
    assert!(matches!(err, StoreError::Invalid(_)), "{err:?}");
    assert_empty(&target);
}

#[test]
fn a_wrapped_descriptor_whose_epoch_is_not_in_the_keyring_is_refused() {
    let src = source();
    // A fresh schema holds only its own epoch 1, which does not unwrap the source's keys.
    let target = src.target("no-epoch", false);
    let err = import(&target, src.items.clone()).expect_err("an epoch the keyring lacks");
    assert!(
        matches!(err, StoreError::EpochMissing { epoch: 1 }),
        "{err:?}"
    );
    assert_empty(&target);
}

#[test]
fn a_keyfile_descriptor_without_a_provided_key_is_refused() {
    let src = source();
    let target = src.target("no-keyfile-key", true);
    let items: Vec<ArchiveItem> = src
        .items
        .iter()
        .cloned()
        .map(|item| match item {
            ArchiveItem::MemoryKey { id, .. } => ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Keyfile {
                    store_id: "external-keyfile".to_owned(),
                },
            },
            other => other,
        })
        .collect();
    let err = import(&target, items).expect_err("a keyfile descriptor with no key");
    assert!(
        matches!(&err, StoreError::KeyAbsent { id } if *id == src.ids[0]),
        "{err:?}"
    );
    assert_empty(&target);
}

#[test]
fn a_keyed_import_still_restores_everything() {
    let src = source();
    let target = src.target("keyed", true);
    import(&target, src.items.clone()).expect("the keys are in the target's keyring");
    let restored = target.snapshot().expect("snapshot");
    let original = PgSpaceAdmin::new(src.ctx.clone())
        .snapshot()
        .expect("source snapshot");
    assert_eq!(restored.heads(), original.heads());
    assert!(restored.heads().memory > 0 && restored.heads().documents > 0);
    assert_eq!(
        restored.content_digest().expect("restored digest"),
        original.content_digest().expect("source digest")
    );
}
