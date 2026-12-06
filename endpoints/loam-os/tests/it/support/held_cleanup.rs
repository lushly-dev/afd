//! A run stopped from outside whose worker's last restart is held and then fails (#3409): what
//! the tests of the starts that must wait for it share.

use std::sync::Arc;
use std::time::Duration;

use afd::CommandResult;
use serde_json::{Value, json};

use super::call_as;
use super::fakes::FakeRuntime;
use super::fixture::Seeded;

/// A head whose `validate` step never ends, and one whose steps pass, as the fixture gives them.
const HANGS: &str = "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d";
const PASSES: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";

/// Lets a held stop go when dropped, so a failing test never leaves its worker waiting.
pub(crate) struct LetGo(pub(crate) Arc<FakeRuntime>);

impl Drop for LetGo {
    fn drop(&mut self) {
        self.0.let_the_held_stop_go();
    }
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "held-cleanup", name, input).await
}
/// A run of `HANGS` in `machine` under `network`, hanging; then a `run-stop` of it that takes,
/// with the stop after it (the cancelled worker's own) held and set to fail once let go.
pub(crate) async fn stopped_with_its_cleanup_held(
    seeded: &Seeded,
    machine: &str,
    network: &str,
) -> String {
    let started = call(
        &seeded.host,
        "run-start",
        json!({
            "machine": machine,
            "head": HANGS,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": network, "timeoutSeconds": 600 }],
        }),
    )
    .await;
    assert!(started.success, "{started:?}");
    let run = started.data.unwrap()["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps();
    assert!(seeded.runtime.wait_for_a_hang(Duration::from_secs(10)));
    // The run-stop's own restart goes on; the supervisor's after it is held.
    seeded.runtime.hold_a_later_stop(1);
    let stopping = call(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert!(stopping.success, "{stopping:?}");
    assert!(
        tokio::task::spawn_blocking({
            let runtime = Arc::clone(&seeded.runtime);
            move || runtime.wait_for_the_held_stop(Duration::from_secs(10))
        })
        .await
        .unwrap()
    );
    // Let go, it fails: the run and its machine are to be held.
    seeded.runtime.drop_the_next_stops(1);
    run
}

/// Call `run-start` in `machine` under `network`, and see that it waits while the held stop is
/// held, then answer what it answered once the stop is let go.
pub(crate) async fn start_waits_for_the_held_stop(
    seeded: &Seeded,
    machine: &str,
    network: &str,
) -> CommandResult<Value> {
    let starting = tokio::spawn({
        let host = Arc::clone(&seeded.host);
        let input = json!({
            "machine": machine,
            "head": PASSES,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": network, "timeoutSeconds": 600 }],
        });
        async move { call(&host, "run-start", input).await }
    });
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        !starting.is_finished(),
        "run-start went ahead while a stopped run's cleanup was held"
    );
    seeded.runtime.let_the_held_stop_go();
    starting.await.unwrap()
}
