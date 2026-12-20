//! Every later copy of a live memory record's record-level sealed parts is authenticated on import
//! (#5424, applying #4735's decision). An archive repeats a record's `sealed.body`, and at AD v2
//! its `sealed.recordMirror`, on each of its versions. Both importers store the first version's
//! copy; a later one that does not open refuses the whole archive with `SealInvalid` and leaves
//! the target as it was. Differing bytes are no fault: the host's restores and moves reseal each
//! version on its own, so a copy resealed under a fresh nonce is accepted. A record whose key is
//! destroyed is erased and none of its copies is opened.
//!
//! PostgreSQL meets a copy in four ways, each a [`Source`] here: sealed at AD v1 or v2, and with
//! the record's key held while the archive streams or arriving after its records.

use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use umbel_store::StoreError;
use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{
    ArchiveItem, ArchiveMemoryKey, MemoryArchiveState, base64url_decode, base64url_encode,
};
use umbel_store_embedded::{
    DestroyedKeyKind, EmbeddedBackend, ExportedKeyEntry, KeyfileExport, StoreOptions,
    read_keyfile_entries,
};
use umbel_store_postgres::seal::{
    AAD_VERSION_V1, AAD_VERSION_V2, DataKey, LookupDomain, MemoryAad, MemorySealPart,
    derive_space_lookup_key, lookup_value, open_memory_part, open_mirror, seal_memory_part,
    seal_mirror, unwrap_data_key,
};
use umbel_store_postgres::{
    DestroyedMemoryKey, MemoryRecordMirror, PgDocumentStore, PgGraphStore, PgMemoryStore,
    PgSpaceAdmin, PgSpaceContext, carry_memory_keys_between_schemas,
    reseal_archived_memory_v1_to_v2,
};

use crate::differential_archive::{export, write_corpus};
use crate::pair::PgTestEnv;

const SPACE: &str = "main";

type Keys = HashMap<String, DataKey>;

/// What a case does to the last version's copies of one record-level sealed part.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Change {
    /// Flip one bit of `body`'s ciphertext.
    DamageBody,
    /// Flip one bit of `recordMirror`'s ciphertext.
    DamageMirror,
    /// Seal the same contents again under fresh nonces, as a restore or a move does.
    Reseal,
}

/// `blob` (unpadded base64url) with one bit flipped past its format byte and nonce.
fn flipped(blob: &str) -> String {
    let mut bytes = base64url_decode(blob).unwrap();
    let mid = bytes.len() / 2;
    assert!(mid > 25, "the flipped byte is in the ciphertext");
    bytes[mid] ^= 0x01;
    base64url_encode(&bytes)
}

/// Seal the item's `body` (and at AD v2 its `recordMirror`, whose digest the body binds) again.
fn reseal(item: &mut ArchiveItem, rk: &DataKey) {
    let ArchiveItem::Memory {
        id,
        metadata,
        sealed,
        aad,
        ..
    } = item
    else {
        panic!("a memory item");
    };
    let owner = metadata["owner"].as_str().unwrap();
    let blob = |part: &str| base64url_decode(&sealed[part]).unwrap();
    let part = |aad_version, mirror_sha256| MemoryAad {
        aad_version,
        space_id: SPACE,
        record_id: id.as_str(),
        owner,
        part: MemorySealPart::Body,
        mirror_sha256,
    };
    if *aad == 1 {
        let v1 = part(AAD_VERSION_V1, None);
        let plain = open_memory_part(rk, &v1, &blob("body")).unwrap();
        let body = seal_memory_part(rk, &v1, &plain).unwrap();
        sealed.insert("body".to_owned(), base64url_encode(&body));
        return;
    }
    let (mirror, sha) = open_mirror::<MemoryRecordMirror>(
        rk,
        SPACE,
        "memory_records",
        AAD_VERSION_V2,
        &blob("recordMirror"),
    )
    .unwrap();
    let plain = open_memory_part(rk, &part(AAD_VERSION_V2, Some(&sha)), &blob("body")).unwrap();
    let (mirror, sha) = seal_mirror(rk, SPACE, "memory_records", AAD_VERSION_V2, &mirror).unwrap();
    let body = seal_memory_part(rk, &part(AAD_VERSION_V2, Some(&sha)), &plain).unwrap();
    sealed.insert("recordMirror".to_owned(), base64url_encode(&mirror));
    sealed.insert("body".to_owned(), base64url_encode(&body));
}

/// The index of the archive's last live memory item past its record's first version, and that
/// record's id.
fn later_version(items: &[ArchiveItem]) -> (usize, String) {
    items
        .iter()
        .enumerate()
        .rev()
        .find_map(|(at, item)| match item {
            ArchiveItem::Memory {
                id,
                version,
                state: MemoryArchiveState::Live,
                ..
            } if *version > 1 => Some((at, id.clone())),
            _ => None,
        })
        .expect("the corpus holds a record with two live versions")
}

/// `items` with `change` made to the last version's copies only, and the record's id.
fn changed(items: &[ArchiveItem], change: Change, keys: &Keys) -> (Vec<ArchiveItem>, String) {
    let mut items = items.to_vec();
    let (at, id) = later_version(&items);
    // The damage is late: every document, record, change and graph item comes before it.
    assert!(
        items[at..].iter().all(|i| !matches!(
            i,
            ArchiveItem::Document { .. }
                | ArchiveItem::Record { .. }
                | ArchiveItem::Change { .. }
                | ArchiveItem::Graph { .. }
        )),
        "the changed copy comes after the archive's documents, records, changes and graph"
    );
    let before = items[at].clone();
    if change == Change::Reseal {
        reseal(&mut items[at], &keys[&id]);
    } else if let ArchiveItem::Memory { sealed, .. } = &mut items[at] {
        let part = match change {
            Change::DamageMirror => "recordMirror",
            _ => "body",
        };
        let damaged = flipped(&sealed[part]);
        sealed.insert(part.to_owned(), damaged);
    }
    assert_ne!(items[at], before, "{change:?} changes the copy's bytes");
    (items, id)
}

/// The record keys `ctx`'s keyring unwraps for `items`.
fn wrapped_keys(ctx: &PgSpaceContext, items: &[ArchiveItem]) -> Keys {
    items
        .iter()
        .filter_map(|item| match item {
            ArchiveItem::MemoryKey {
                id,
                key: ArchiveMemoryKey::Wrapped { epoch, wrapped },
            } => {
                let ek = ctx
                    .keyring()
                    .epoch_key(ctx.backend_id(), ctx.schema().as_str(), *epoch)
                    .expect("epoch key");
                let lookup = lookup_value(
                    &derive_space_lookup_key(&ek, SPACE, *epoch),
                    LookupDomain::MemoryRecord,
                    id.as_bytes(),
                );
                let wrapped = base64url_decode(wrapped).unwrap();
                let key = unwrap_data_key(&ek, SPACE, *epoch, "memory_keys", &lookup, &wrapped)
                    .expect("unwrap record key");
                Some((id.clone(), key))
            }
            _ => None,
        })
        .collect()
}

/// An embedded export of the corpus and its key file's entries.
fn embedded_source(dir: &Path) -> (Vec<ArchiveItem>, KeyfileExport) {
    let backend = EmbeddedBackend::new(dir, StoreOptions::default());
    let space = umbel_store::Backend::open_space(&backend, SPACE).expect("embedded source");
    write_corpus(&*space.documents, &*space.graph, &*space.memory);
    let items = export(&*space.admin);
    drop(space);
    let keys = read_keyfile_entries(
        &backend.space_dir(SPACE).join("store/memory.keys"),
        None,
        Duration::from_secs(2),
    )
    .expect("read memory.keys");
    (items, keys)
}

/// The live keys of `bundle`, as PostgreSQL's importer takes them.
fn data_keys(bundle: &KeyfileExport) -> Keys {
    bundle
        .entries
        .iter()
        .filter_map(|(id, entry)| match entry {
            ExportedKeyEntry::Live(raw) => Some((id.clone(), DataKey::from_bytes(*raw.as_bytes()))),
            ExportedKeyEntry::Destroyed { .. } => None,
        })
        .collect()
}

/// One archive for PostgreSQL, and how its record keys reach the importer.
struct Source<'a> {
    name: &'static str,
    items: Vec<ArchiveItem>,
    /// Each record's key, to reseal a copy with.
    keys: Keys,
    /// The space whose epoch keys the target carries, for `Wrapped` descriptors the importer
    /// meets after their records. `None`: `keys` is supplied, held from the start.
    carried: Option<&'a PgSpaceContext>,
}

impl Source<'_> {
    fn target(&self, pg: &PgTestEnv, store_id: &str, cache: &Path) -> PgSpaceAdmin {
        let target = pg.provision_space_as(SPACE, store_id, cache);
        if let Some(from) = self.carried {
            carry_memory_keys_between_schemas(from, &target).expect("carry memory keys");
        }
        PgSpaceAdmin::new(target)
    }

    fn import(&self, admin: &PgSpaceAdmin, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
        let none = HashMap::new();
        let supplied = if self.carried.is_some() {
            &none
        } else {
            &self.keys
        };
        admin.import_with_memory_keys(&mut items.into_iter().map(Ok), supplied, &HashMap::new())
    }
}

fn key_status(admin: &PgSpaceAdmin) -> Vec<u8> {
    let status = admin.keys().and_then(|k| k.status()).expect("key status");
    serde_json::to_vec(&status).expect("key status json")
}

fn seeded_pg_space(pg: &PgTestEnv, cache: &Path) -> PgSpaceContext {
    let ctx = pg.provision_space(SPACE, cache);
    write_corpus(
        &PgDocumentStore::new(ctx.clone()),
        &PgGraphStore::new(ctx.clone()),
        &PgMemoryStore::new(ctx.clone()),
    );
    ctx
}

#[test]
fn postgres_opens_every_later_copy_however_the_key_arrives() {
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();

    let native = seeded_pg_space(&pg, cache.path());
    let native_items = export(&PgSpaceAdmin::new(native.clone()));
    let (v1_items, bundle) = embedded_source(dir.path());
    let v1_keys = data_keys(&bundle);
    let v1 = Source {
        name: "v1, key held",
        items: v1_items.clone(),
        keys: v1_keys.clone(),
        carried: None,
    };
    // PostgreSQL keeps what it took at AD v1 and exports it under its own wrapped keys.
    let holds_v1 = pg.provision_space_as(SPACE, "st-holds-v1", cache.path());
    v1.import(&PgSpaceAdmin::new(holds_v1.clone()), v1_items.clone())
        .expect("import the embedded archive");
    let wrapped_v1_items = export(&PgSpaceAdmin::new(holds_v1.clone()));
    let converted = v1_items
        .iter()
        .map(|item| match item {
            ArchiveItem::Memory { id, .. } if v1_keys.contains_key(id) => {
                reseal_archived_memory_v1_to_v2(SPACE, item.clone(), &v1_keys[id]).expect("reseal")
            }
            _ => item.clone(),
        })
        .collect();
    let sources = [
        Source {
            name: "v2, key after its records",
            keys: wrapped_keys(&native, &native_items),
            items: native_items,
            carried: Some(&native),
        },
        Source {
            name: "v1, key after its records",
            keys: wrapped_keys(&holds_v1, &wrapped_v1_items),
            items: wrapped_v1_items,
            carried: Some(&holds_v1),
        },
        v1,
        // The host's own conversion: every later copy already differs from the first.
        Source {
            name: "v2, key held",
            items: converted,
            keys: v1_keys,
            carried: None,
        },
    ];

    for (n, source) in sources.iter().enumerate() {
        let at_v2 = source.items.iter().any(|i| {
            matches!(
                i,
                ArchiveItem::Memory {
                    state: MemoryArchiveState::Live,
                    aad: 2,
                    ..
                }
            )
        });
        assert_eq!(at_v2, source.name.starts_with("v2"), "{}", source.name);
        let intact = source.target(&pg, &format!("st-intact-{n}"), cache.path());
        source
            .import(&intact, source.items.clone())
            .unwrap_or_else(|e| panic!("{}: the intact archive: {e:?}", source.name));
        let intact = export(&intact);

        let damages = if at_v2 {
            vec![Change::DamageBody, Change::DamageMirror]
        } else {
            vec![Change::DamageBody]
        };
        let admin = source.target(&pg, &format!("st-copy-{n}"), cache.path());
        for change in damages {
            let what = format!("{}, {change:?}", source.name);
            let (items, id) = changed(&source.items, change, &source.keys);
            let (before, keys_before) = (export(&admin), key_status(&admin));
            assert_eq!(
                source.import(&admin, items),
                Err(StoreError::SealInvalid { id }),
                "{what}"
            );
            assert_eq!(export(&admin), before, "{what}: nothing is written");
            assert_eq!(key_status(&admin), keys_before, "{what}: keys are kept");
        }

        // The same target takes the archive whose later copy is sealed again, and holds what the
        // intact archive gives. A wrapped key is sealed for its space, so it is left out.
        let (items, _) = changed(&source.items, Change::Reseal, &source.keys);
        source
            .import(&admin, items)
            .unwrap_or_else(|e| panic!("{}: a resealed copy: {e:?}", source.name));
        let without_keys = |items: Vec<ArchiveItem>| -> Vec<ArchiveItem> {
            items
                .into_iter()
                .filter(|i| !matches!(i, ArchiveItem::MemoryKey { .. }))
                .collect()
        };
        assert_eq!(
            without_keys(export(&admin)),
            without_keys(intact),
            "{}: the first copies are the ones stored",
            source.name
        );
    }
}

#[test]
fn embedded_opens_every_later_body_copy_from_either_key_source() {
    let dir = tempfile::tempdir().unwrap();
    let (source, bundle) = embedded_source(&dir.path().join("source"));
    let keys = data_keys(&bundle);
    let (damaged, id) = changed(&source, Change::DamageBody, &keys);
    let (resealed, _) = changed(&source, Change::Reseal, &keys);
    let key_file = dir.path().join("source/main/store/memory.keys");
    // The key file beside the target, or a bundle supplied in process.
    for supplied in [None, Some(&bundle)] {
        let what = if supplied.is_some() { "bundle" } else { "file" };
        let backend = EmbeddedBackend::new(dir.path().join(what), StoreOptions::default());
        let space = backend.open_space_concrete(SPACE).unwrap();
        let store = backend.space_dir(SPACE).join("store");
        if supplied.is_none() {
            std::fs::copy(&key_file, store.join("memory.keys")).unwrap();
        }
        let keys_before = std::fs::read(store.join("memory.keys")).ok();
        let import = |items: &[ArchiveItem]| {
            let mut items = items.iter().cloned().map(Ok);
            space.admin.import_with_memory_keys(&mut items, supplied)
        };
        assert_eq!(
            import(&damaged),
            Err(StoreError::SealInvalid { id: id.clone() }),
            "{what}"
        );
        assert!(
            umbel_store_embedded::is_space_empty_readonly(
                &backend.space_dir(SPACE),
                StoreOptions::default()
            )
            .unwrap(),
            "{what}: the earlier documents and records are not kept"
        );
        assert!(!store.join("memory.sqlite3").exists(), "{what}: no memory");
        assert_eq!(
            std::fs::read(store.join("memory.keys")).ok(),
            keys_before,
            "{what}: the key file is as it was"
        );
        import(&resealed).unwrap_or_else(|e| panic!("{what}: a resealed copy: {e:?}"));
        assert_eq!(export(&*space.admin), source, "{what}: the first copies");
    }
}

/// Whether `items` holds record `id` as erased and not as live.
fn erased(items: &[ArchiveItem], id: &str) -> bool {
    let states: Vec<bool> = items
        .iter()
        .filter_map(|i| match i {
            ArchiveItem::Memory { id: got, state, .. } if got == id => {
                Some(*state == MemoryArchiveState::Live)
            }
            _ => None,
        })
        .collect();
    !states.is_empty() && states.iter().all(|live| !live)
}

#[test]
fn a_destroyed_records_later_copies_are_not_opened_on_either_backend() {
    let dir = tempfile::tempdir().unwrap();
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let (v1_items, mut bundle) = embedded_source(&dir.path().join("source"));
    let native = seeded_pg_space(&pg, cache.path());
    let v2_items = export(&PgSpaceAdmin::new(native.clone()));
    let at = umbel_store::conformance::samples::MEMORY_AT + 5_000;

    for (n, (items, change)) in [
        (&v1_items, Change::DamageBody),
        (&v2_items, Change::DamageBody),
        (&v2_items, Change::DamageMirror),
    ]
    .into_iter()
    .enumerate()
    {
        let (items, id) = changed(items, change, &HashMap::new());
        let v2 = n > 0;

        let target = pg.provision_space_as(SPACE, &format!("st-destroyed-{n}"), cache.path());
        if v2 {
            carry_memory_keys_between_schemas(&native, &target).expect("carry memory keys");
        }
        let admin = PgSpaceAdmin::new(target);
        let supplied = if v2 { Keys::new() } else { data_keys(&bundle) };
        let destroyed = HashMap::from([(id.clone(), DestroyedMemoryKey { forget: true, at })]);
        admin
            .import_with_memory_keys(
                &mut items.clone().into_iter().map(Ok),
                &supplied,
                &destroyed,
            )
            .unwrap_or_else(|e| panic!("postgres, {n}, {change:?}: {e:?}"));
        assert!(erased(&export(&admin), &id), "postgres, {n}, {change:?}");

        // Embedded has no epoch keys, so at AD v2 only records whose keys are destroyed restore.
        if v2 {
            for item in &items {
                if let ArchiveItem::MemoryKey { id, .. } = item {
                    bundle.entries.insert(id.clone(), destroyed_entry(at));
                }
            }
        } else {
            bundle.entries.insert(id.clone(), destroyed_entry(at));
        }
        let backend =
            EmbeddedBackend::new(dir.path().join(format!("e{n}")), StoreOptions::default());
        let space = backend.open_space_concrete(SPACE).unwrap();
        space
            .admin
            .import_with_memory_keys(&mut items.into_iter().map(Ok), Some(&bundle))
            .unwrap_or_else(|e| panic!("embedded, {n}, {change:?}: {e:?}"));
        assert!(
            erased(&export(&*space.admin), &id),
            "embedded, {n}, {change:?}"
        );
    }
}

fn destroyed_entry(at: i64) -> ExportedKeyEntry {
    ExportedKeyEntry::Destroyed {
        kind: DestroyedKeyKind::Forget,
        at,
        settled: true,
    }
}

#[test]
fn without_the_epoch_key_a_record_mirrors_later_copy_is_refused_alike() {
    // Neither store can open the record, so neither can call it damaged: a changed copy and an
    // honest reseal both answer the missing epoch (D251), as the intact archive does.
    let dir = tempfile::tempdir().unwrap();
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let native = seeded_pg_space(&pg, cache.path());
    let items = export(&PgSpaceAdmin::new(native.clone()));
    let keys = wrapped_keys(&native, &items);
    let epoch = items
        .iter()
        .find_map(|i| match i {
            ArchiveItem::MemoryKey {
                key: ArchiveMemoryKey::Wrapped { epoch, .. },
                ..
            } => Some(*epoch),
            _ => None,
        })
        .expect("a wrapped key");
    let cases = [
        items.clone(),
        changed(&items, Change::DamageMirror, &keys).0,
        changed(&items, Change::Reseal, &keys).0,
    ];
    let embedded = EmbeddedBackend::new(dir.path(), StoreOptions::default());
    let space = embedded.open_space_concrete(SPACE).unwrap();
    // A target with its own epoch keys, none of them the archive's.
    let admin = PgSpaceAdmin::new(pg.provision_space_as(SPACE, "st-keyless", cache.path()));
    let before = export(&admin);
    for (n, items) in cases.into_iter().enumerate() {
        let targets: [(&str, &dyn StoreAdmin); 2] =
            [("embedded", &*space.admin), ("postgres", &admin)];
        for (backend, target) in targets {
            assert_eq!(
                target.import(&mut items.clone().into_iter().map(Ok)),
                Err(StoreError::EpochMissing { epoch }),
                "{backend}, case {n}"
            );
            assert_eq!(export(target), before, "{backend}, case {n}");
        }
    }
}
