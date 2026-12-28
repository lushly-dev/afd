//! Each backend held to the store capability register (`store/capabilities.json`, #4547): every
//! capability is asked of the embedded backend and of PostgreSQL, and each answer must be the
//! register's. A backend that gains a method its entry says it lacks, or loses one, fails here
//! until the register says so. `umbel-store`'s own `capability_register` test holds the register
//! to the trait sources. Outside the conformance suite, which is one contract for any backend
//! (D10, D141).

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;
use umbel_store::admin::StoreAdmin;
use umbel_store::conformance::samples;
use umbel_store::memory::MemoryStore;
use umbel_store::state::TaskStore;
use umbel_store::{Backend, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{PgMemoryStore, PgSpaceAdmin, StateClockMode};

use crate::pair::{EmbeddedState, PgStateEnv, PgTestEnv};

/// The stores one backend is asked through.
struct Asked<'a> {
    tasks: &'a dyn TaskStore,
    admin: &'a dyn StoreAdmin,
}

/// Every optional capability's answer from one backend, by the register's id.
fn ask(stores: &Asked<'_>) -> BTreeMap<&'static str, bool> {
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
        }),
    );

    let pg_state = PgStateEnv::start(StateClockMode::Caller);
    let pg = PgTestEnv::start_exempt();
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
    answers.insert(
        "postgres",
        ask(&Asked {
            tasks: pg_state.stores.tasks.as_ref(),
            admin: &PgSpaceAdmin::new(ctx),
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
