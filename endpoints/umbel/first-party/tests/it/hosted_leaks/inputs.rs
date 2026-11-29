//! The read commands the probes cover, and each one's inputs with what bo's first reading of it
//! answers: a success, or, for an input that names something absent or hidden, the exact error.
//! Every command has at least one input that succeeds, so a probe reads something; a refusal
//! of bo's own input would compare nothing.
use serde_json::{Value, json};

use super::{AS_OF, IDEA, MEMORY, PLANTED, PLUGINS};

/// The read commands a probe covers. A served read command not here, or one here no longer
/// served, fails [`super::every_served_read_command_has_a_probe`].
pub(super) const PROBED: [&str; 46] = [
    "afd-detail",
    "afd-discover",
    "afd-docs",
    "afd-help",
    "afd-schema",
    "auth-show",
    "components-brief",
    "components-check",
    "components-list",
    "components-open",
    "components-pattern-list",
    "components-pattern-open",
    "context-bundle",
    "event-list",
    // The test build's `hold` plugin (`src/testkit/hold.rs`): what the host told it of bo.
    "hold-whoami",
    "ideas-ask",
    "ideas-find",
    "ideas-guide",
    "ideas-match",
    "ideas-open",
    "ideas-review-report",
    "ideas-review-show",
    "knowledge-changes",
    "knowledge-describe",
    "knowledge-find",
    "knowledge-list",
    "knowledge-neighbors",
    "knowledge-open",
    "knowledge-outline",
    "knowledge-path",
    "knowledge-proposal-list",
    "knowledge-proposal-show",
    "knowledge-related",
    "knowledge-search",
    "knowledge-stale",
    "memory-list",
    "memory-recall",
    "memory-show",
    "memory-status",
    "plugin-list",
    "plugin-show",
    "skill-list",
    "sources-status",
    "space-list",
    "usage-list",
    "workspace-show",
];

/// One input of a probe, and what bo's first reading of it answers: `None` for a success, or
/// the error code it must answer.
pub(super) type Input = (Value, Option<&'static str>);

/// An input bo's reading of succeeds.
fn read(input: Value) -> Input {
    (input, None)
}

/// An input naming a document bo cannot read: absent before ada writes it, hidden after, and
/// answered as absent both times.
fn hidden_doc(input: Value) -> Input {
    (input, Some("DOCUMENT_NOT_FOUND"))
}

/// The probes of `command`: its inputs, each read before and after ada's writes.
pub(super) fn inputs(command: &str) -> Vec<Input> {
    match command {
        "afd-detail" => vec![
            read(json!({ "command": "knowledge-search" })),
            read(json!({ "command": "memory-recall" })),
        ],
        "afd-discover" => vec![read(json!({ "limit": 500 }))],
        "afd-docs" => vec![
            read(json!({})),
            read(json!({ "command": "knowledge-search" })),
        ],
        "afd-help" => vec![read(json!({})), read(json!({ "format": "full" }))],
        "afd-schema" => vec![read(json!({ "command": "memory-recall" }))],
        "auth-show" | "plugin-list" | "skill-list" | "space-list" | "workspace-show" => {
            vec![read(json!({}))]
        }
        "components-list" | "components-pattern-list" => vec![read(json!({}))],
        "components-brief" => vec![
            read(json!({ "tags": ["example-field"] })),
            read(json!({ "source": "<example-field label=\"Name\"></example-field>" })),
        ],
        "components-check" => vec![read(
            json!({ "source": "<example-field label=\"Name\"></example-field>" }),
        )],
        "components-open" => vec![read(json!({ "tag": "example-field" }))],
        // The example library's patterns (`plugins/components/packs/library/data/example`).
        "components-pattern-open" => vec![
            read(json!({ "pattern": "field" })),
            read(json!({ "pattern": "select" })),
        ],
        "context-bundle" => vec![
            read(
                json!({ "task": format!("rollout canary {PLANTED} {MEMORY}"), "render": "text", "asOf": AS_OF }),
            ),
            read(json!({ "asOf": AS_OF })),
        ],
        "event-list" => vec![
            read(json!({})),
            read(json!({ "space": "alpha", "limit": 2 })),
        ],
        "hold-whoami" => vec![read(json!({})), read(json!({ "space": "alpha" }))],
        "ideas-ask" => vec![read(
            json!({ "question": format!("What about {IDEA} gardens?") }),
        )],
        "ideas-find" => vec![
            read(json!({})),
            read(json!({ "text": IDEA })),
            read(json!({ "total": true })),
        ],
        "ideas-guide" | "ideas-review-report" => vec![read(json!({}))],
        "ideas-review-show" => vec![read(json!({})), read(json!({ "review": "<bo's review>" }))],
        "ideas-match" => vec![read(
            json!({ "statements": [format!("{IDEA} gardens want shade.")] }),
        )],
        "ideas-open" => vec![read(json!({ "id": "<bo's idea>" }))],
        "knowledge-changes" | "knowledge-proposal-list" | "knowledge-stale" => {
            vec![read(json!({}))]
        }
        "knowledge-describe" => vec![
            read(json!({ "doc": "handbook/everyone" })),
            read(json!({ "doc": "handbook/plan" })),
            hidden_doc(json!({ "doc": "handbook/ada-secret" })),
        ],
        "knowledge-find" => vec![
            read(json!({ "doc": "handbook/everyone", "pattern": "rollout" })),
            hidden_doc(json!({ "doc": "handbook/ada-secret", "pattern": PLANTED })),
        ],
        "knowledge-list" => vec![read(json!({})), read(json!({ "prefix": "handbook/every" }))],
        "knowledge-neighbors" | "knowledge-related" => vec![
            read(json!({ "doc": "handbook/everyone" })),
            read(json!({ "doc": "handbook/plan" })),
        ],
        "knowledge-open" => vec![
            read(json!({ "doc": "handbook/everyone" })),
            hidden_doc(json!({ "doc": "handbook/ada-secret" })),
        ],
        "knowledge-outline" => vec![
            read(json!({ "collection": "handbook" })),
            read(json!({ "doc": "handbook/plan" })),
        ],
        "knowledge-path" => vec![
            read(json!({ "from": "handbook/bo", "to": "handbook/plan" })),
            // No path from a document bo cannot read, as from an absent one.
            (
                json!({ "from": "handbook/ada-secret", "to": "handbook/plan" }),
                Some("PATH_NOT_FOUND"),
            ),
        ],
        "knowledge-proposal-show" => vec![read(json!({ "proposal": "<bo's proposal>" }))],
        "knowledge-search" => vec![
            read(json!({ "query": "rollout canary", "format": "detailed", "limit": 50 })),
            read(json!({ "query": PLANTED })),
            read(json!({ "query": "roll*", "format": "detailed" })),
            read(json!({ "query": "Ada secret" })),
        ],
        "memory-list" => vec![read(json!({ "limit": 50 }))],
        "memory-recall" => vec![
            read(json!({ "query": MEMORY, "format": "detailed" })),
            read(json!({ "query": "rollout canary", "format": "detailed" })),
        ],
        "memory-show" => vec![read(json!({ "id": "<bo's record>" }))],
        "memory-status" => vec![read(json!({}))],
        "plugin-show" => PLUGINS
            .iter()
            .map(|p| read(json!({ "plugin": p })))
            .collect(),
        "sources-status" => vec![
            read(json!({})),
            read(json!({ "space": "alpha", "collection": "handbook" })),
        ],
        // bo's own records grow with each of bo's calls, so the probe reads another's and a
        // window that holds none; `own_usage_only` checks the rest.
        "usage-list" => vec![
            read(json!({ "principal": "human:idp/ada" })),
            read(json!({ "until": "2001-01-01T00:00:00Z" })),
        ],
        _ => vec![],
    }
}

/// Whether `answer` (a JSON-RPC answer) is what `expect` says: a success for `None`, the error
/// code for `Some`. The message for a failure, if not.
pub(super) fn unexpected(answer: &Value, expect: Option<&str>) -> Option<String> {
    let result = &answer["result"]["structuredContent"];
    let alike = match expect {
        None => result["success"] == json!(true),
        Some(code) => result["success"] == json!(false) && result["error"]["code"] == json!(code),
    };
    (!alike).then(|| {
        format!(
            "expected {}, answered {}",
            expect.unwrap_or("success"),
            result["error"]["code"].as_str().unwrap_or("success")
        )
    })
}
