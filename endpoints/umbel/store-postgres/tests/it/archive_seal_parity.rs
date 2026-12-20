//! A damaged sealed memory record refuses the whole archive on both backends (#4735, decided
//! 2026-12-19): each importer answers `SealInvalid` for the damaged live record and leaves its
//! target as it was, though the damage is in the archive's last records, after its documents,
//! plugin records, change log, graph and earlier memory records. The same target then takes the
//! intact archive and gives it back whole. The archive differential's seeded
//! `memory-sealed-damaged` fault damages one item at random; this pins each stored part on both
//! backends, and PostgreSQL's authenticated mirrors, whose failure to open was `Corrupt` before.

use umbel_store::StoreError;
use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState, base64url_decode, base64url_encode};
use umbel_store::{Backend, SpaceHandle};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{
    PgDocumentStore, PgGraphStore, PgMemoryStore, PgSpaceAdmin, PgSpaceContext,
    carry_memory_keys_between_schemas,
};

use crate::differential_archive::{export, write_corpus};
use crate::pair::PgTestEnv;

/// How much of a record's sealed `part` a case damages.
#[derive(Debug, Clone, Copy)]
enum Copies {
    /// Only the archive's last live item carrying it: for a version's own part.
    Last,
    /// Every live item of that item's record carrying it: for a record-level part (`body`,
    /// `recordMirror`), which each version repeats and the importer stores once.
    All,
}

const CASES: [(&str, Copies); 1] = [("body", Copies::All)];

/// `items` with a bit flipped inside `part`'s ciphertext in the archive's last live memory item
/// that carries it (and, for [`Copies::All`], in each of its record's live items), and the
/// record's id.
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
    // The damage is late: every document, record, change and graph item comes before it.
    assert!(
        items[at..].iter().all(|i| !matches!(
            i,
            ArchiveItem::Document { .. }
                | ArchiveItem::Record { .. }
                | ArchiveItem::Change { .. }
                | ArchiveItem::Graph { .. }
        )),
        "the damaged record comes after the archive's documents, records, changes and graph"
    );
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
        let mut bytes = base64url_decode(value).unwrap();
        // Past the format byte and nonce, so the authentication tag is what fails.
        let mid = bytes.len() / 2;
        assert!(mid > 25, "the flipped byte is in the ciphertext");
        bytes[mid] ^= 0x01;
        *value = base64url_encode(&bytes);
    }
    (items, target)
}

fn import(admin: &dyn StoreAdmin, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
    admin.import(&mut items.into_iter().map(Ok))
}

/// Refuse `items`, damaged as `case` says, on `admin`'s target, then take the intact `source`
/// there: the refusal is `SealInvalid` for the damaged record and leaves the target's export and
/// `keys` (a reading of its key material) as they were.
fn refuse_then_restore(
    backend: &str,
    case: (&str, Copies),
    admin: &dyn StoreAdmin,
    keys: &dyn Fn() -> Vec<u8>,
    source: &[ArchiveItem],
) {
    let (items, id) = damaged(source, case.0, case.1);
    let (before, keys_before) = (export(admin), keys());
    assert_eq!(
        import(admin, items),
        Err(StoreError::SealInvalid { id }),
        "{backend}, {case:?}"
    );
    assert_eq!(
        export(admin),
        before,
        "{backend}, {case:?}: a refused import writes nothing"
    );
    assert_eq!(
        keys(),
        keys_before,
        "{backend}, {case:?}: a refused import keeps the target's key material"
    );
    import(admin, source.to_vec()).unwrap_or_else(|e| panic!("{backend}, {case:?}: {e:?}"));
    assert_eq!(
        export(admin),
        source,
        "{backend}, {case:?}: the intact archive comes back whole"
    );
}

#[test]
fn a_damaged_sealed_memory_record_late_in_an_archive_refuses_it_on_both_backends() {
    let dir = tempfile::tempdir().unwrap();
    let embedded = EmbeddedBackend::new(dir.path(), StoreOptions::default());
    let source = embedded.open_space("main").expect("embedded source");
    write_corpus(&*source.documents, &*source.graph, &*source.memory);
    let embedded_items = export(&*source.admin);
    let source_keys = dir.path().join("main/store/memory.keys");

    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let ctx = pg.provision_space("main", cache.path());
    write_corpus(
        &PgDocumentStore::new(ctx.clone()),
        &PgGraphStore::new(ctx.clone()),
        &PgMemoryStore::new(ctx.clone()),
    );
    let postgres_items = export(&PgSpaceAdmin::new(ctx.clone()));

    let targets = tempfile::tempdir().unwrap();
    let mut cases: Vec<(&str, Copies)> = CASES.to_vec();
    // PostgreSQL seals every version (AD v2) and carries authenticated mirrors, so its export
    // always has these to damage.
    let postgres_cases = {
        let mut c = cases.clone();
        c.extend([
            ("version", Copies::Last),
            ("recordMirror", Copies::All),
            ("versionMirror", Copies::Last),
        ]);
        c
    };
    for (n, case) in cases.drain(..).enumerate() {
        let root = targets.path().join(format!("e{n}"));
        let space: SpaceHandle = EmbeddedBackend::new(&root, StoreOptions::default())
            .open_space("main")
            .expect("fresh embedded space");
        let keys_path = root.join("main/store/memory.keys");
        std::fs::copy(&source_keys, &keys_path).expect("carry memory.keys");
        let keys = || std::fs::read(&keys_path).expect("read memory.keys");
        refuse_then_restore("embedded", case, &*space.admin, &keys, &embedded_items);
    }
    for (n, case) in postgres_cases.into_iter().enumerate() {
        let target: PgSpaceContext =
            pg.provision_space_as("main", &format!("st-seal-{n}"), cache.path());
        carry_memory_keys_between_schemas(&ctx, &target).expect("carry memory keys");
        let admin = PgSpaceAdmin::new(target.clone());
        let keys = || {
            let status = admin.keys().and_then(|k| k.status()).expect("key status");
            serde_json::to_vec(&status).expect("key status json")
        };
        refuse_then_restore("postgres", case, &admin, &keys, &postgres_items);
    }
}
