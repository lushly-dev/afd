//! Each backend held to the store capability register (`store/capabilities.json`, #4547): every
//! capability is asked of the embedded backend and of PostgreSQL, and each answer must be the
//! register's. A backend that gains a method its entry says it lacks, or loses one, fails here
//! until the register says so. `umbel-store`'s own `capability_register` test holds the register
//! to the trait sources. Outside the conformance suite, which is one contract for any backend
//! (D10, D141).

use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

use serde_json::Value;
use umbel_store::admin::StoreAdmin;
use umbel_store::conformance::samples;
use umbel_store::lane::OwnMark;
use umbel_store::memory::{Erase, EraseDryRun, EraseRequest, MemoryStore};
use umbel_store::state::TaskStore;
use umbel_store::{Backend, DocumentStore, Expect, ReaderFilter, SearchIndex, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{PgDocumentStore, PgIndex, PgMemoryStore, PgSpaceAdmin, StateClockMode};

use crate::pair::{EmbeddedState, PgStateEnv, PgTestEnv};

/// The stores one backend is asked through.
struct Asked<'a> {
    tasks: &'a dyn TaskStore,
    admin: &'a dyn StoreAdmin,
    memory: &'a dyn MemoryStore,
    index: &'a dyn SearchIndex,
    documents: &'a dyn DocumentStore,
}

/// Whether a call reached a backend's own method rather than the trait's default, which answers
/// `Invalid(default)`. Any other answer, an error included, is the backend's own.
fn not_default<T>(result: Result<T, StoreError>, default: &str) -> bool {
    !matches!(result, Err(StoreError::Invalid(ref message)) if message == default)
}

const NO_ERASE: &str = "this memory backend does not erase";
const NO_OUTBOX: &str = "this memory backend keeps no erasure outbox";
const NO_INDEXED_DOCS: &str = "indexed_docs is not implemented for this search index";

/// Each message [`not_default`] reads as the trait's default answer is still in `umbel-store`'s
/// sources: reworded there, every probe would read "supports".
#[test]
fn the_default_answers_asked_for_are_the_traits() {
    fn text(dir: &Path, out: &mut String) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                text(&path, out);
            } else if path.extension().is_some_and(|e| e == "rs") {
                out.push_str(&std::fs::read_to_string(&path).unwrap());
            }
        }
    }
    let mut sources = String::new();
    text(
        &Path::new(env!("CARGO_MANIFEST_DIR")).join("../store/src"),
        &mut sources,
    );
    for message in [NO_ERASE, NO_OUTBOX, NO_INDEXED_DOCS] {
        assert!(
            sources.contains(message),
            "umbel-store no longer says {message:?}"
        );
    }
}

fn erase_answer(memory: &dyn MemoryStore) -> bool {
    let now = samples::MEMORY_AT + 1;
    // Malformed requests: a backend's own method refuses them with its own reason.
    let each = [
        not_default(
            memory.erase_targets(&["human:ada".to_owned()], None),
            NO_ERASE,
        ),
        not_default(
            memory.erase(Erase {
                owners: Vec::new(),
                ids: None,
                plan: String::new(),
                request: None,
                at: now,
                trace_id: None,
            }),
            NO_ERASE,
        ),
        not_default(
            memory.erase_request_create(
                EraseRequest {
                    id: String::new(),
                    target: String::new(),
                    plan: String::new(),
                    first: String::new(),
                    at: now,
                    expires_at: now,
                },
                now,
            ),
            NO_ERASE,
        ),
        not_default(
            memory.erase_request("x-00000000000000000000", now),
            NO_ERASE,
        ),
        not_default(
            memory.erase_dry_run_record(EraseDryRun {
                eraser: String::new(),
                target: String::new(),
                plan: String::new(),
                at: now,
                expires_at: now,
            }),
            NO_ERASE,
        ),
        not_default(
            memory.erase_dry_run("human:ada", "human:ben", "p", now, false),
            NO_ERASE,
        ),
        not_default(
            memory.erase_request_void("x-00000000000000000000"),
            NO_ERASE,
        ),
    ];
    assert!(
        each.iter().all(|a| *a == each[0]),
        "the erase methods answer apart: {each:?}"
    );
    each[0]
}

fn outbox_answer(memory: &dyn MemoryStore) -> bool {
    let each = [
        not_default(memory.erasures_after("instance-a", 10), NO_OUTBOX),
        not_default(memory.erasure_swept("instance-a", 0), NO_OUTBOX),
    ];
    assert_eq!(each[0], each[1], "the outbox methods answer apart");
    each[0]
}

/// Whether unmarking a document's own standing records the principal it is given (#3406), when
/// the reader carries another principal that sorts first.
fn unmark_by_answer(documents: &dyn DocumentStore) -> bool {
    let doc = samples::document("notes/owned", &["space"], "body", "tr-doc");
    let hash = doc.content_hash.clone();
    documents.put_document(doc, Expect::Any).expect("put");
    let reader =
        ReaderFilter::tokens(["space", "principal:agent:aaa", "principal:human:zzz"]).unwrap();
    documents
        .mark_document_own(
            OwnMark {
                doc: "notes/owned".to_owned(),
                doc_hash: hash,
                speaker: None,
                by: "human:zzz".to_owned(),
                at: "2026-11-02T10:00:00.000Z".to_owned(),
                assurance: umbel_store::Assurance::terminal(),
                trace_id: Some("tr-mark".to_owned()),
            },
            &reader,
        )
        .expect("mark");
    let rev = documents
        .unmark_document_own_by(
            "notes/owned",
            "2026-11-02T10:01:00.000Z",
            Some("tr-unmark"),
            Some("human:zzz"),
            &reader,
        )
        .expect("unmark");
    let changes = documents.changes(0, 100, &reader, None).expect("changes");
    let change = changes.iter().find(|c| c.rev == rev).expect("the unmark");
    change.principal.as_deref() == Some("human:zzz")
}

/// Every capability's answer from one backend, by the register's id.
fn ask(stores: &Asked<'_>) -> BTreeMap<&'static str, bool> {
    let reader = ReaderFilter::tokens(["space"]).unwrap();
    BTreeMap::from([
        ("tasks.keeps_input", stores.tasks.keeps_input()),
        (
            "admin.memory_change_traces",
            match stores.admin.memory_change_traces(0, 10) {
                Ok(_) => true,
                Err(StoreError::Unsupported(_)) => false,
                Err(other) => panic!("memory_change_traces: {other:?}"),
            },
        ),
        ("memory.erase", erase_answer(stores.memory)),
        ("memory.erasure_outbox", outbox_answer(stores.memory)),
        (
            "index.indexed_docs",
            not_default(stores.index.indexed_docs(&reader), NO_INDEXED_DOCS),
        ),
        (
            "documents.unmark_own_by",
            unmark_by_answer(stores.documents),
        ),
        (
            "keys.epochs",
            match stores.admin.keys() {
                Ok(_) => true,
                Err(StoreError::Unsupported(_)) => false,
                Err(other) => panic!("keys: {other:?}"),
            },
        ),
    ])
}

fn register() -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../store/capabilities.json");
    serde_json::from_str(&std::fs::read_to_string(&path).unwrap())
        .unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// What differs between the register and the answers each backend gave.
fn compare(
    register: &Value,
    answers: &BTreeMap<&str, BTreeMap<&'static str, bool>>,
) -> Vec<String> {
    let mut problems = Vec::new();
    let capabilities = register["capabilities"].as_array().expect("capabilities");
    assert!(!capabilities.is_empty(), "the register names no capability");
    for (backend, asked) in answers {
        for capability in capabilities {
            let id = capability["id"].as_str().expect("id");
            let listed = capability["answers"][*backend]["supports"].as_bool();
            match (listed, asked.get(id)) {
                (Some(listed), Some(&given)) if listed == given => {}
                (Some(listed), Some(&given)) => problems.push(format!(
                    "{backend} answers {given} for {id}, the register {listed}: update \
                     store/capabilities.json (and close or file the issue it names)"
                )),
                (None, _) => {
                    problems.push(format!("the register has no {backend} answer for {id}"))
                }
                (_, None) => problems.push(format!(
                    "{id} is in the register but nothing asks a backend for it: add it to ask()"
                )),
            }
        }
        for id in asked.keys() {
            if !capabilities.iter().any(|c| c["id"] == *id) {
                problems.push(format!(
                    "ask() asks for {id}, which the register does not name"
                ));
            }
        }
    }
    problems
}

#[test]
fn each_backend_answers_as_the_capability_register_says() {
    let mut answers = BTreeMap::new();

    let dir = tempfile::tempdir().unwrap();
    let state = EmbeddedState::open(&dir.path().join("state"));
    let backend = EmbeddedBackend::new(dir.path().join("spaces"), StoreOptions::default());
    let space = backend.open_space("main").expect("embedded space");
    space
        .memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "tea",
                "Ada drinks tea",
            )],
        ))
        .expect("embedded memory");
    answers.insert(
        "embedded",
        ask(&Asked {
            tasks: &state.tasks,
            admin: space.admin.as_ref(),
            memory: space.memory.as_ref(),
            index: space.index.as_ref(),
            documents: space.documents.as_ref(),
        }),
    );

    let pg_state = PgStateEnv::start(StateClockMode::Caller);
    let pg = PgTestEnv::start();
    let cache = tempfile::tempdir().unwrap();
    let ctx = pg.provision_space("main", cache.path());
    let memory = PgMemoryStore::new(ctx.clone());
    memory
        .write(samples::memory_batch(
            samples::MEMORY_AT,
            vec![samples::memory_entry(
                1,
                "human:ada",
                &["space"],
                "tea",
                "Ada drinks tea",
            )],
        ))
        .expect("postgres memory");
    let index = PgIndex::open(ctx.clone(), cache.path(), Duration::from_secs(5)).expect("index");
    answers.insert(
        "postgres",
        ask(&Asked {
            tasks: pg_state.stores.tasks.as_ref(),
            admin: &PgSpaceAdmin::new(ctx.clone()),
            memory: &memory,
            index: &index,
            documents: &PgDocumentStore::new(ctx),
        }),
    );

    let register = register();
    let listed: Vec<&str> = register["backends"]
        .as_array()
        .expect("backends")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert_eq!(listed, answers.keys().copied().collect::<Vec<_>>());
    let problems = compare(&register, &answers);
    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The comparison's own fixture: an answer that differs from the register, a capability nothing
/// asks for and one asked for that the register lacks are each reported.
#[test]
fn the_register_comparison_reports_each_difference() {
    let register = serde_json::json!({
        "backends": ["a"],
        "capabilities": [
            { "id": "x", "answers": { "a": { "supports": true } } },
            { "id": "y", "answers": { "a": { "supports": false, "issue": 1 } } },
        ],
    });
    let clean = BTreeMap::from([("a", BTreeMap::from([("x", true), ("y", false)]))]);
    assert_eq!(compare(&register, &clean), Vec::<String>::new());
    let gained = BTreeMap::from([("a", BTreeMap::from([("x", true), ("y", true)]))]);
    assert_eq!(compare(&register, &gained).len(), 1);
    let drifted = BTreeMap::from([("a", BTreeMap::from([("x", true), ("z", true)]))]);
    assert_eq!(
        compare(&register, &drifted).len(),
        2,
        "{:?}",
        compare(&register, &drifted)
    );
}
