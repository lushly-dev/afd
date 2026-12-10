//! A compiled plugin that holds a task open, for the hosted exit test (phase 5 specification,
//! section 14 point 6; step 12): `hold-wait` calls the host's clock every 20 milliseconds until
//! `ms` have passed (at most two minutes) or the host refuses the call, as a long job's batches
//! do. A task of it is still working when the test kills the process running it (`TASK_LOST`)
//! or lets its token expire (`TASK_TOKEN_EXPIRED`), which no first-party command does on demand.
//! `hold-whoami` answers what the host told the plugin of its caller (the actor, and whether it
//! counts as a person), so point 8 can see that a gateway's claims of presence give no person.
//!
//! Only in the `testkit` feature, and served only by a workspace that enables `hold`:
//! [`crate::cli::with_test_plugins`] adds it to a binary's catalog in a test build.

use std::time::{Duration, Instant};

use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, Plugin, failure, success};

const MANIFEST: &str = r#"manifest_version = 9
protocol = 1

[plugin]
id = "hold"
title = "Hold"
version = "0.1.0"
description = "A test-only job that holds a task open, calling the host as a long job's batches do."
kind = "compiled"
domains = ["hold"]

[[grants]]
name = "clock"
reason = "Reads the time on every turn, as a batch calls the host."

[[commands]]
name = "hold-wait"
description = "Call the host every 20 milliseconds for `ms` milliseconds, or until it refuses."
effects = ["plugin-state"]
input_schema = { type = "object", properties = { space = { type = "string" }, ms = { type = "integer", minimum = 0, maximum = 120000 } }, additionalProperties = false }
task = "optional"

[[commands]]
name = "hold-whoami"
description = "Answer who the host says the caller is: its actor and whether it counts as a person."
effects = ["inspect"]
input_schema = { type = "object", properties = { space = { type = "string" } }, additionalProperties = false }
"#;

/// The longest hold.
const MAX_MS: u64 = 120_000;

/// The plugin.
pub struct Hold;

impl Plugin for Hold {
    fn manifest(&self) -> &'static str {
        MANIFEST
    }

    fn handle(&self, name: &str, input: Value, cx: &mut Cx) -> Outcome {
        if name == "hold-whoami" {
            let call = cx.call();
            return success(json!({
                "person": call.person,
                "actorKind": call.actor_kind,
                "actorId": call.actor_id,
                "onBehalfOf": call.on_behalf_of,
                "interface": call.interface,
                "personDecision": call.person_decision.is_some(),
                "delegationChain": call.delegation_chain.len(),
            }));
        }
        if name != "hold-wait" {
            return failure("NOT_FOUND", name, "Call hold-wait.");
        }
        let ms = input
            .get("ms")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(MAX_MS);
        let until = Instant::now() + Duration::from_millis(ms);
        let mut turns = 0_u64;
        loop {
            if cx.now_ms().is_err() {
                return failure(
                    "HOLD_STOPPED",
                    "The host refused the next turn.",
                    "Nothing to do.",
                );
            }
            turns += 1;
            if Instant::now() >= until {
                return success(json!({ "turns": turns }));
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
