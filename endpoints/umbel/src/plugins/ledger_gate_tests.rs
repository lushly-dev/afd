//! The plugin gate keeps each call's record apart, whatever trace ids its callers give (#3416):
//! a caller chooses its own call's trace id, so another caller can send a call under the trace
//! id a running call has (before #3430 an `afd-pipe` pipeline's id also named its steps' trace
//! ids, `<id>-step-<i>`; they are now random). Each keeps its own
//! `changes` range and erasure notice.

use std::sync::Arc;

use afd::{Actor, ActorKind, CommandContext, CommandHandler, CommandResult};
use async_trait::async_trait;
use serde_json::{Value, json};
use tokio::sync::Notify;
use umbel_store::Expect;
use umbel_store::conformance::samples;

use crate::plugins::{CompiledPlugin, PluginCommand, PluginError, Services};

const MANIFEST: &str = r#"manifest_version = 9
protocol = 1

[plugin]
id = "lg"
title = "Ledger probe"
version = "0.1.0"
description = "Writes a document and notes an erasure, waiting when asked."
kind = "compiled"
domains = ["lg"]

[[grants]]
name = "documents"
required = true
reason = "the probe reads documents"

[[grants]]
name = "documents_write"
required = true
reason = "the probe writes documents"

[[commands]]
name = "lg-write"
description = "Write one document and note an erasure."
effects = ["store-write"]
input_schema = { type = "object", properties = { space = { type = "string" }, tag = { type = "string" }, wait = { type = "boolean" } }, required = ["tag"], additionalProperties = false }
"#;

const CONFIG: &str = r#"config_version = 10
default_space = "main"

[spaces.main]
[spaces.main.collections.notes]
root = "spaces/main/notes"

[plugins]
enabled = ["lg"]

[plugins.lg]
source = "compiled:lg"

[plugins.lg.grants.documents_write]
allow = ["main/*"]
"#;

/// The two signals between the waiting call and the test.
#[derive(Default)]
struct Signals {
    /// The waiting call has written and noted.
    written: Notify,
    /// The waiting call may return.
    release: Notify,
    /// The ledger the calls noted in.
    ledger: std::sync::OnceLock<Arc<super::Ledger>>,
}

struct Probe(Arc<Signals>);

struct Write {
    services: Services,
    signals: Arc<Signals>,
}

#[async_trait]
impl CommandHandler for Write {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        let tag = input["tag"].as_str().unwrap_or_default().to_owned();
        let services = self.services.call_command("lg-write", &input, &context);
        let _ = self.signals.ledger.set(Arc::clone(&services.shared.ledger));
        let mut doc = samples::document(&format!("notes/{tag}"), &["space"], &tag, "t");
        doc.space = "main".to_owned();
        doc.envelope.space = "main".to_owned();
        let noted = tag.clone();
        // On a blocking thread, as a compiled plugin's handler runs.
        let put = crate::store::store_blocking(move || {
            let meta = services.svc_doc_put("main", doc, Expect::Any)?;
            // The notice an erase the host performed notes (section 8.4), by the same service.
            services.note_erasure(notice(&noted));
            Ok::<_, super::ServiceError>(meta)
        })
        .await;
        let meta = match put {
            Ok(Ok(meta)) => meta,
            other => {
                return afd::failure(afd::CommandError::new("PUT", format!("{other:?}")));
            }
        };
        if input["wait"] == json!(true) {
            self.signals.written.notify_one();
            self.signals.release.notified().await;
        }
        afd::success(json!({ "rev": meta.rev }))
    }
}

impl CompiledPlugin for Probe {
    fn manifest(&self) -> &str {
        MANIFEST
    }

    fn commands(&self, services: Services) -> Result<Vec<PluginCommand>, PluginError> {
        Ok(vec![PluginCommand::handler(
            "lg-write",
            Write {
                services,
                signals: Arc::clone(&self.0),
            },
        )])
    }
}

/// The erased principal's notice, in its shape, naming `tag` as the eraser.
fn notice(tag: &str) -> Value {
    let digit = if tag == "ada" { "a" } else { "b" };
    json!({
        "erasers": [format!("human:{tag}")],
        "count": 1,
        "request": null,
        "plan": format!("sha256:{}", digit.repeat(64)),
    })
}

fn metadata(result: &CommandResult<Value>) -> Value {
    serde_json::to_value(result.metadata.clone().unwrap_or_default()).unwrap_or_default()
}

#[tokio::test]
async fn two_calls_sharing_a_trace_id_keep_their_own_changes_and_erasure_notices() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("umbel.toml"), CONFIG).unwrap();
    let signals = Arc::new(Signals::default());
    let host = crate::HostBuilder::open(dir.path())
        .unwrap()
        .with_compiled(Probe(Arc::clone(&signals)))
        .seal()
        .unwrap();
    let registry = host.registry();
    let actor = || Actor::new(ActorKind::Agent).with_id("a");
    // Ada's pipeline, run as the MCP server's `afd-pipe` runs one: each step through the registry
    // under the trace id AFD gives it (random and independent since #3430). Its step writes, then
    // waits while Bo's call runs. A caller still chooses its own call's trace id, so Bo sends his
    // under the very id Ada's step runs under.
    let request: afd::PipelineRequest = serde_json::from_value(json!({
        "id": "shared",
        "steps": [{ "command": "lg-write", "input": { "space": "main", "tag": "ada", "wait": true } }],
    }))
    .unwrap();
    let base = host.context(actor());
    let steps = Arc::clone(&registry);
    let step_trace: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
    let seen = Arc::clone(&step_trace);
    let executor: afd::CommandExecutor = Arc::new(move |command, input, step| {
        let registry = Arc::clone(&steps);
        let mut context = base.clone();
        if let Some(trace) = step.get("traceId").and_then(Value::as_str) {
            context.trace_id = Some(trace.to_owned());
            *seen.lock().unwrap() = Some(trace.to_owned());
        }
        Box::pin(async move { registry.execute(&command, input, Some(context)).await })
    });
    let ada = afd::execute_pipeline(&request, &executor, None);
    // Bo's call, under the trace id of Ada's step.
    let bo = async {
        // Bounded, so a pipeline that never reaches its write fails the test instead of hanging.
        let waited = std::time::Duration::from_secs(30);
        if tokio::time::timeout(waited, signals.written.notified())
            .await
            .is_err()
        {
            signals.release.notify_one();
            return None;
        }
        let mut context = host.context(actor());
        context.trace_id = step_trace.lock().unwrap().clone();
        assert!(
            context.trace_id.is_some(),
            "Ada's step ran under a trace id"
        );
        let bo = registry
            .execute(
                "lg-write",
                json!({ "space": "main", "tag": "bo" }),
                Some(context),
            )
            .await;
        signals.release.notify_one();
        Some(bo)
    };
    let (ada, bo) = tokio::join!(ada, bo);
    let bo = bo.unwrap_or_else(|| panic!("Ada's step never wrote: {:?}", ada.steps));
    assert_eq!(ada.steps.len(), 1);
    let ada_step = &ada.steps[0];
    assert!(ada_step.error.is_none(), "{ada_step:?}");
    assert!(bo.success, "{bo:?}");
    let shared_trace = step_trace.lock().unwrap().clone().unwrap();
    let ada_rev = ada_step.data.as_ref().unwrap()["rev"].clone();
    let bo_rev = bo.data.as_ref().unwrap()["rev"].clone();
    assert_ne!(ada_rev, bo_rev);
    // Bo's own result: his revision alone, and his notice alone.
    let bo_meta = metadata(&bo);
    assert_eq!(
        bo_meta["dev.umbel/changes"],
        json!({ "fromRev": bo_rev, "toRev": bo_rev, "count": 1 }),
        "{bo_meta}"
    );
    assert_eq!(
        bo_meta["dev.umbel/authority"]["erasure"],
        notice("bo"),
        "{bo_meta}"
    );
    // Ada's step, as the stream projects it: her revision alone, and her notice alone.
    let events = std::fs::read_to_string(dir.path().join("state/spaces/main/events.jsonl"))
        .unwrap_or_default();
    let events: Vec<Value> = events
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
    let ada_event = events
        .iter()
        .find(|event| {
            event["traceId"] == json!(shared_trace) && event["changes"]["toRev"] == ada_rev
        })
        .unwrap_or_else(|| panic!("no event of Ada's step with her revision: {events:#?}"));
    assert_eq!(
        ada_event["changes"],
        json!({ "fromRev": ada_rev, "toRev": ada_rev, "count": 1 }),
        "{ada_event}"
    );
    assert_eq!(
        ada_event["provenance"]["erasure"],
        notice("ada"),
        "{ada_event}"
    );
    // Both calls released their slots.
    let ledger = signals.ledger.get().expect("a call noted in the ledger");
    assert_eq!(ledger.held(), 0, "a slot was left behind");
}
