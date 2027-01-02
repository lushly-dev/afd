//! Step D1's scripted Gmail API half (the specification's 9.2 and 9.3): the
//! four change commands, their operations, resume, cancel and undo, on the
//! scripted Gmail API, where a change is a label change by
//! `messages.batchModify`, and an undo of a trash older than Gmail keeps its
//! trash is `UNDO_NOT_POSSIBLE`.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;
use std::time::Duration;

use afd::{Actor, ActorKind, CommandContext, CommandInterface, CommandRegistry};
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::operate::ChangeOptions;
use loam_mail::provider::gmail::{
    BackoffConfig, GMAIL_MODIFY_SCOPE, GMAIL_READONLY_SCOPE, GmailConnector, GmailCredential,
    GmailEndpoint,
};
use loam_mail::provider::{ProviderError, RouterConnector};
use loam_mail::store::{AccountRow, Policy};
use loam_mail::sync::{Options, sync_account};
use serde_json::{Value, json};
use support::gmail::{
    CLIENT_ID, CLIENT_SECRET, GmailServer, GmailWorld, REFRESH_TOKEN, USER_EMAIL,
};

const DAY: i64 = 24 * 60 * 60 * 1000;

fn raw(from: &str, id: &str) -> Vec<u8> {
    format!(
        "From: {from}\r\nTo: {USER_EMAIL}\r\nSubject: About {id}\r\n\
         Date: Tue, 01 Dec 2026 10:00:00 +0000\r\nMessage-ID: <{id}@example.org>\r\n\
         Content-Type: text/plain\r\n\r\nWords of {id}.\r\n"
    )
    .into_bytes()
}

/// An inbox of four from a list, two of them read and one starred, one of
/// them also under the person's label `Label_1`, and a message already
/// archived.
fn world(world: &mut GmailWorld) {
    world.add_user_label("Label_1", "Receipts");
    world.add_user_label("Label_2", "Later");
    for (number, labels) in [
        (0, &["INBOX", "CATEGORY_UPDATES", "Label_1"][..]),
        (1, &["INBOX", "CATEGORY_UPDATES", "STARRED"][..]),
        (2, &["INBOX", "UNREAD"][..]),
        (3, &["INBOX", "UNREAD"][..]),
        (4, &["CATEGORY_UPDATES"][..]),
    ] {
        let id = format!("m{number}");
        world.add_message(
            &id,
            &format!("t{number}"),
            labels,
            1_764_000_000_000 + number,
            raw("News <news@example.net>", &format!("n{number}")),
        );
    }
}

struct Fixture {
    directory: tempfile::TempDir,
    server: GmailServer,
    engine: Arc<Engine>,
    registry: Arc<CommandRegistry>,
    account: AccountRow,
}

impl Fixture {
    fn new() -> Self {
        Self::with_changes(ChangeOptions::default())
    }

    fn with_changes(change: ChangeOptions) -> Self {
        Self::with(change, GMAIL_MODIFY_SCOPE)
    }

    /// A fixture whose sign-in holds `scope`.
    fn with(change: ChangeOptions, scope: &str) -> Self {
        let directory = tempfile::tempdir().unwrap();
        let server = GmailServer::start();
        world(&mut server.world());
        let credential = GmailCredential {
            client_id: CLIENT_ID.to_string(),
            client_secret: CLIENT_SECRET.to_string(),
            refresh_token: REFRESH_TOKEN.to_string(),
            scope: scope.to_string(),
        };
        let gmail = GmailConnector::new(GmailEndpoint::loopback(server.address), move |_| {
            Ok::<_, ProviderError>(credential.clone())
        })
        .with_backoff(BackoffConfig {
            initial: Duration::from_millis(1),
            ceiling: Duration::from_millis(2),
            max_total: Duration::from_millis(5),
        });
        let router = RouterConnector::new().with("gmail", Arc::new(gmail));
        let engine = Arc::new(
            Engine::new(Some(Home::at(directory.path().join("data"))))
                .with_connector(Arc::new(router))
                .with_sync_options(Options {
                    backoff: Duration::ZERO,
                    ..Options::default()
                })
                .with_change_options(change),
        );
        let account = engine
            .with_store(|store| {
                store.add_account("gmail", USER_EMAIL, 0)?;
                Ok(store.accounts()?.remove(0))
            })
            .unwrap();
        let registry = loam_mail::registry(&engine).unwrap();
        let fixture = Self {
            directory,
            server,
            engine,
            registry,
            account,
        };
        fixture.sync();
        fixture
    }

    fn sync(&self) {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let connector = Arc::clone(self.engine.connector().unwrap());
        runtime
            .block_on(sync_account(
                &self.engine,
                connector.as_ref(),
                &self.account,
                self.engine.sync_options(),
                &afd::SystemClock,
                &|_| {},
            ))
            .unwrap();
    }

    fn execute(&self, name: &str, input: Value, context: CommandContext) -> Value {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(self.registry.execute(name, input, Some(context)));
        serde_json::to_value(&result).unwrap()
    }

    fn person(&self, name: &str, input: Value) -> Value {
        let context = CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human);
        self.execute(name, input, context)
    }

    fn agent(&self, token: &str, name: &str, input: Value) -> Value {
        let context = CommandContext::new()
            .with_interface(CommandInterface::Mcp)
            .with_actor(Actor::new(ActorKind::Agent).with_id(token));
        self.execute(name, input, context)
    }

    fn changed(&self, name: &str, input: Value) -> Value {
        let result = self.person(name, input);
        assert_eq!(result["success"], true, "{result}");
        result["data"].clone()
    }

    fn message(&self, word: &str) -> i64 {
        let found = self.person("mail-search", json!({ "query": word }));
        found["data"]["hits"][0]["message"].as_i64().unwrap()
    }

    fn mailbox(&self, key: &str) -> i64 {
        self.engine
            .with_store(|store| store.mailboxes(self.account.id))
            .unwrap()
            .into_iter()
            .find(|mailbox| mailbox.provider_key == key)
            .unwrap()
            .id
            .0
    }

    /// The labels of message `id` at the scripted server, sorted.
    fn labels(&self, id: &str) -> Vec<String> {
        let mut labels = self.server.world().messages[id].label_ids.clone();
        labels.sort();
        labels
    }

    /// The flags the store shows for the message with subject `subject`, in
    /// each mailbox, by its key.
    fn flags_shown(&self, subject: &str) -> Vec<(String, String)> {
        let database = self.directory.path().join("data").join("mail.sqlite3");
        let connection = rusqlite::Connection::open(database).unwrap();
        let mut statement = connection
            .prepare(
                "SELECT mailbox.provider_key, observation.flags FROM observation
                 JOIN mailbox ON mailbox.id = observation.mailbox_id
                 JOIN envelope ON envelope.message_id = observation.message_id
                 WHERE observation.ended_at IS NULL AND envelope.subject = ?1
                 ORDER BY 1",
            )
            .unwrap();
        statement
            .query_map([subject], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn move_all(&self, from: &str, to: &str) {
        let made = self.person(
            "mail-selection-create",
            json!({ "mailbox": self.mailbox(from) }),
        );
        assert_eq!(made["success"], true, "{made}");
        self.changed(
            "mail-label",
            json!({
                "selection": made["data"]["selection"],
                "expectedCount": made["data"]["count"],
                "mailbox": self.mailbox(to),
            }),
        );
    }

    /// Each current place in the store: its mailbox's key and the message's
    /// subject.
    fn shown(&self) -> Vec<(String, String)> {
        let database = self.directory.path().join("data").join("mail.sqlite3");
        let connection = rusqlite::Connection::open(database).unwrap();
        let mut statement = connection
            .prepare(
                "SELECT mailbox.provider_key, envelope.subject FROM observation
                 JOIN mailbox ON mailbox.id = observation.mailbox_id
                 JOIN envelope ON envelope.message_id = observation.message_id
                 WHERE observation.ended_at IS NULL
                 ORDER BY 1, 2",
            )
            .unwrap();
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    /// What the store shows equals what a pass of sync finds.
    fn shown_as_synced(&self) {
        let before = self.shown();
        self.sync();
        assert_eq!(self.shown(), before, "the store showed what sync finds");
    }

    /// Moves operation `id`'s start, and its end, back by `days`.
    fn age(&self, id: i64, days: i64) {
        self.age_ended(id, days, days);
    }

    /// Moves operation `id`'s start back by `started` days and its end by
    /// `ended`.
    fn age_ended(&self, id: i64, started: i64, ended: i64) {
        let database = self.directory.path().join("data").join("mail.sqlite3");
        let connection = rusqlite::Connection::open(database).unwrap();
        connection
            .execute(
                "UPDATE operation SET started_at = started_at - ?1, created_at = created_at - ?1,
                     ended_at = ended_at - ?3
                 WHERE id = ?2",
                rusqlite::params![started * DAY, id, ended * DAY],
            )
            .unwrap();
    }

    fn resume_to_the_end(&self, id: i64) -> Value {
        for _ in 0..8 {
            let shown = self.person("mail-operation-show", json!({ "operation": id }));
            if shown["data"]["state"] == "done" {
                return shown["data"].clone();
            }
            self.person("mail-operation-resume", json!({ "operation": id }));
        }
        panic!("operation {id} did not finish");
    }
}

fn strings(labels: &[&str]) -> Vec<String> {
    let mut labels: Vec<String> = labels.iter().map(ToString::to_string).collect();
    labels.sort();
    labels
}

#[test]
fn archive_takes_the_inbox_label_off_and_undo_puts_it_back() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let message = fixture.message("n0");
    let archived = fixture.changed("mail-archive", json!({ "messages": [message] }));
    assert_eq!(archived["state"], "done", "{archived}");
    assert_eq!(archived["changed"], 1, "only the inbox's copy: {archived}");
    // The other labels and All Mail are left as they were.
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "Label_1"])
    );
    let modifies = fixture.server.world().modifies.clone();
    assert_eq!(modifies.len(), 1, "{modifies:?}");
    assert_eq!(modifies[0].ids, ["m0"]);
    assert!(modifies[0].add.is_empty(), "{modifies:?}");
    assert_eq!(modifies[0].remove, ["INBOX"]);
    fixture.shown_as_synced();

    let undone = fixture.changed(
        "mail-operation-undo",
        json!({ "operation": archived["operation"] }),
    );
    assert_eq!(undone["state"], "done", "{undone}");
    assert_eq!(undone["changed"], 1, "{undone}");
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    fixture.shown_as_synced();
    assert_eq!(
        fixture.shown(),
        start,
        "undone, the store shows what it did before"
    );
}

#[test]
fn trash_adds_trash_takes_the_inbox_off_and_undo_puts_it_back() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let messages = [fixture.message("n0"), fixture.message("n2")];
    let trashed = fixture.changed("mail-trash", json!({ "messages": messages }));
    assert_eq!(trashed["state"], "done", "{trashed}");
    // One place of each message: its inbox's. Its other labels stay, as
    // Gmail's own trash keeps them, and All Mail is left out of a move.
    assert_eq!(trashed["changed"], 2, "{trashed}");
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "Label_1", "TRASH"])
    );
    assert_eq!(fixture.labels("m2"), strings(&["TRASH", "UNREAD"]));
    let modifies = fixture.server.world().modifies.clone();
    assert_eq!(modifies.len(), 1, "one request for the batch: {modifies:?}");
    assert_eq!(modifies[0].add, ["TRASH"]);
    assert_eq!(modifies[0].remove, ["INBOX"]);
    fixture.shown_as_synced();

    let undone = fixture.changed(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    assert_eq!(undone["changed"], 2, "{undone}");
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    // Still unread, as before.
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    fixture.shown_as_synced();
    assert_eq!(
        fixture.shown(),
        start,
        "undone, the store shows what it did before"
    );
}

#[test]
fn trash_of_mail_outside_the_inbox_moves_one_label_and_keeps_the_rest() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let message = fixture.message("n4");
    let trashed = fixture.changed("mail-trash", json!({ "messages": [message] }));
    assert_eq!(trashed["changed"], 1, "{trashed}");
    assert_eq!(fixture.labels("m4"), strings(&["TRASH"]));
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    assert_eq!(fixture.labels("m4"), strings(&["CATEGORY_UPDATES"]));
    fixture.shown_as_synced();
    assert_eq!(
        fixture.shown(),
        start,
        "undone, the store shows what it did before"
    );
}

#[test]
fn mark_changes_unread_and_starred_and_undo_sets_each_back() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let messages = [fixture.message("n1"), fixture.message("n2")];
    let marked = fixture.changed(
        "mail-mark",
        json!({ "messages": messages, "read": true, "flagged": false }),
    );
    assert_eq!(marked["state"], "done", "{marked}");
    assert_eq!(
        fixture.labels("m1"),
        strings(&["CATEGORY_UPDATES", "INBOX"])
    );
    assert_eq!(fixture.labels("m2"), strings(&["INBOX"]));
    fixture.shown_as_synced();

    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": marked["operation"] }),
    );
    assert_eq!(
        fixture.labels("m1"),
        strings(&["CATEGORY_UPDATES", "INBOX", "STARRED"])
    );
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    fixture.shown_as_synced();
    assert_eq!(
        fixture.shown(),
        start,
        "undone, the store shows what it did before"
    );
}

#[test]
fn label_copies_and_moves_by_labels_and_undo_takes_back_only_its_own() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let later = fixture.mailbox("Label_2");
    let message = fixture.message("n2");
    let copied = fixture.changed(
        "mail-label",
        json!({ "messages": [message], "mailbox": later, "copy": true }),
    );
    assert_eq!(copied["changed"], 1, "{copied}");
    assert_eq!(
        fixture.labels("m2"),
        strings(&["INBOX", "Label_2", "UNREAD"])
    );
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": copied["operation"] }),
    );
    // The copy's label went, and the message stayed in the inbox.
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    fixture.shown_as_synced();
    assert_eq!(
        fixture.shown(),
        start,
        "undone, the store shows what it did before"
    );

    let moved = fixture.changed(
        "mail-label",
        json!({ "messages": [message], "mailbox": later }),
    );
    assert_eq!(moved["changed"], 1, "{moved}");
    assert_eq!(fixture.labels("m2"), strings(&["Label_2", "UNREAD"]));
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": moved["operation"] }),
    );
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    fixture.shown_as_synced();
    assert_eq!(
        fixture.shown(),
        start,
        "undone, the store shows what it did before"
    );
}

#[test]
fn a_copy_into_the_trash_is_refused_and_changes_nothing() {
    let fixture = Fixture::new();
    let trash = fixture.mailbox("TRASH");
    let message = fixture.message("n2");
    let copied = fixture.person(
        "mail-label",
        json!({ "messages": [message], "mailbox": trash, "copy": true }),
    );
    assert_eq!(copied["success"], false, "{copied}");
    assert_eq!(copied["error"]["code"], "INVALID_INPUT", "{copied}");
    assert!(copied["error"]["suggestion"].is_string(), "{copied}");
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    // All Mail is no label: a copy into it adds nothing.
    let all = fixture.mailbox("ALL");
    let copied = fixture.person(
        "mail-label",
        json!({ "messages": [message], "mailbox": all, "copy": true }),
    );
    assert_eq!(copied["error"]["code"], "INVALID_INPUT", "{copied}");
    let message = copied["error"]["message"].as_str().unwrap_or_default();
    assert!(message.contains("All Mail"), "{copied}");
    let suggestion = copied["error"]["suggestion"].as_str().unwrap_or_default();
    assert!(suggestion.contains("mail-archive"), "{copied}");
    assert!(fixture.server.world().modifies.is_empty());
}

#[test]
fn a_change_whose_answer_was_lost_is_found_and_not_made_twice() {
    let fixture = Fixture::new();
    let messages = [fixture.message("n2"), fixture.message("n3")];
    fixture.server.world().lose_modify_answers = 1;
    let first = fixture.person("mail-trash", json!({ "messages": messages }));
    assert_eq!(first["success"], false, "{first}");
    assert_eq!(first["error"]["details"]["state"], "stopped", "{first}");
    let id = first["error"]["details"]["operation"].as_i64().unwrap();
    let done = fixture.resume_to_the_end(id);
    assert_eq!(done["changed"], 2, "{done}");
    // Found by the history, not asked for again.
    assert_eq!(fixture.server.world().modifies.len(), 1);
    assert_eq!(fixture.labels("m2"), strings(&["TRASH", "UNREAD"]));
    assert_eq!(fixture.labels("m3"), strings(&["TRASH", "UNREAD"]));
    fixture.shown_as_synced();
    fixture.changed("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    assert_eq!(fixture.labels("m3"), strings(&["INBOX", "UNREAD"]));
}

#[test]
fn a_mark_whose_answer_was_lost_keeps_the_flags_it_had_before() {
    let fixture = Fixture::new();
    let message = fixture.message("n2");
    fixture.server.world().lose_modify_answers = 1;
    let first = fixture.person("mail-mark", json!({ "messages": [message], "read": true }));
    assert_eq!(first["success"], false, "{first}");
    let id = first["error"]["details"]["operation"].as_i64().unwrap();
    fixture.resume_to_the_end(id);
    assert_eq!(fixture.labels("m2"), strings(&["INBOX"]));
    fixture.changed("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
}

#[test]
fn batches_stop_on_a_lost_answer_are_cancelled_and_resumed() {
    let fixture = Fixture::with_changes(ChangeOptions {
        batch: 1,
        ..ChangeOptions::default()
    });
    let messages: Vec<i64> = (0..4).map(|n| fixture.message(&format!("n{n}"))).collect();
    fixture.server.world().lose_modify_answers = 1;
    let first = fixture.person("mail-archive", json!({ "messages": messages }));
    assert_eq!(first["success"], false, "{first}");
    let id = first["error"]["details"]["operation"].as_i64().unwrap();
    let cancelled = fixture.person("mail-operation-cancel", json!({ "operation": id }));
    assert_eq!(cancelled["success"], true, "{cancelled}");
    let shown = fixture.person("mail-operation-show", json!({ "operation": id }));
    assert_eq!(shown["data"]["state"], "stopped", "{shown}");
    let done = fixture.resume_to_the_end(id);
    assert_eq!(done["changed"], 4, "{done}");
    for id in ["m0", "m1", "m2", "m3"] {
        assert!(!fixture.labels(id).contains(&"INBOX".to_string()), "{id}");
    }
    // One request a batch of one: none made twice.
    assert_eq!(fixture.server.world().modifies.len(), 4);
    fixture.shown_as_synced();
}

#[test]
fn an_agent_within_the_policy_changes_gmail_and_over_it_proposes() {
    let fixture = Fixture::new();
    fixture
        .engine
        .with_store(|store| {
            store
                .set_policy(
                    &Policy {
                        change_per_call: 1,
                        ..Policy::DEFAULT
                    },
                    1,
                )
                .map(|_| ())
        })
        .unwrap();
    let one = fixture.message("n2");
    let within = fixture.agent("a", "mail-archive", json!({ "messages": [one] }));
    assert_eq!(within["success"], true, "{within}");
    assert_eq!(fixture.labels("m2"), strings(&["UNREAD"]));
    let two = [fixture.message("n0"), fixture.message("n1")];
    let over = fixture.agent("a", "mail-archive", json!({ "messages": two }));
    assert_eq!(over["data"]["state"], "proposed", "{over}");
    assert!(fixture.labels("m0").contains(&"INBOX".to_string()));
}

#[test]
fn an_undo_of_a_trash_older_than_gmail_keeps_its_trash_is_not_possible() {
    let fixture = Fixture::new();
    let message = fixture.message("n2");
    let trashed = fixture.changed("mail-trash", json!({ "messages": [message] }));
    let id = trashed["operation"].as_i64().unwrap();
    fixture.age(id, 31);
    let undo = fixture.person("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(undo["success"], false, "{undo}");
    assert_eq!(undo["error"]["code"], "UNDO_NOT_POSSIBLE", "{undo}");
    assert!(undo["error"]["suggestion"].is_string(), "{undo}");
    assert_eq!(fixture.labels("m2"), strings(&["TRASH", "UNREAD"]));

    // Within the 30 days, it is undone; a message Gmail deleted before then
    // is reported missing.
    let messages = [fixture.message("n3"), fixture.message("n1")];
    let trashed = fixture.changed("mail-trash", json!({ "messages": messages }));
    let id = trashed["operation"].as_i64().unwrap();
    fixture.age(id, 29);
    fixture.server.world().delete_message("m3");
    let undone = fixture.changed("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(undone["missing"], 1, "{undone}");
    assert_eq!(
        fixture.labels("m1"),
        strings(&["CATEGORY_UPDATES", "INBOX", "STARRED"])
    );
}

#[test]
fn a_label_the_message_has_already_is_kept_by_a_change_and_its_undo() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let receipts = fixture.mailbox("Label_1");
    let message = fixture.message("n0");
    // A copy onto it changes nothing.
    let copied = fixture.changed(
        "mail-label",
        json!({ "messages": [message], "mailbox": receipts, "copy": true }),
    );
    assert_eq!(copied["changed"], 0, "{copied}");
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": copied["operation"] }),
    );
    assert!(fixture.server.world().modifies.is_empty());
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    // A move onto it takes the inbox off, and its undo puts only that back.
    let moved = fixture.changed(
        "mail-label",
        json!({ "messages": [message], "mailbox": receipts }),
    );
    assert_eq!(moved["changed"], 1, "{moved}");
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "Label_1"])
    );
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": moved["operation"] }),
    );
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    fixture.shown_as_synced();
    assert_eq!(fixture.shown(), start);
}

#[test]
fn a_message_with_no_label_left_is_still_in_all_mail() {
    let fixture = Fixture::new();
    fixture.server.world().add_message(
        "m8",
        "t8",
        &["INBOX"],
        1_764_000_000_008,
        raw("News <news@example.net>", "n8"),
    );
    fixture.sync();
    let start = fixture.shown();
    let message = fixture.message("n8");
    let archived = fixture.changed("mail-archive", json!({ "messages": [message] }));
    assert_eq!(archived["changed"], 1, "{archived}");
    assert!(fixture.labels("m8").is_empty());
    let marked = fixture.changed(
        "mail-mark",
        json!({ "messages": [message], "flagged": true }),
    );
    assert_eq!(marked["changed"], 1, "{marked}");
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": marked["operation"] }),
    );
    let undone = fixture.changed(
        "mail-operation-undo",
        json!({ "operation": archived["operation"] }),
    );
    assert_eq!(undone["changed"], 1, "{undone}");
    assert_eq!(fixture.labels("m8"), strings(&["INBOX"]));
    fixture.shown_as_synced();
    assert_eq!(fixture.shown(), start);
}

#[test]
fn a_trash_named_on_a_label_takes_the_inbox_off_and_its_undo_puts_it_back() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let receipts = fixture.mailbox("Label_1");
    let made = fixture.person("mail-selection-create", json!({ "mailbox": receipts }));
    assert_eq!(made["success"], true, "{made}");
    let trashed = fixture.changed(
        "mail-trash",
        json!({ "selection": made["data"]["selection"], "expectedCount": made["data"]["count"] }),
    );
    assert_eq!(trashed["changed"], 1, "{trashed}");
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "Label_1", "TRASH"])
    );
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    fixture.shown_as_synced();
    assert_eq!(fixture.shown(), start);
}

#[test]
fn a_mark_in_the_trash_still_lets_its_undo_put_the_category_back() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let message = fixture.message("n0");
    let trashed = fixture.changed("mail-trash", json!({ "messages": [message] }));
    fixture.shown_as_synced();
    // The mark shows the message in the trash anew, later than it went there.
    fixture.changed(
        "mail-mark",
        json!({ "messages": [message], "flagged": true }),
    );
    fixture.changed(
        "mail-mark",
        json!({ "messages": [message], "flagged": false }),
    );
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    fixture.shown_as_synced();
    assert_eq!(fixture.shown(), start);
}

#[test]
fn trash_then_all_mail_puts_the_category_back_before_sync() {
    let fixture = Fixture::new();
    let message = fixture.message("n0");
    fixture.changed("mail-trash", json!({ "messages": [message] }));
    fixture.move_all("TRASH", "ALL");

    let shown = fixture.shown();
    assert!(shown.contains(&("ALL".into(), "About n0".into())));
    assert!(shown.contains(&("CATEGORY_UPDATES".into(), "About n0".into())));
    fixture.shown_as_synced();
}

#[test]
fn trash_then_spam_then_the_inbox_puts_the_category_back() {
    let fixture = Fixture::new();
    let message = fixture.message("n0");
    fixture.changed("mail-trash", json!({ "messages": [message] }));
    fixture.shown_as_synced();
    fixture.move_all("TRASH", "SPAM");
    assert!(fixture.labels("m0").contains(&"SPAM".to_string()));
    fixture.shown_as_synced();
    fixture.move_all("SPAM", "INBOX");
    let labels = fixture.labels("m0");
    assert!(
        labels.contains(&"CATEGORY_UPDATES".to_string()),
        "{labels:?}"
    );
    assert!(!labels.contains(&"SPAM".to_string()), "{labels:?}");
    fixture.shown_as_synced();
}

#[test]
fn an_undo_out_of_spam_older_than_gmail_keeps_it_is_not_possible() {
    let fixture = Fixture::new();
    let spam = fixture.mailbox("SPAM");
    let message = fixture.message("n2");
    let moved = fixture.changed(
        "mail-label",
        json!({ "messages": [message], "mailbox": spam }),
    );
    assert_eq!(fixture.labels("m2"), strings(&["SPAM", "UNREAD"]));
    let id = moved["operation"].as_i64().unwrap();
    fixture.age(id, 31);
    let undo = fixture.person("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(undo["error"]["code"], "UNDO_NOT_POSSIBLE", "{undo}");
}

#[test]
fn a_lost_answer_to_an_archives_undo_is_found_in_the_inbox() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let message = fixture.message("n2");
    let archived = fixture.changed("mail-archive", json!({ "messages": [message] }));
    fixture.server.world().lose_modify_answers = 1;
    let undo = fixture.person(
        "mail-operation-undo",
        json!({ "operation": archived["operation"] }),
    );
    assert_eq!(undo["success"], false, "{undo}");
    let id = undo["error"]["details"]["operation"].as_i64().unwrap();
    let done = fixture.resume_to_the_end(id);
    assert_eq!(done["changed"], 1, "{done}");
    // The archive and its undo: the undo was not asked for twice.
    assert_eq!(fixture.server.world().modifies.len(), 2);
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
    assert_eq!(fixture.shown(), start);
}

#[test]
fn a_mark_shows_its_flags_in_every_place_of_the_message() {
    let fixture = Fixture::new();
    let message = fixture.message("n0");
    let marked = fixture.changed(
        "mail-mark",
        json!({ "messages": [message], "flagged": true }),
    );
    assert_eq!(
        marked["changed"], 1,
        "one request for the message: {marked}"
    );
    let shown = fixture.flags_shown("About n0");
    assert_eq!(shown.len(), 4, "{shown:?}");
    assert!(
        shown.iter().all(|(_, flags)| flags.contains("Flagged")),
        "{shown:?}"
    );
    fixture.shown_as_synced();
    assert_eq!(
        fixture.flags_shown("About n0"),
        shown,
        "as a pass finds them"
    );
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": marked["operation"] }),
    );
    assert!(
        fixture
            .flags_shown("About n0")
            .iter()
            .all(|(_, flags)| !flags.contains("Flagged"))
    );
}

#[test]
fn a_mark_made_in_the_trash_is_undone_after_gmails_30_days() {
    let fixture = Fixture::new();
    let message = fixture.message("n2");
    fixture.changed("mail-trash", json!({ "messages": [message] }));
    assert_eq!(fixture.labels("m2"), strings(&["TRASH", "UNREAD"]));
    let trash = fixture.mailbox("TRASH");
    let made = fixture.person("mail-selection-create", json!({ "mailbox": trash }));
    let marked = fixture.changed(
        "mail-mark",
        json!({
            "selection": made["data"]["selection"],
            "expectedCount": made["data"]["count"],
            "read": true,
        }),
    );
    let id = marked["operation"].as_i64().unwrap();
    fixture.age(id, 31);
    let undone = fixture.person("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(undone["success"], true, "{undone}");
    assert_eq!(fixture.labels("m2"), strings(&["TRASH", "UNREAD"]));
}

#[test]
fn the_30_days_count_from_when_the_trash_last_ran() {
    let fixture = Fixture::new();
    let message = fixture.message("n2");
    let trashed = fixture.changed("mail-trash", json!({ "messages": [message] }));
    let id = trashed["operation"].as_i64().unwrap();
    // Begun 31 days ago, and stopped until it was resumed 29 days ago.
    fixture.age_ended(id, 31, 29);
    let undone = fixture.person("mail-operation-undo", json!({ "operation": id }));
    assert_eq!(undone["success"], true, "{undone}");
    assert_eq!(fixture.labels("m2"), strings(&["INBOX", "UNREAD"]));
}

#[test]
fn a_message_deleted_while_its_batch_runs_is_missing_not_changed() {
    let fixture = Fixture::new();
    let start = fixture.shown();
    let messages = [fixture.message("n2"), fixture.message("n3")];
    fixture.server.world().delete_before_modify = Some("m3".to_string());
    let trashed = fixture.changed("mail-trash", json!({ "messages": messages }));
    assert_eq!(trashed["changed"], 1, "{trashed}");
    assert_eq!(trashed["missing"], 1, "{trashed}");
    // The pass after it finds the deleted message gone.
    fixture.sync();
    let undone = fixture.changed(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    assert_eq!(undone["changed"], 1, "{undone}");
    let without: Vec<(String, String)> = start
        .into_iter()
        .filter(|(_, subject)| subject != "About n3")
        .collect();
    fixture.sync();
    assert_eq!(fixture.shown(), without);
}

#[test]
fn sent_mail_trashed_from_the_sent_mailbox_stays_sent_and_comes_back() {
    let fixture = Fixture::new();
    fixture.server.world().add_message(
        "m9",
        "t9",
        &["SENT"],
        1_764_000_000_009,
        raw(USER_EMAIL, "s9"),
    );
    fixture.sync();
    let start = fixture.shown();
    let sent = fixture.mailbox("SENT");
    let made = fixture.person("mail-selection-create", json!({ "mailbox": sent }));
    assert_eq!(made["success"], true, "{made}");
    let trashed = fixture.changed(
        "mail-trash",
        json!({ "selection": made["data"]["selection"], "expectedCount": made["data"]["count"] }),
    );
    assert_eq!(trashed["changed"], 1, "{trashed}");
    assert_eq!(fixture.labels("m9"), strings(&["SENT", "TRASH"]));
    fixture.shown_as_synced();
    fixture.changed(
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
    );
    assert_eq!(fixture.labels("m9"), strings(&["SENT"]));
    fixture.shown_as_synced();
    assert_eq!(fixture.shown(), start);
}

#[test]
fn sent_mail_moved_onto_a_label_it_has_is_unchanged() {
    let fixture = Fixture::new();
    fixture.server.world().add_message(
        "m9",
        "t9",
        &["SENT", "Label_1"],
        1_764_000_000_009,
        raw(USER_EMAIL, "s9"),
    );
    fixture.sync();
    let start = fixture.shown();
    let sent = fixture.mailbox("SENT");
    let made = fixture.person("mail-selection-create", json!({ "mailbox": sent }));
    assert_eq!(made["success"], true, "{made}");
    let moved = fixture.changed(
        "mail-label",
        json!({
            "selection": made["data"]["selection"],
            "expectedCount": made["data"]["count"],
            "mailbox": fixture.mailbox("Label_1"),
        }),
    );
    assert_eq!(moved["changed"], 0, "{moved}");
    assert!(fixture.server.world().modifies.is_empty());
    assert_eq!(fixture.labels("m9"), strings(&["Label_1", "SENT"]));
    assert_eq!(fixture.shown(), start);
}

/// Step D2 (#4235): a Gmail account signed in before phase D, with
/// `gmail.readonly` alone, still syncs, and refuses a change before asking
/// Gmail, suggesting the sign-in that allows it.
#[test]
fn a_read_only_sign_in_refuses_a_change_and_suggests_signing_in_again() {
    let fixture = Fixture::with(ChangeOptions::default(), GMAIL_READONLY_SCOPE);
    let start = fixture.shown();
    let message = fixture.message("n0");
    let archived = fixture.person("mail-archive", json!({ "messages": [message] }));
    assert_refused_as_read_only(&archived);
    assert!(fixture.server.world().modifies.is_empty());
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
    fixture.shown_as_synced();
    assert_eq!(fixture.shown(), start, "nothing changed");
}

/// Step D2 (#4235): a sign-in whose grant Google has taken back to
/// read-only is refused the same way when Gmail answers `403` for the scope.
#[test]
fn a_grant_taken_back_to_read_only_is_refused_as_read_only() {
    let fixture = Fixture::new();
    fixture.server.world().refuse_modify_scope = true;
    let message = fixture.message("n0");
    let archived = fixture.person("mail-archive", json!({ "messages": [message] }));
    assert_refused_as_read_only(&archived);
    assert_eq!(
        fixture.labels("m0"),
        strings(&["CATEGORY_UPDATES", "INBOX", "Label_1"])
    );
}

fn assert_refused_as_read_only(result: &Value) {
    let error = if result["success"] == false {
        &result["error"]
    } else {
        &result["data"]["error"]
    };
    assert_eq!(error["code"], "SIGN_IN_REQUIRED", "{result}");
    let suggestion = error["suggestion"].as_str().unwrap_or_default();
    assert!(suggestion.contains("mail-account-add"), "{result}");
    assert!(suggestion.contains("mail-operation-resume"), "{result}");
}

/// Gmail's history often names a message by its id and thread alone, with
/// no `labelIds` (#4235): a mark is still synced back with its flags, read
/// for the message, not taken as no labels at all.
#[test]
fn a_mark_syncs_back_when_gmails_history_leaves_the_labels_out() {
    let fixture = Fixture::new();
    fixture.server.world().history_without_labels = true;
    let message = fixture.message("n2");
    let marked = fixture.changed(
        "mail-mark",
        json!({ "messages": [message], "flagged": true }),
    );
    assert_eq!(marked["changed"], 1, "{marked}");
    fixture.shown_as_synced();
    let shown = fixture.flags_shown("About n2");
    assert!(shown.iter().any(|(key, _)| key == "INBOX"), "{shown:?}");
    assert!(
        shown.iter().all(|(_, flags)| flags == r#"["\\Flagged"]"#),
        "starred and still unread in every place: {shown:?}"
    );
}

/// A message Gmail's history names without labels, and that is gone when
/// its labels are read (`404`), is gone from the store, not shown read and
/// unstarred (#4235).
#[test]
fn a_message_gone_when_its_history_labels_are_read_is_removed() {
    let fixture = Fixture::new();
    fixture.server.world().history_without_labels = true;
    let message = fixture.message("n1");
    fixture.changed("mail-mark", json!({ "messages": [message], "read": false }));
    // Gone at Gmail before its deletion reaches the history.
    fixture.server.world().messages.remove("m1");
    fixture.sync();
    let shown = fixture.flags_shown("About n1");
    assert!(shown.is_empty(), "{shown:?}");
}

/// Step B7's review: a category leaves spam and the trash out for a change
/// as it does for the sync. A message that went to spam after the
/// selection is not present in its category, and is not confirmed there.
#[test]
fn a_message_gone_to_spam_is_not_present_in_its_category() {
    let fixture = Fixture::new();
    {
        let mut world = fixture.server.world();
        world.add_message(
            "cat1",
            "t_cat1",
            &["INBOX", "CATEGORY_UPDATES"],
            1_700_000_100_000,
            raw("news@example.com", "cat1"),
        );
        world.add_message(
            "cat2",
            "t_cat2",
            &["INBOX", "CATEGORY_UPDATES"],
            1_700_000_101_000,
            raw("news@example.com", "cat2"),
        );
        world.add_labels("cat2", &["SPAM"]);
        world.remove_labels("cat2", &["INBOX"]);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let connector = Arc::clone(fixture.engine.connector().unwrap());
    let ids = vec!["cat1".to_string(), "cat2".to_string()];
    let (present, flagged) = runtime.block_on(async {
        let mut provider = connector.connect(&fixture.account).await.unwrap();
        provider.open_to_change("CATEGORY_UPDATES").await.unwrap();
        let present = provider.present(&ids).await.unwrap();
        let flagged: Vec<String> = provider
            .flags_of(&ids)
            .await
            .unwrap()
            .into_iter()
            .map(|seen| seen.provider_id)
            .collect();
        (present, flagged)
    });
    assert_eq!(present, vec!["cat1".to_string()]);
    assert_eq!(flagged, vec!["cat1".to_string()]);
}
