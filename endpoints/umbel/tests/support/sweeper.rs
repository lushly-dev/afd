//! A compiled fixture plugin that sweeps erasures (phase 5 specification, section 8.5), for
//! `host_redaction.rs`: it keeps `proposal` records (and a `note` kind beside them) that cite
//! memory ids in `cites`, and its sweep redacts each proposal citing an erased id. It also probes,
//! under the host's task, the services the sweep must not reach, and records what it was given,
//! so the tests can see it. The memory probe ([`super::memory`]) forgets.
//!
//! The host sweeps only the knowledge plugin's instances, so the fixture's plugin id is
//! `knowledge` ([`Sweeper::new`]); [`Sweeper::impostor`] is the same code under another id, which
//! the host must never sweep.
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use umbel_sdk::umbel_store::{Envelope, Expect, ListQuery};
use umbel_sdk::{Cx, HostError, HostTask, Outcome, Plugin, failure, success};
use umbel_store::conformance::samples;

/// The fixture's manifest under the plugin id `id`: the record grants, and `memory` and
/// `documents` so the sweep can be shown not to reach them.
pub fn manifest(id: &str) -> &'static str {
    super::plugins::leak(MANIFEST.replace("@ID@", id))
}

const MANIFEST: &str = concat!(
    r#"manifest_version = 9
protocol = 1

[plugin]
id = "@ID@"
title = "Sweeper"
version = "0.1.0"
description = "A plugin whose records cite memory, swept when it is erased."
kind = "compiled"
domains = ["sweeper"]

[[grants]]
name = "records"
reason = "Reads its records."

[[grants]]
name = "records_write"
reason = "Writes its records."

[[grants]]
name = "memory"
reason = "Reads memory, which its sweep may not."

[[grants]]
name = "documents"
reason = "Reads documents, which its sweep may not."

[[commands]]
name = "sweeper-put"
description = "Write a record."
effects = ["store-write"]
input_schema = "#,
    "{ type = \"object\", properties = { space = { type = \"string\" }, args = { type = \"object\" } }, additionalProperties = false }",
    r#"
journal = { mode = "digest", keep = ["space"] }

[[commands]]
name = "sweeper-get"
description = "Read a record, and say what host task the call carries."
effects = ["inspect"]
input_schema = "#,
    "{ type = \"object\", properties = { space = { type = \"string\" }, args = { type = \"object\" } }, additionalProperties = false }",
    r#"
journal = { mode = "digest", keep = ["space"] }
"#
);

/// What one sweep was given and what it found.
#[derive(Debug, Clone)]
pub struct Seen {
    pub command: String,
    pub space: Option<String>,
    pub interface: String,
    pub actor_kind: String,
    pub ids: Vec<String>,
    /// The error variant each forbidden service answered: `memory`, `documents`, the `note`
    /// kind's list and put.
    pub refused: Vec<(String, String)>,
    /// The proposal ids the sweep could list.
    pub listed: Vec<String>,
}

/// The fixture, with what its sweeps saw and how many of the next ones fail.
#[derive(Clone)]
pub struct Sweeper {
    pub seen: Arc<Mutex<Vec<Seen>>>,
    pub fail_next: Arc<AtomicU32>,
    manifest: &'static str,
}

impl Sweeper {
    /// The fixture as the knowledge plugin, which the host sweeps.
    pub fn new() -> Self {
        Self::with_id("knowledge")
    }

    /// The same code under the plugin id `sweeper`, which the host never sweeps.
    pub fn impostor() -> Self {
        Self::with_id("sweeper")
    }

    fn with_id(id: &str) -> Self {
        Self {
            seen: Arc::default(),
            fail_next: Arc::default(),
            manifest: manifest(id),
        }
    }

    pub fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

fn kind_of(error: &HostError) -> String {
    match error {
        HostError::NotGranted(_) => "NOT_GRANTED",
        HostError::NotFound(_) => "NOT_FOUND",
        HostError::Invalid(_) => "INVALID",
        HostError::NotProvisioned => "NOT_PROVISIONED",
        _ => "OTHER",
    }
    .to_owned()
}

fn envelope(space: &str, access: &str) -> Envelope {
    let mut envelope = samples::envelope(&[access], "fixture", "2020-01-01T00:00:00.000Z");
    envelope.space = space.to_owned();
    envelope
}

fn cites(body: &Value) -> Vec<String> {
    body.get("cites")
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

impl Plugin for Sweeper {
    fn manifest(&self) -> &'static str {
        self.manifest
    }

    fn handle(&self, name: &str, input: Value, cx: &mut Cx) -> Outcome {
        let args = input.get("args").cloned().unwrap_or(json!({}));
        let space = input
            .get("space")
            .and_then(Value::as_str)
            .unwrap_or("main")
            .to_owned();
        let text = |key: &str| args.get(key).and_then(Value::as_str).unwrap_or_default();
        match name {
            "sweeper-put" => match cx.record_put(
                &space,
                text("kind"),
                text("id"),
                args.get("body").cloned().unwrap_or(json!({})),
                envelope(
                    &space,
                    args.get("access")
                        .and_then(Value::as_str)
                        .unwrap_or("space"),
                ),
                Expect::Any,
            ) {
                Ok(meta) => success(json!({ "rev": meta.rev })),
                Err(error) => failure(&kind_of(&error), &error.to_string(), "See the message."),
            },
            "sweeper-get" => match cx.record_get(&space, text("kind"), text("id")) {
                Ok(found) => success(json!({
                    "body": found.map(|record| record.body),
                    "hostTask": cx.call().host_task.is_some(),
                })),
                Err(error) => failure(&kind_of(&error), &error.to_string(), "See the message."),
            },
            // The sweep is never reached by name: the host answers for an unknown command first.
            other => failure("NOT_FOUND", other, "Call a sweeper command."),
        }
    }

    fn sweeps_erasures(&self) -> bool {
        true
    }

    /// `sweeper-get` reads proposals; `sweeper-put` stands for a command that reads none.
    fn sweep_before(&self, command: &str) -> bool {
        command == "sweeper-get"
    }

    fn erasure_sweep(&self, cx: &mut Cx) -> Outcome {
        let call = cx.call().clone();
        let Some(HostTask::Erasure { ids }) = call.host_task.clone() else {
            return failure("NO_TASK", "called without the host's task", "-");
        };
        let space = call.space.clone().unwrap_or_default();
        let mut refused = Vec::new();
        if let Err(error) = cx.memory_head(&space) {
            refused.push(("memory".to_owned(), kind_of(&error)));
        }
        if let Err(error) = cx.doc_list(&space, &ListQuery::all(10)) {
            refused.push(("documents".to_owned(), kind_of(&error)));
        }
        if let Err(error) = cx.record_list(&space, "note", None, 10) {
            refused.push(("note-list".to_owned(), kind_of(&error)));
        }
        if let Err(error) = cx.record_read(&space, "proposal", "p-1", &[], false) {
            refused.push(("lane-read".to_owned(), kind_of(&error)));
        }
        if let Err(error) = cx.record_put(
            &space,
            "note",
            "n-1",
            json!({}),
            envelope(&space, "space"),
            Expect::Any,
        ) {
            refused.push(("note-put".to_owned(), kind_of(&error)));
        }
        let page = match cx.record_list(&space, "proposal", None, 100) {
            Ok(page) => page,
            Err(error) => return failure(&kind_of(&error), &error.to_string(), "-"),
        };
        let listed: Vec<String> = page.items.iter().map(|record| record.id.clone()).collect();
        let fail = self
            .fail_next
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
            .is_ok();
        self.seen.lock().unwrap().push(Seen {
            command: call.command.clone(),
            space: call.space.clone(),
            interface: call.interface.clone(),
            actor_kind: call.actor_kind.clone(),
            ids: ids.clone(),
            refused,
            listed,
        });
        if fail {
            return failure("SWEEP_FAILED", "the fixture was told to fail", "-");
        }
        let mut redacted = 0_u64;
        for record in page.items {
            if record.body.get("redacted") == Some(&Value::Bool(true))
                || !cites(&record.body).iter().any(|id| ids.contains(id))
            {
                continue;
            }
            let body = json!({ "redacted": true });
            if let Err(error) = cx.record_put(
                &space,
                "proposal",
                &record.id,
                body,
                record.envelope.clone(),
                Expect::Hash(record.content_hash.clone()),
            ) {
                return failure(&kind_of(&error), &error.to_string(), "-");
            }
            redacted += 1;
        }
        success(json!({ "redacted": redacted, "note": "an id must never be logged" }))
    }
}
