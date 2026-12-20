//! The archive import differential (#4542): one corpus written to the embedded backend and to
//! PostgreSQL, each backend's export given the same seeded faults, and each faulted archive
//! imported into a fresh space of the backend that wrote it, comparing what each accepts and the
//! kind of error each gives. Each backend imports its own export, so a difference is in what the
//! importers accept, not in how a restore reseals memory between backends (section 4 row 26).
//! It needs both backends at once, so it stays outside the conformance suite (D134).
//!
//! The default run is small; `UMBEL_DIFFERENTIAL_FULL_ARCHIVE=1` runs every fault on many more
//! seeded archives, on the schedule. A difference the store backends review's section 4 already
//! reports, until #4539 settles its row, is excluded by [`KNOWN`], whose entries fail once their
//! difference is no longer met.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use umbel_plugin_knowledge::eval::rng::Pcg32;
use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState};
use umbel_store::conformance::samples;
use umbel_store::lane::{LaneWrite, Pointer, RecordDecl};

use umbel_store::memory::{Forget, ForgetSelector, Invalidate, InvalidationReason, MemoryStore};
use umbel_store::{
    Backend, DocGraph, DocumentStore, Edge, Expect, GraphBatch, GraphStore, Node, ReaderFilter,
    StoreError,
};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{
    PgDocumentStore, PgGraphStore, PgMemoryStore, PgSpaceAdmin, carry_memory_keys_between_schemas,
};

use crate::pair::PgTestEnv;

const SEED: u64 = 20_261_208;
const DEFAULT_ARCHIVES: usize = 24;
const FULL_ARCHIVES: usize = 240;
const FULL_ENV: &str = "UMBEL_DIFFERENTIAL_FULL_ARCHIVE";

/// A fault the section 4 table reports that #4539 has not settled: archives carrying it may be
/// answered apart until its row is settled, and then the entry must go. An entry that no archive
/// carried, or whose archives were all answered alike, fails the run as stale.
pub(crate) struct Known {
    fault: &'static str,
    row: u32,
    issue: u32,
}

// Empty: `memory-sealed-damaged` (#4735) left it once both importers refused a damaged sealed
// memory record with `SealInvalid` (decided 2026-12-19, pinned by `archive_seal_parity`).
const KNOWN: &[Known] = &[];

/// The faults of the section 4 rows #4539 and #4808 settled, and of #4700, by refusing the archive
/// on both backends, each with words both backends' refusal holds, so an earlier check refusing it
/// does not pass for the row's. Row 24 (D253): items out of canonical order are refused, whatever
/// else the archive holds.
const SETTLED_REFUSED: [(&str, &[&str], &str); 15] = [
    ("row 18", &["graph-label-too-long"], "a node label"),
    (
        "row 19",
        &["standing-unknown-flag"],
        "archived standing `flags`",
    ),
    (
        "row 19",
        &["standing-units-not-numbers"],
        "archived evidence `units`",
    ),
    (
        "row 20",
        &["memory-change-dropped"],
        "memory change log is not dense",
    ),
    (
        "row 20",
        &["memory-later-version-created-past-head"],
        "exceeds memory change log head",
    ),
    (
        "row 21",
        &["memory-unknown-flag"],
        "unknown flag `no-such-flag`",
    ),
    (
        "row 22",
        &["memory-live-and-tombstone"],
        "both live and erased",
    ),
    (
        "row 24",
        &["items-reversed"],
        "not in canonical ascending order",
    ),
    (
        "#4700",
        &["memory-created-rev-negative"],
        "`createdRev` is negative",
    ),
    // Row 26(a), D251: a live record whose key descriptor is gone.
    ("row 26", &["memory-key-dropped"], "has no descriptor"),
    // #5441, D245: a live record's enum metadata outside its known values, refused by the one
    // rule in `umbel-store` before either importer stores it.
    (
        "#5441",
        &["memory-unknown-inv-reason"],
        "memory metadata `invReason` `no-such-reason` is invalid",
    ),
    (
        "#5441",
        &["memory-unknown-class"],
        "memory metadata `class` `no-such-class` is invalid",
    ),
    (
        "#5441",
        &["memory-unknown-sensitivity"],
        "memory metadata `sensitivity` `no-such-sensitivity` is invalid",
    ),
    (
        "#5441",
        &["memory-unknown-authority"],
        "memory metadata `authority` `no-such-authority` is invalid",
    ),
    // #5450, D245: a live record's non-null agent that no reader parses as an `Actor`.
    (
        "#5450",
        &["memory-agent-malformed"],
        "memory agent: unknown variant `nobody`",
    ),
];

/// The corpus both backends hold: documents, plugin records, their graph and memory records.
pub(crate) fn write_corpus(
    documents: &dyn DocumentStore,
    graph: &dyn GraphStore,
    memory: &dyn MemoryStore,
) {
    let docs = [
        ("notes/a", vec!["space"], "Tea is better than coffee"),
        (
            "notes/b",
            vec!["space", "group:eng"],
            "The meeting moved to Tuesday",
        ),
        ("notes/c", vec!["group:eng"], "Ship the archive tests"),
    ];
    for (id, access, text) in &docs {
        documents
            .put_document(
                samples::document(id, access, text, "corpus"),
                Expect::Absent,
            )
            .expect("put_document");
        documents
            .put_record(
                "notes",
                "note",
                id,
                json!({ "about": id, "text": text }),
                samples::envelope(access, "corpus", "2026-11-02T10:00:00.000Z"),
                Expect::Absent,
            )
            .expect("put_record");
    }
    // One record with a lane row, so the archive carries a `standing` object (#4539 row 19).
    let claim = RecordDecl {
        kind: "claim".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").expect("pointer")],
        keys: Vec::new(),
        matched: Some(0),
    };
    documents
        .put_declared_record(
            "notes",
            &claim,
            "c1",
            json!({ "statement": "Tea is better than coffee" }),
            samples::envelope(&["space"], "corpus", "2026-11-02T10:00:00.000Z"),
            Expect::Absent,
            LaneWrite::default(),
            &ReaderFilter::tokens(["space"]).expect("reader"),
        )
        .expect("put_declared_record");
    let head = documents.head().expect("head");
    let entries = docs
        .iter()
        .map(|(id, _, _)| {
            let graph = DocGraph {
                nodes: vec![
                    Node {
                        id: format!("doc:{id}"),
                        kind: "document".to_owned(),
                        label: (*id).to_owned(),
                    },
                    Node {
                        id: format!("topic:{id}"),
                        kind: "topic".to_owned(),
                        label: format!("topic of {id}"),
                    },
                ],
                edges: vec![Edge {
                    from: format!("doc:{id}"),
                    to: format!("topic:{id}"),
                    kind: "about".to_owned(),
                    weight: 1,
                }],
            };
            ((*id).to_owned(), Some(graph))
        })
        .collect();
    graph
        .apply(GraphBatch { entries }, head)
        .expect("graph apply");
    let mut ids = Vec::new();
    for (n, owner, text) in [
        (1, "human:ada", "Ada drinks tea"),
        (2, "human:ada", "Ada moved to Lisbon"),
        (3, "human:ben", "Ben prefers coffee"),
        (4, "human:ben", "Ben lives in Oslo"),
    ] {
        let entry = samples::memory_entry(n, owner, &["space"], &format!("Corpus {n}"), text);
        ids.push(entry.id.clone());
        memory
            .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
            .expect("memory write");
    }
    // A second version of one record, so a later live version carries its own `createdRev`.
    memory
        .invalidate(
            Invalidate {
                id: ids[0].clone(),
                at: samples::MEMORY_AT + 500,
                valid_until: samples::MEMORY_AT + 500,
                by: "human:ada".to_owned(),
                reason: InvalidationReason::Outdated,
                note: None,
                expect_version: None,
                trace_id: Some("tr-corpus-invalidate".to_owned()),
            },
            &ReaderFilter::tokens(["space", "principal:human:ada"]).expect("reader"),
        )
        .expect("memory invalidate");
    // One forgotten record, so the archive holds a tombstone beside the live records.
    memory
        .forget(Forget {
            owner: "human:ben".to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![ids[3].clone()]),
            at: samples::MEMORY_AT + 1_000,
            trace_id: Some("tr-corpus-forget".to_owned()),
        })
        .expect("memory forget");
}

pub(crate) fn export(admin: &dyn StoreAdmin) -> Vec<ArchiveItem> {
    let mut items = Vec::new();
    admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");
    items
}

/// Every fault the run can seed, by name. Each changes one item, or the items' set, the way a
/// damaged or hand-edited archive would.
pub(crate) const FAULTS: &[&str] = &[
    "none",
    "document-twice",
    "document-bytes-not-base64",
    "document-unknown-flag",
    "document-rev-past-head",
    "document-dropped",
    "record-dropped",
    "change-dropped",
    "change-unknown-kind",
    "change-bad-time",
    "graph-label-too-long",
    "graph-dropped",
    "memory-twice",
    "memory-key-dropped",
    "memory-sealed-damaged",
    "memory-change-dropped",
    "memory-unknown-flag",
    "memory-unknown-inv-reason",
    "memory-unknown-class",
    "memory-unknown-sensitivity",
    "memory-unknown-authority",
    "memory-agent-malformed",
    "memory-later-version-created-past-head",
    "memory-created-rev-negative",
    "memory-capture-erased-on-live",
    "memory-live-and-tombstone",
    "standing-unknown-flag",
    "standing-units-not-numbers",
    "items-reversed",
];

fn nth<F>(items: &mut [ArchiveItem], pick: usize, matches: F) -> Option<&mut ArchiveItem>
where
    F: Fn(&ArchiveItem) -> bool,
{
    let mut found: Vec<&mut ArchiveItem> = items.iter_mut().filter(|i| matches(i)).collect();
    if found.is_empty() {
        return None;
    }
    let at = pick % found.len();
    Some(found.swap_remove(at))
}

fn remove_nth<F>(items: &mut Vec<ArchiveItem>, pick: usize, matches: F) -> bool
where
    F: Fn(&ArchiveItem) -> bool,
{
    let at: Vec<usize> = (0..items.len()).filter(|&i| matches(&items[i])).collect();
    if at.is_empty() {
        return false;
    }
    items.remove(at[pick % at.len()]);
    true
}

/// `items` with `fault` applied, choosing among the matching items by `pick`; `None` when the
/// archive has no item the fault applies to.
pub(crate) fn apply_fault(
    items: &[ArchiveItem],
    fault: &str,
    pick: usize,
) -> Option<Vec<ArchiveItem>> {
    let mut items = items.to_vec();
    let is_doc = |i: &ArchiveItem| matches!(i, ArchiveItem::Document { .. });
    let is_memory = |i: &ArchiveItem| matches!(i, ArchiveItem::Memory { .. });
    // A live record: a tombstone has no sealed fields and no flags to damage.
    let is_live_memory = |i: &ArchiveItem| {
        matches!(
            i,
            ArchiveItem::Memory {
                state: MemoryArchiveState::Live,
                ..
            }
        )
    };
    let has_standing = |i: &ArchiveItem| {
        matches!(
            i,
            ArchiveItem::Record {
                standing: Some(_),
                ..
            }
        )
    };
    let changed = match fault {
        "none" => true,
        "document-twice" => {
            // Beside its original, so it is refused as a repeat, not as out of order (D253).
            let at = items
                .iter()
                .enumerate()
                .filter(|(_, i)| is_doc(i))
                .nth(pick % 3);
            at.map(|(at, d)| (at, d.clone()))
                .map(|(at, d)| items.insert(at + 1, d))
                .is_some()
        }
        "document-bytes-not-base64" => match nth(&mut items, pick, is_doc) {
            Some(ArchiveItem::Document { bytes, .. }) => {
                "!!! not base64url !!!".clone_into(bytes);
                true
            }
            _ => false,
        },
        "document-unknown-flag" => match nth(&mut items, pick, is_doc) {
            Some(ArchiveItem::Document { flags, .. }) => {
                flags.push("no-such-flag".to_owned());
                true
            }
            _ => false,
        },
        "document-rev-past-head" => match nth(&mut items, pick, is_doc) {
            Some(ArchiveItem::Document { rev, .. }) => {
                *rev += 1_000;
                true
            }
            _ => false,
        },
        "document-dropped" => remove_nth(&mut items, pick, is_doc),
        "record-dropped" => remove_nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::Record { .. })
        }),
        "change-dropped" => remove_nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::Change { .. })
        }),
        "change-unknown-kind" => match nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::Change { .. })
        }) {
            Some(ArchiveItem::Change { change, .. }) => {
                "frobnicate".clone_into(change);
                true
            }
            _ => false,
        },
        "change-bad-time" => match nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::Change { .. })
        }) {
            Some(ArchiveItem::Change { at, .. }) => {
                "yesterday".clone_into(at);
                true
            }
            _ => false,
        },
        "graph-label-too-long" => {
            match nth(&mut items, pick, |i| matches!(i, ArchiveItem::Graph { .. })) {
                Some(ArchiveItem::Graph { contribution, .. }) => {
                    match contribution.pointer_mut("/nodes/0/label") {
                        Some(label) => {
                            *label = Value::String("x".repeat(100_000));
                            true
                        }
                        None => false,
                    }
                }
                _ => false,
            }
        }
        "graph-dropped" => remove_nth(&mut items, pick, |i| matches!(i, ArchiveItem::Graph { .. })),
        "memory-twice" => {
            let count = items.iter().filter(|i| is_memory(i)).count().max(1);
            let at = items
                .iter()
                .enumerate()
                .filter(|(_, i)| is_memory(i))
                .nth(pick % count);
            at.map(|(at, m)| (at, m.clone()))
                .map(|(at, m)| items.insert(at + 1, m))
                .is_some()
        }
        "memory-key-dropped" => remove_nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::MemoryKey { .. })
        }),
        "memory-sealed-damaged" => match nth(&mut items, pick, is_live_memory) {
            Some(ArchiveItem::Memory { sealed, .. }) => match sealed.values_mut().next() {
                Some(value) => {
                    value.replace_range(0..1, if value.starts_with('A') { "B" } else { "A" });
                    true
                }
                None => false,
            },
            _ => false,
        },
        "memory-change-dropped" => remove_nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::MemoryChange { .. })
        }),
        "memory-unknown-flag" => match nth(&mut items, pick, is_live_memory) {
            Some(ArchiveItem::Memory { metadata, .. }) => match metadata.get_mut("flags") {
                Some(Value::Array(flags)) => {
                    flags.push(json!("no-such-flag"));
                    true
                }
                _ => {
                    metadata["flags"] = json!(["no-such-flag"]);
                    true
                }
            },
            _ => false,
        },
        // #5441: an invalidated version's reason, then each live record's other enum fields.
        "memory-unknown-inv-reason" => match nth(&mut items, pick, |i| {
            matches!(i, ArchiveItem::Memory { state: MemoryArchiveState::Live, metadata, .. }
                if metadata.get("invReason").is_some_and(Value::is_string))
        }) {
            Some(ArchiveItem::Memory { metadata, .. }) => {
                metadata["invReason"] = json!("no-such-reason");
                true
            }
            _ => false,
        },
        "memory-unknown-class" | "memory-unknown-sensitivity" | "memory-unknown-authority" => {
            let field = fault.trim_start_matches("memory-unknown-");
            match nth(&mut items, pick, is_live_memory) {
                Some(ArchiveItem::Memory { metadata, .. }) => {
                    metadata[field] = json!(format!("no-such-{field}"));
                    true
                }
                _ => false,
            }
        }
        "memory-agent-malformed" => match nth(&mut items, pick, is_live_memory) {
            Some(ArchiveItem::Memory { metadata, .. }) => {
                metadata["agent"] = json!({ "kind": "nobody" });
                true
            }
            _ => false,
        },
        "memory-later-version-created-past-head" => match nth(&mut items, pick, |i| {
            matches!(
                i,
                ArchiveItem::Memory {
                    state: MemoryArchiveState::Live,
                    version: 2..,
                    ..
                }
            )
        }) {
            Some(ArchiveItem::Memory { metadata, .. }) => {
                metadata["createdRev"] = json!(1_000_000);
                true
            }
            _ => false,
        },
        "memory-created-rev-negative" => match nth(&mut items, pick, is_live_memory) {
            Some(ArchiveItem::Memory { metadata, .. }) => {
                metadata["createdRev"] = json!(-1);
                true
            }
            _ => false,
        },
        "memory-capture-erased-on-live" => match nth(&mut items, pick, is_live_memory) {
            Some(ArchiveItem::Memory { capture_erased, .. }) => {
                *capture_erased = Some(true);
                true
            }
            _ => false,
        },
        // Section 4 row 22: one id both live and erased. A copy of the tombstone takes a live
        // record's id and the version after that id's last (an existing version would be one
        // item twice), and goes right after that id's last item, where the canonical order puts
        // it; the original stays, so nothing else in the archive changes.
        "memory-live-and-tombstone" => {
            let live: Vec<usize> = (0..items.len())
                .filter(|&k| is_live_memory(&items[k]))
                .collect();
            let gone = items
                .iter()
                .position(|i| is_memory(i) && !is_live_memory(i));
            match (live.is_empty(), gone) {
                (false, Some(gone)) => {
                    let at = live[pick % live.len()];
                    let ArchiveItem::Memory {
                        id: live_id,
                        version: live_version,
                        ..
                    } = &items[at]
                    else {
                        unreachable!()
                    };
                    let (live_id, mut last_version) = (live_id.clone(), *live_version);
                    let mut last = at;
                    for (k, item) in items.iter().enumerate() {
                        if let ArchiveItem::Memory { id, version, .. } = item
                            && *id == live_id
                            && *version >= last_version
                        {
                            (last, last_version) = (k, *version);
                        }
                    }
                    let mut tombstone = items[gone].clone();
                    if let ArchiveItem::Memory { id, version, .. } = &mut tombstone {
                        *id = live_id;
                        *version = last_version + 1;
                    }
                    items.insert(last + 1, tombstone);
                    true
                }
                _ => false,
            }
        }
        "standing-unknown-flag" => match nth(&mut items, pick, has_standing) {
            Some(ArchiveItem::Record {
                standing: Some(standing),
                ..
            }) => {
                standing["flags"] = json!(["no-such-finding"]);
                true
            }
            _ => false,
        },
        "standing-units-not-numbers" => match nth(&mut items, pick, has_standing) {
            Some(ArchiveItem::Record {
                standing: Some(standing),
                ..
            }) => {
                standing["evidence"] = json!({
                    "doc": "notes/a",
                    "docHash": "sha256:0",
                    "rule": "sentences/1",
                    "units": ["one"],
                });
                true
            }
            _ => false,
        },
        "items-reversed" => {
            items.reverse();
            true
        }
        other => panic!("no such fault {other}"),
    };
    changed.then_some(items)
}

/// What an import answered: accepted, or the error's kind. The message is the backend's own.
fn outcome(result: Result<(), StoreError>) -> String {
    match result {
        Ok(()) => "accepted".to_owned(),
        Err(error) => {
            let debug = format!("{error:?}");
            let kind = debug.split(['(', ' ', '{']).next().unwrap_or("").to_owned();
            format!("refused {kind}")
        }
    }
}

/// One seeded archive: the faults it carries (one to three) and which items they pick.
#[derive(Debug, Clone)]
pub(crate) struct Seeded {
    pub(crate) faults: Vec<(&'static str, usize)>,
}

/// The archives to try: every fault alone once, in order, then `extra` seeded combinations of
/// one to three.
pub(crate) fn seeded(seed: u64, extra: usize) -> Vec<Seeded> {
    let mut rng = Pcg32::new(seed, 11);
    let mut out: Vec<Seeded> = FAULTS
        .iter()
        .map(|f| Seeded {
            faults: vec![(*f, rng.index(8))],
        })
        .collect();
    for _ in 0..extra {
        let count = rng.between(1, 3) as usize;
        let faults = (0..count)
            .map(|_| (*rng.pick(FAULTS), rng.index(8)))
            .collect();
        out.push(Seeded { faults });
    }
    out
}

fn faulted(items: &[ArchiveItem], archive: &Seeded) -> Option<Vec<ArchiveItem>> {
    archive
        .faults
        .iter()
        .try_fold(items.to_vec(), |items, (fault, pick)| {
            apply_fault(&items, fault, *pick)
        })
}

/// One archive whose imports were answered apart.
#[derive(Debug)]
pub(crate) struct Difference {
    pub(crate) archive: Seeded,
    pub(crate) embedded: String,
    pub(crate) postgres: String,
    pub(crate) known: bool,
}

/// Import each seeded archive on both sides through `import_embedded` and `import_postgres`
/// (each given the faulted copy of its own export) and return the archives answered apart, and
/// the problems with `known`: an entry no archive carried, or whose archives were all answered
/// alike. An archive whose faults apply to only one backend's export is left out.
pub(crate) fn run(
    archives: &[Seeded],
    embedded_items: &[ArchiveItem],
    postgres_items: &[ArchiveItem],
    import_embedded: &mut dyn FnMut(Vec<ArchiveItem>) -> Result<(), StoreError>,
    import_postgres: &mut dyn FnMut(Vec<ArchiveItem>) -> Result<(), StoreError>,
    known: &[Known],
) -> (Vec<Difference>, Vec<String>, usize) {
    let mut differences = Vec::new();
    let mut carried = vec![false; known.len()];
    let mut met = vec![false; known.len()];
    let mut tried = 0;
    for archive in archives {
        let (Some(e_items), Some(p_items)) = (
            faulted(embedded_items, archive),
            faulted(postgres_items, archive),
        ) else {
            continue;
        };
        tried += 1;
        let excused: Vec<usize> = known
            .iter()
            .enumerate()
            .filter(|(_, k)| archive.faults.iter().any(|(f, _)| *f == k.fault))
            .map(|(i, _)| i)
            .collect();
        for &i in &excused {
            carried[i] = true;
        }
        let e = outcome(import_embedded(e_items));
        let p = outcome(import_postgres(p_items));
        if e != p {
            // Met only alone: a settled fault paired with one still open would answer apart too.
            for &i in excused.iter().filter(|_| archive.faults.len() == 1) {
                met[i] = true;
            }
            differences.push(Difference {
                archive: archive.clone(),
                embedded: e,
                postgres: p,
                known: !excused.is_empty(),
            });
        }
    }
    let mut stale = Vec::new();
    for (i, k) in known.iter().enumerate() {
        if !carried[i] {
            stale.push(format!(
                "KNOWN's `{}` (section 4 row {}, #{}): no archive carried it",
                k.fault, k.row, k.issue
            ));
        } else if !met[i] {
            stale.push(format!(
                "KNOWN's `{}` (section 4 row {}, #{}): the backends now agree; remove the entry",
                k.fault, k.row, k.issue
            ));
        }
    }
    (differences, stale, tried)
}

fn report(differences: &[Difference]) -> String {
    differences
        .iter()
        .map(|d| {
            format!(
                "{:?}\n  embedded: {}\n  postgres: {}",
                d.archive.faults, d.embedded, d.postgres
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[test]
fn archive_imports_answer_as_embedded_on_seeded_faults() {
    let full = std::env::var(FULL_ENV).is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let archives = seeded(
        SEED,
        if full {
            FULL_ARCHIVES
        } else {
            DEFAULT_ARCHIVES
        },
    );

    let dir = tempfile::tempdir().unwrap();
    let embedded = EmbeddedBackend::new(dir.path(), StoreOptions::default());
    let source = embedded.open_space("main").expect("embedded source");
    write_corpus(&*source.documents, &*source.graph, &*source.memory);
    let embedded_items = export(&*source.admin);

    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let ctx = pg.provision_space("main", cache.path());
    write_corpus(
        &PgDocumentStore::new(ctx.clone()),
        &PgGraphStore::new(ctx.clone()),
        &PgMemoryStore::new(ctx.clone()),
    );
    let postgres_items = export(&PgSpaceAdmin::new(ctx.clone()));

    let kinds = |items: &[ArchiveItem]| {
        let mut counts = BTreeMap::new();
        for item in items {
            *counts.entry(item.file_name()).or_insert(0) += 1;
        }
        counts
    };
    assert_eq!(
        kinds(&embedded_items),
        kinds(&postgres_items),
        "the two exports of one corpus hold different items"
    );

    // A fresh `main` space for each import: the sample items name it.
    let targets = tempfile::tempdir().unwrap();
    let mut n = 0;
    // Each import gets its memory keys first (#4539 row 26, D251: an import without them is
    // refused): the source's `memory.keys` on embedded, its epochs on PostgreSQL.
    let source_keys = dir.path().join("main/store/memory.keys");
    let mut import_embedded = |items: Vec<ArchiveItem>| {
        n += 1;
        let root = targets.path().join(format!("e{n}"));
        let space = EmbeddedBackend::new(&root, StoreOptions::default())
            .open_space("main")
            .expect("fresh embedded space");
        std::fs::copy(&source_keys, root.join("main/store/memory.keys"))
            .expect("carry memory.keys");
        space.admin.import(&mut items.into_iter().map(Ok))
    };
    let mut m = 0;
    let mut import_postgres = |items: Vec<ArchiveItem>| {
        m += 1;
        let target = pg.provision_space_as("main", &format!("st-target-{m}"), cache.path());
        carry_memory_keys_between_schemas(&ctx, &target).expect("carry memory keys");
        PgSpaceAdmin::new(target).import(&mut items.into_iter().map(Ok))
    };
    let (differences, stale, tried) = run(
        &archives,
        &embedded_items,
        &postgres_items,
        &mut import_embedded,
        &mut import_postgres,
        KNOWN,
    );
    // Each fault alone, the first FAULTS.len() archives, must apply to both exports: a fault that
    // finds nothing to change is never compared.
    let unapplied: Vec<&str> = archives[..FAULTS.len()]
        .iter()
        .filter(|a| faulted(&embedded_items, a).is_none() || faulted(&postgres_items, a).is_none())
        .map(|a| a.faults[0].0)
        .collect();
    assert!(
        unapplied.is_empty(),
        "faults that did not apply to both exports: {unapplied:?}"
    );
    assert!(
        tried >= FAULTS.len(),
        "only {tried} archives applied to both exports"
    );
    assert!(stale.is_empty(), "{}", stale.join("\n"));
    // Rows 18 to 22, 26(a) (#4539), 24 (#4808), and #4700, settled by refusing: each fault alone is
    // refused as invalid by both importers, not only answered alike.
    for (settled, faults, words) in SETTLED_REFUSED {
        let archive = Seeded {
            faults: faults.iter().map(|f| (*f, 0)).collect(),
        };
        for (backend, result) in [
            (
                "embedded",
                import_embedded(faulted(&embedded_items, &archive).expect("the fault applies")),
            ),
            (
                "postgres",
                import_postgres(faulted(&postgres_items, &archive).expect("the fault applies")),
            ),
        ] {
            let message = result.as_ref().err().map(ToString::to_string);
            assert!(
                outcome(result) == "refused Invalid"
                    && message.as_deref().is_some_and(|m| m.contains(words)),
                "{settled}, {faults:?}, {backend}: {message:?}"
            );
        }
    }
    let unexcused: Vec<Difference> = differences.into_iter().filter(|d| !d.known).collect();
    assert!(
        unexcused.is_empty(),
        "{} of {tried} archives were answered apart (seed {SEED}):\n{}",
        unexcused.len(),
        report(&unexcused)
    );
}

/// The differential's own fixture, on the embedded backend alone so it needs no cluster: two
/// embedded importers agree, one that accepts everything is caught, and a [`Known`] entry whose
/// archives were answered alike is stale.
#[test]
fn the_archive_differential_catches_a_drifted_importer() {
    let dir = tempfile::tempdir().unwrap();
    let source = EmbeddedBackend::new(dir.path().join("source"), StoreOptions::default())
        .open_space("main")
        .expect("source");
    write_corpus(&*source.documents, &*source.graph, &*source.memory);
    let items = export(&*source.admin);
    let archives = seeded(SEED, 0);
    let targets = tempfile::tempdir().unwrap();
    let mut n = 0;
    // A fresh space holding the source's `memory.keys`, as a restore needs (D251).
    let source_keys = dir.path().join("source/main/store/memory.keys");
    let fresh = |root: &std::path::Path| {
        let space = EmbeddedBackend::new(root, StoreOptions::default())
            .open_space("main")
            .expect("fresh space");
        std::fs::copy(&source_keys, root.join("main/store/memory.keys"))
            .expect("carry memory.keys");
        space
    };
    let mut import = |items: Vec<ArchiveItem>| {
        n += 1;
        fresh(&targets.path().join(format!("t{n}")))
            .admin
            .import(&mut items.into_iter().map(Ok))
    };
    let mut accept_all = |_: Vec<ArchiveItem>| Ok(());
    let agreeing = [Known {
        fault: "document-bytes-not-base64",
        row: 0,
        issue: 4539,
    }];
    // `items-reversed` is tried here only paired with a fault one side refuses: the pair answers
    // apart, which must not keep its entry, since only an archive carrying the fault alone can.
    let mut paired: Vec<Seeded> = archives
        .iter()
        .filter(|a| !matches!(a.faults.as_slice(), [("items-reversed", _)]))
        .cloned()
        .collect();
    paired.push(Seeded {
        faults: vec![("items-reversed", 0), ("document-twice", 0)],
    });
    let settled = [
        Known {
            fault: "document-bytes-not-base64",
            row: 0,
            issue: 4539,
        },
        Known {
            fault: "items-reversed",
            row: 0,
            issue: 4539,
        },
    ];
    let (differences, stale, tried) = run(
        &paired,
        &items,
        &items,
        &mut import,
        &mut accept_all,
        &settled,
    );
    assert_eq!(tried, FAULTS.len());
    assert!(
        differences.iter().any(|d| !d.known),
        "an importer that accepts everything was not caught"
    );
    assert_eq!(stale.len(), 1, "{stale:?}");
    assert!(stale[0].contains("items-reversed"), "{stale:?}");

    let mut import_again = |items: Vec<ArchiveItem>| {
        n += 1;
        fresh(&targets.path().join(format!("t{n}")))
            .admin
            .import(&mut items.into_iter().map(Ok))
    };
    let mut import_other = |items: Vec<ArchiveItem>| {
        let other = tempfile::tempdir().unwrap();
        fresh(other.path())
            .admin
            .import(&mut items.into_iter().map(Ok))
    };
    let (differences, stale, _) = run(
        &archives,
        &items,
        &items,
        &mut import_again,
        &mut import_other,
        &agreeing,
    );
    assert!(differences.is_empty(), "{}", report(&differences));
    assert_eq!(stale.len(), 1, "{stale:?}");
}
