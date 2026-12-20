//! A live memory record's enum metadata outside its known values refuses the whole archive on
//! both backends (#5441, D245): one rule in `umbel-store` answers `Invalid` for an unknown
//! `class`, `sensitivity`, `authority` or `invReason` before either importer stores anything, so
//! no later read reports the store `Corrupt` for damage that came from the archive. The damage is
//! in the archive's last live records, after its documents, plugin records, change log, graph and
//! earlier memory records; each target is left as it was and then takes the intact archive back
//! whole. The archive differential's seeded `memory-unknown-*` faults pick an item at random; this
//! pins each field late in the archive on both backends.

use serde_json::{Value, json};
use umbel_store::StoreError;
use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState};
use umbel_store::{Backend, SpaceHandle};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{
    PgDocumentStore, PgGraphStore, PgMemoryStore, PgSpaceAdmin, PgSpaceContext,
    carry_memory_keys_between_schemas,
};

use crate::differential_archive::{export, write_corpus};
use crate::pair::PgTestEnv;

/// Each field the rule covers, and the synthetic unknown value a case gives it.
const CASES: [(&str, &str); 4] = [
    ("invReason", "bogus"),
    ("class", "anecdotal"),
    ("sensitivity", "secret"),
    ("authority", "oracle"),
];

/// `items` with `field` set to `value` in the archive's last live memory item that carries it as
/// a string.
fn damaged(items: &[ArchiveItem], field: &str, value: &str) -> Vec<ArchiveItem> {
    let mut items = items.to_vec();
    let carries = |i: &ArchiveItem| {
        matches!(i, ArchiveItem::Memory { state: MemoryArchiveState::Live, metadata, .. }
            if metadata.get(field).is_some_and(Value::is_string))
    };
    let at = items
        .iter()
        .rposition(carries)
        .unwrap_or_else(|| panic!("no live memory item carries metadata.{field}"));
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
    let ArchiveItem::Memory { metadata, .. } = &mut items[at] else {
        unreachable!()
    };
    metadata[field] = json!(value);
    items
}

fn import(admin: &dyn StoreAdmin, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
    admin.import(&mut items.into_iter().map(Ok))
}

/// Refuse `source` damaged as `case` says on `admin`'s target, then take the intact `source`
/// there: the refusal is `Invalid` naming the field and value, and leaves the target's export as
/// it was.
fn refuse_then_restore(
    backend: &str,
    (field, value): (&str, &str),
    admin: &dyn StoreAdmin,
    source: &[ArchiveItem],
) {
    let before = export(admin);
    let result = import(admin, damaged(source, field, value));
    assert_eq!(
        result,
        Err(StoreError::invalid(format!(
            "memory metadata `{field}` `{value}` is invalid"
        ))),
        "{backend}, {field}"
    );
    assert_eq!(
        export(admin),
        before,
        "{backend}, {field}: a refused import writes nothing, not even the earlier items"
    );
    import(admin, source.to_vec()).unwrap_or_else(|e| panic!("{backend}, {field}: {e:?}"));
    assert_eq!(
        export(admin),
        source,
        "{backend}, {field}: the intact archive comes back whole"
    );
}

#[test]
fn an_unknown_memory_enum_late_in_an_archive_refuses_it_on_both_backends() {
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
    for (n, case) in CASES.into_iter().enumerate() {
        let root = targets.path().join(format!("e{n}"));
        let space: SpaceHandle = EmbeddedBackend::new(&root, StoreOptions::default())
            .open_space("main")
            .expect("fresh embedded space");
        std::fs::copy(&source_keys, root.join("main/store/memory.keys"))
            .expect("carry memory.keys");
        refuse_then_restore("embedded", case, &*space.admin, &embedded_items);

        let target: PgSpaceContext =
            pg.provision_space_as("main", &format!("st-enum-{n}"), cache.path());
        carry_memory_keys_between_schemas(&ctx, &target).expect("carry memory keys");
        refuse_then_restore(
            "postgres",
            case,
            &PgSpaceAdmin::new(target),
            &postgres_items,
        );
    }
}
