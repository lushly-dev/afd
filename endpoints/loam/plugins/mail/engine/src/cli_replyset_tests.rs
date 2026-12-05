//! The terminal's `mail-replyset-part-send` (step F7j, the app's amendment,
//! E2; its re-checks): the set is read at the revision the engine's
//! `mail-replyset-part-preview` showed, so a set that changed after the
//! preview is refused, never shown at its newer revision and sent; and a
//! running server from before the part send, which does not know that
//! preview, is refused before anything is asked.

#![allow(clippy::unwrap_used)]

use std::sync::Mutex;

use afd::{CommandError, CommandResult};
use async_trait::async_trait;
use serde_json::{Value, json};

use crate::cli::{DraftSendPrep, Runner};
use crate::cli_replyset::prepare_replyset_part_send;
use crate::replysets::{PART_PREVIEW, SHOW};

/// A runner whose preview shows revision 5 of set 7, and whose set has
/// moved on to revision 6 by the time it is read: a read at 5 is refused as
/// stale, a read at no revision gives revision 6.
#[derive(Default)]
struct MovedOn {
    calls: Mutex<Vec<(String, Value)>>,
}

#[async_trait]
impl Runner for MovedOn {
    async fn run(
        &self,
        name: &str,
        input: Value,
        _terminal: bool,
        _approval: Option<String>,
    ) -> CommandResult<Value> {
        self.calls
            .lock()
            .unwrap()
            .push((name.to_string(), input.clone()));
        if name == PART_PREVIEW {
            // As this version answers: a part preview's rows carry the ids
            // of the replies it read.
            return afd::success(json!({
                "replyset": { "id": 7, "revision": 5, "replies": [{ "reply": 2 }] }
            }));
        }
        if input.get("revision") == Some(&json!(5)) {
            return afd::failure(CommandError::new(
                "PREVIEW_CHANGED",
                "reply set 7 changed since revision 5",
            ));
        }
        afd::success(json!({
            "replyset": { "id": 7, "revision": 6, "state": "open", "replies": [] }
        }))
    }
}

#[test]
fn a_part_send_without_a_revision_reads_the_set_at_the_revision_its_preview_showed() {
    let runner = MovedOn::default();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut input = json!({ "replyset": 7, "replies": [2] });
    let mut err = Vec::new();
    let prep = prepare_replyset_part_send(&mut input, &runner, &runtime, &mut err).unwrap();
    let DraftSendPrep::Reject(error) = &prep else {
        panic!("the set moved on after its preview, so nothing is asked");
    };
    assert_eq!(error.code, "PREVIEW_CHANGED");
    // Re-check finding 42: read again by the part preview, not the whole set's.
    assert_eq!(
        error.suggestion.as_deref(),
        Some(crate::replysets::PART_PREVIEW_AGAIN)
    );
    let calls = runner.calls.lock().unwrap();
    assert_eq!(
        *calls,
        [
            (
                PART_PREVIEW.to_string(),
                json!({ "replyset": 7, "replies": [2] })
            ),
            (SHOW.to_string(), json!({ "replyset": 7, "revision": 5 })),
        ]
    );
}

/// A set of three unsent replies, 1, 2 and 3, as `mail-replyset-show` gives
/// it at revision 5.
fn three_replies() -> Value {
    let reply = |id: i64, to: &str| {
        json!({
            "reply": id,
            "state": "open",
            "message": 10 + id,
            "content": {
                "recipient": { "address": to, "name": null },
                "subject": "Re: About it",
                "text": format!("Words for {to}."),
            },
        })
    };
    json!({
        "replyset": {
            "id": 7,
            "revision": 5,
            "state": "open",
            "account": { "id": 1, "address": "person@example.com" },
            "content": { "sharedText": "" },
            "replies": [
                reply(1, "ada@example.com"),
                reply(2, "bea@example.org"),
                reply(3, "cy@example.net"),
            ],
        }
    })
}

/// A runner that answers a preview as `preview` says and a read of the set
/// with [`three_replies`], keeping every call.
struct Engine {
    preview: fn() -> CommandResult<Value>,
    calls: Mutex<Vec<String>>,
}

impl Engine {
    fn answering(preview: fn() -> CommandResult<Value>) -> Self {
        Self {
            preview,
            calls: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait]
impl Runner for Engine {
    async fn run(
        &self,
        name: &str,
        _input: Value,
        _terminal: bool,
        _approval: Option<String>,
    ) -> CommandResult<Value> {
        self.calls.lock().unwrap().push(name.to_string());
        if name == PART_PREVIEW {
            return (self.preview)();
        }
        afd::success(three_replies())
    }
}

/// The send of reply 2 of set 7 prepared against `runner`.
fn prepared(runner: &Engine) -> DraftSendPrep {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut input = json!({ "replyset": 7, "replies": [2] });
    let mut err = Vec::new();
    prepare_replyset_part_send(&mut input, runner, &runtime, &mut err).unwrap()
}

/// What a running server from before the part send answers a call of
/// `name`: the registry's own answer for a command it does not have.
async fn from_before_part_sends(name: &str) -> CommandResult<Value> {
    afd::CommandRegistry::new()
        .execute(name, json!({}), None)
        .await
}

/// Fix pass 6: a new terminal forwarding to a running server from before the
/// part send. That server does not know `mail-replyset-part-preview`, so the
/// terminal says so and refuses before the set is read or anything is asked.
#[test]
fn a_server_from_before_part_sends_is_refused_before_asking() {
    struct Old {
        calls: Mutex<Vec<String>>,
    }
    #[async_trait]
    impl Runner for Old {
        async fn run(
            &self,
            name: &str,
            _input: Value,
            _terminal: bool,
            _approval: Option<String>,
        ) -> CommandResult<Value> {
            self.calls.lock().unwrap().push(name.to_string());
            if name == PART_PREVIEW {
                return from_before_part_sends(name).await;
            }
            afd::success(three_replies())
        }
    }
    let runner = Old {
        calls: Mutex::new(Vec::new()),
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut input = json!({ "replyset": 7, "revision": 5, "replies": [2] });
    let mut err = Vec::new();
    let prep = prepare_replyset_part_send(&mut input, &runner, &runtime, &mut err).unwrap();
    let DraftSendPrep::Reject(error) = prep else {
        panic!("a server without the part preview is refused before asking");
    };
    assert_eq!(error.code, "COMMAND_NOT_FOUND");
    assert!(error.message.contains(PART_PREVIEW), "{}", error.message);
    assert!(
        error
            .suggestion
            .as_deref()
            .is_some_and(|suggestion| suggestion.contains("Restart `loam-mail serve`")),
        "{error:?}"
    );
    assert_eq!(*runner.calls.lock().unwrap(), [PART_PREVIEW.to_string()]);
}

/// A preview from this version, too large for Loam's ceiling, echoes the
/// list it read, so the terminal shows the named reply and asks.
#[test]
fn an_oversized_part_preview_that_echoes_its_list_is_still_shown() {
    let runner =
        Engine::answering(|| afd::failure(crate::replysets::part_preview_too_large(Some(&[2]))));
    let prep = prepared(&runner);
    let DraftSendPrep::Ready(lines) = prep else {
        panic!("an oversized part preview of this version is shown at the terminal");
    };
    let shown = lines.join("\n");
    assert!(shown.contains("bea@example.org"), "{shown}");
    assert!(!shown.contains("ada@example.com"), "{shown}");
    assert_eq!(
        *runner.calls.lock().unwrap(),
        [PART_PREVIEW.to_string(), SHOW.to_string()]
    );
}
