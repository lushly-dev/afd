//! A live memory record's `agent` that is not an `Actor` refuses the whole archive on both
//! backends (#5450, D245): one rule in `umbel-store` answers `Invalid` before either importer
//! commits anything. Without it, embedded's import blames its own store with `Corrupt`, and both
//! importers drop a later version's `agent` unread. Each case damages the last live item its pick
//! matches, after the archive's documents, plugin records, change log and graph. Each target is
//! left as it was and then takes the intact archive, which holds a record with an agent and records
//! without one. The shapes of a malformed agent are the rule's own unit tests.

use serde_json::{Value, json};
use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState};
use umbel_store::conformance::samples;
use umbel_store::memory::MemoryStore;
use umbel_store::{Actor, ActorKind, Backend, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{
    PgDocumentStore, PgGraphStore, PgMemoryStore, PgSpaceAdmin, carry_memory_keys_between_schemas,
};

use crate::differential_archive::{export, write_corpus};
use crate::pair::PgTestEnv;

/// The corpus record written with a fully specified agent.
const WITH_AGENT: u64 = 9;

fn write_with_agent(memory: &dyn MemoryStore) {
    let mut anonymous = samples::memory_entry(
        WITH_AGENT + 1,
        "human:ada",
        &["space"],
        "Unnamed agent",
        "An agent checks the timetable",
    );
    anonymous.scope.agent = Some(Actor {
        kind: ActorKind::Agent,
        id: None,
        label: None,
        on_behalf_of: None,
    });
    samples::agree(&mut anonymous);
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![anonymous]))
        .expect("write an agent without an id");

    let mut entry = samples::memory_entry(
        WITH_AGENT,
        "human:ada",
        &["space"],
        "Corpus agent",
        "Ada's bot books trains",
    );
    entry.scope.agent = Some(Actor {
        kind: ActorKind::Agent,
        id: Some("bot".to_owned()),
        label: Some("Bot".to_owned()),
        on_behalf_of: Some("human:ada".to_owned()),
    });
    samples::agree(&mut entry);
    memory
        .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
        .expect("write a record with an agent");
}

/// Which live memory item a case edits, by its version and its `agent`.
type Pick = fn(u32, &Value) -> bool;

/// A first version, whose `agent` both importers read, and a later one, whose `agent` neither does.
const PICKS: [(&str, Pick); 2] = [
    ("first version", |version, agent| {
        version == 1 && !agent.is_null()
    }),
    ("later version", |version, _| version > 1),
];

/// `items` with the metadata of the last live memory item `pick` chooses edited by `edit`.
fn edited(items: &[ArchiveItem], pick: Pick, edit: impl Fn(&mut Value)) -> Vec<ArchiveItem> {
    let mut items = items.to_vec();
    let metadata = items
        .iter_mut()
        .rev()
        .find_map(|i| match i {
            ArchiveItem::Memory {
                state: MemoryArchiveState::Live,
                version,
                metadata,
                ..
            } if pick(*version, &metadata["agent"]) => Some(metadata),
            _ => None,
        })
        .expect("such a live memory item");
    edit(metadata);
    items
}

fn import(admin: &dyn StoreAdmin, items: Vec<ArchiveItem>) -> Result<(), StoreError> {
    admin.import(&mut items.into_iter().map(Ok))
}

/// Refuse `source` with a malformed agent on `admin`'s target, which stays as it was, then take it
/// there with an agent, null agents and one absent agent.
fn refuse_then_restore(backend: &str, admin: &dyn StoreAdmin, source: &[ArchiveItem]) {
    let before = export(admin);
    for (name, pick) in PICKS {
        let damaged = edited(source, pick, |m| m["agent"] = json!({ "kind": "nobody" }));
        let result = import(admin, damaged);
        assert!(
            matches!(&result, Err(StoreError::Invalid(m))
                if m.starts_with("memory agent: unknown variant `nobody`")),
            "{backend}, {name}: {result:?}"
        );
        assert_eq!(
            export(admin),
            before,
            "{backend}, {name}: a refused import writes nothing, not even the earlier items"
        );
    }
    let absent = edited(
        source,
        |_, agent| agent.is_null(),
        |m| {
            m.as_object_mut().expect("an object").remove("agent");
        },
    );
    // The source exports the canonical Actor. Import the equivalent explicit null (#5484).
    let noncanonical = edited(
        &absent,
        |_, agent| *agent == json!({"kind": "agent"}),
        |m| m["agent"]["id"] = Value::Null,
    );
    import(admin, noncanonical).unwrap_or_else(|e| panic!("{backend}: {e:?}"));
    assert_eq!(
        export(admin),
        source,
        "{backend}: an absent agent exports as null and a null Actor id is omitted"
    );
}

#[test]
fn embedded_refuses_malformed_memory_agents_and_exports_canonical_actors() {
    let dir = tempfile::tempdir().unwrap();
    let source = EmbeddedBackend::new(dir.path().join("source"), StoreOptions::default())
        .open_space("main")
        .expect("embedded source");
    write_corpus(&*source.documents, &*source.graph, &*source.memory);
    write_with_agent(&*source.memory);
    let target = EmbeddedBackend::new(dir.path().join("target"), StoreOptions::default())
        .open_space("main")
        .expect("fresh embedded space");
    std::fs::copy(
        dir.path().join("source/main/store/memory.keys"),
        dir.path().join("target/main/store/memory.keys"),
    )
    .expect("carry memory.keys");
    refuse_then_restore("embedded", &*target.admin, &export(&*source.admin));
}

#[test]
fn postgres_refuses_malformed_memory_agents_and_exports_canonical_actors() {
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let ctx = pg.provision_space("main", cache.path());
    let memory = PgMemoryStore::new(ctx.clone());
    write_corpus(
        &PgDocumentStore::new(ctx.clone()),
        &PgGraphStore::new(ctx.clone()),
        &memory,
    );
    write_with_agent(&memory);
    let target = pg.provision_space_as("main", "st-agent", cache.path());
    carry_memory_keys_between_schemas(&ctx, &target).expect("carry memory keys");
    refuse_then_restore(
        "postgres",
        &PgSpaceAdmin::new(target),
        &export(&PgSpaceAdmin::new(ctx)),
    );
}
