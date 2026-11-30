//! Step F7c (the app's amendment, 12, point 9): a change by ids that names
//! one `account` acts on that account's copies alone. Two accounts are
//! synced from two scripted IMAP servers; one message of the same bytes is
//! in both inboxes, which the store keeps as one message (the
//! specification's 4.2). Without `account`, an agent's change of it spans
//! the two accounts and is refused (M36); with it, the change acts where
//! the person saw the message and leaves the other account's copy as it
//! was, and its undo puts back only what it changed. A selection without
//! snoozed mail (E9) is `f7c_selection_without_snoozed.rs`'s.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::sync::Arc;
use std::time::Duration;

use afd::{Actor, ActorKind, CommandContext, CommandInterface, CommandRegistry};
use async_trait::async_trait;
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::provider::imap::{Credentials, Endpoint, ICLOUD_NAMES, ImapConnector};
use loam_mail::provider::{Connector, Provider, ProviderError};
use loam_mail::store::{AccountRow, MailboxId};
use loam_mail::sync::sync_account;
use serde_json::{Value, json};
use support::imap::{PASSWORD, Server, USER, World};
use support::synced::mail;

const WORK: &str = "work@example.com";
const PERSONAL: &str = "personal@example.com";

struct Two {
    work: ImapConnector,
    personal: ImapConnector,
}

fn connector(server: &Server) -> ImapConnector {
    ImapConnector::new(
        Endpoint {
            host: "127.0.0.1".to_string(),
            port: server.address.port(),
            tls: false,
        },
        ICLOUD_NAMES,
        |_| {
            Ok(Credentials {
                user: USER.to_string(),
                password: PASSWORD.to_string(),
            })
        },
    )
}

#[async_trait]
impl Connector for Two {
    async fn connect(&self, account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        if account.address == WORK {
            self.work.connect(account).await
        } else {
            self.personal.connect(account).await
        }
    }
}

/// Each account's inbox holds the shared message and one of its own. Cy's
/// message is in work's mailbox "Old" and only in personal's trash.
fn world(world: &mut World, own: &str) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Archive", &["\\Archive"]);
    world.mailbox("Deleted Messages", &["\\Trash"]);
    world.mailbox("Old", &[]);
    world.add("INBOX", mail("Ada <ada@example.org>", "shared", ""), &[]);
    world.add("INBOX", mail("Bea <bea@example.org>", own, ""), &[]);
    let cy = mail("Cy <cy@example.org>", "t1", "");
    if own == "w1" {
        world.add("Old", cy, &[]);
    } else {
        world.add("Deleted Messages", cy, &[]);
    }
}

struct Fixture {
    _directory: tempfile::TempDir,
    servers: (Server, Server),
    engine: Arc<Engine>,
    registry: Arc<CommandRegistry>,
    work: AccountRow,
    personal: AccountRow,
}

impl Fixture {
    fn new() -> Self {
        let work_server = Server::start(true, true);
        let personal_server = Server::start(true, true);
        world(&mut work_server.world(), "w1");
        world(&mut personal_server.world(), "p1");
        let directory = tempfile::tempdir().unwrap();
        let engine = Arc::new(
            Engine::new(Some(Home::at(directory.path().join("data"))))
                .with_connector(Arc::new(Two {
                    work: connector(&work_server),
                    personal: connector(&personal_server),
                }))
                .with_sync_options(loam_mail::sync::Options {
                    backoff: Duration::ZERO,
                    ..loam_mail::sync::Options::default()
                }),
        );
        let (work, personal) = engine
            .with_store(|store| {
                let work = store.add_account("icloud", WORK, 0)?;
                let personal = store.add_account("icloud", PERSONAL, 0)?;
                let accounts = store.accounts()?;
                let find = |id| accounts.iter().find(|row| row.id == id).unwrap().clone();
                Ok((find(work), find(personal)))
            })
            .unwrap();
        let registry = loam_mail::registry(&engine).unwrap();
        let fixture = Self {
            _directory: directory,
            servers: (work_server, personal_server),
            engine,
            registry,
            work,
            personal,
        };
        fixture.sync(&fixture.work);
        fixture.sync(&fixture.personal);
        fixture
    }

    fn sync(&self, account: &AccountRow) {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let connector = Arc::clone(self.engine.connector().unwrap());
        runtime
            .block_on(sync_account(
                &self.engine,
                connector.as_ref(),
                account,
                self.engine.sync_options(),
                &afd::SystemClock,
                &|_| {},
            ))
            .unwrap();
    }

    /// An agent's call over MCP, as Loam's token makes it for the app.
    fn call(&self, name: &str, input: Value) -> Value {
        let context = CommandContext::new()
            .with_interface(CommandInterface::Mcp)
            .with_actor(Actor::new(ActorKind::Agent).with_id("loam"));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(self.registry.execute(name, input, Some(context)));
        serde_json::to_value(&result).unwrap()
    }

    fn ok(&self, name: &str, input: Value) -> Value {
        let result = self.call(name, input);
        assert_eq!(result["success"], true, "{result}");
        result["data"].clone()
    }

    fn refused(&self, name: &str, input: Value) -> Value {
        let result = self.call(name, input);
        assert_eq!(result["success"], false, "{result}");
        result["error"].clone()
    }

    /// The message a search for `words` finds.
    fn message(&self, words: &str) -> i64 {
        let found = self.ok("mail-search", json!({ "query": words }));
        found["hits"][0]["message"].as_i64().unwrap()
    }

    fn mailbox(&self, account: &AccountRow, name: &str) -> MailboxId {
        self.engine
            .with_store(|store| store.mailboxes(account.id))
            .unwrap()
            .into_iter()
            .find(|row| row.name == name)
            .unwrap()
            .id
    }
}

#[test]
fn a_change_by_ids_of_a_message_two_accounts_show_spans_them_without_an_account() {
    let fixture = Fixture::new();
    let shared = fixture.message("shared");
    let error = fixture.refused("mail-archive", json!({ "messages": [shared] }));
    assert_eq!(error["code"], "SELECTION_SPANS_ACCOUNTS", "{error}");
    // Nothing moved at either provider.
    for server in [&fixture.servers.0, &fixture.servers.1] {
        assert_eq!(server.world().subjects("INBOX").len(), 2);
        assert!(server.world().subjects("Archive").is_empty());
    }
}

#[test]
fn a_change_naming_an_account_acts_on_its_copies_alone_and_undoes_them() {
    let fixture = Fixture::new();
    let shared = fixture.message("shared");
    let work = fixture.work.id.0;
    let archived = fixture.ok(
        "mail-archive",
        json!({ "messages": [shared], "account": work }),
    );
    assert_eq!(archived["state"], "done", "{archived}");
    assert_eq!(archived["messages"], 1);
    assert_eq!(archived["changed"], 1);
    assert_eq!(archived["asked"]["account"], work);
    // Work's copy is archived; personal's stays in its inbox.
    assert_eq!(
        fixture.servers.0.world().subjects("Archive"),
        vec!["About shared".to_string()]
    );
    assert_eq!(fixture.servers.1.world().subjects("INBOX").len(), 2);
    assert!(fixture.servers.1.world().subjects("Archive").is_empty());

    let undone = fixture.ok(
        "mail-operation-undo",
        json!({ "operation": archived["operation"] }),
    );
    assert_eq!(undone["state"], "done", "{undone}");
    assert_eq!(undone["undoOf"], archived["operation"]);
    assert!(fixture.servers.0.world().subjects("Archive").is_empty());
    assert_eq!(fixture.servers.0.world().subjects("INBOX").len(), 2);
    assert_eq!(fixture.servers.1.world().subjects("INBOX").len(), 2);
}

#[test]
fn a_mark_naming_an_account_sets_the_flag_on_its_copy_alone() {
    let fixture = Fixture::new();
    let shared = fixture.message("shared");
    let marked = fixture.ok(
        "mail-mark",
        json!({ "messages": [shared], "account": fixture.personal.id.0, "read": true }),
    );
    assert_eq!(marked["state"], "done", "{marked}");
    let seen = |server: &Server| {
        server
            .world()
            .contents("INBOX")
            .into_iter()
            .filter(|(_, flags)| flags.iter().any(|flag| flag == "\\Seen"))
            .count()
    };
    assert_eq!(seen(&fixture.servers.1), 1);
    assert_eq!(seen(&fixture.servers.0), 0);
}

#[test]
fn an_id_the_account_does_not_show_is_left_out_as_a_thread_s_other_message_is() {
    let fixture = Fixture::new();
    let shared = fixture.message("shared");
    let own = fixture.message("w1");
    let personal = fixture.personal.id.0;
    let moved = fixture.ok(
        "mail-label",
        json!({
            "messages": [shared, own],
            "account": personal,
            "mailbox": fixture.mailbox(&fixture.personal, "Archive").0,
        }),
    );
    // Only the shared message is personal's: one message, one place.
    assert_eq!(moved["messages"], 1, "{moved}");
    assert_eq!(moved["places"], 1);
    assert_eq!(
        fixture.servers.1.world().subjects("Archive"),
        vec!["About shared".to_string()]
    );
    assert_eq!(fixture.servers.0.world().subjects("INBOX").len(), 2);
}

#[test]
fn an_account_that_shows_none_of_the_ids_or_does_not_exist_is_refused() {
    let fixture = Fixture::new();
    let own = fixture.message("w1");
    let none = fixture.refused(
        "mail-trash",
        json!({ "messages": [own], "account": fixture.personal.id.0 }),
    );
    assert_eq!(none["code"], "MESSAGE_NOT_FOUND", "{none}");
    let gone = fixture.refused(
        "mail-archive",
        json!({ "messages": [own], "account": 999_999 }),
    );
    assert_eq!(gone["code"], "ACCOUNT_NOT_FOUND", "{gone}");
    // A selection names its account when it is made.
    let selection = fixture.ok(
        "mail-selection-create",
        json!({ "account": fixture.work.id.0, "mailbox": fixture.mailbox(&fixture.work, "INBOX").0 }),
    );
    let mixed = fixture.refused(
        "mail-archive",
        json!({
            "selection": selection["selection"],
            "expectedCount": selection["count"],
            "account": fixture.work.id.0,
        }),
    );
    assert_eq!(mixed["code"], "INVALID_INPUT", "{mixed}");
    for server in [&fixture.servers.0, &fixture.servers.1] {
        assert_eq!(server.world().subjects("INBOX").len(), 2);
    }
}

#[test]
fn an_account_that_shows_an_id_only_in_its_trash_does_not_show_it() {
    let fixture = Fixture::new();
    let cy = fixture.message("t1");
    let refused = fixture.refused(
        "mail-archive",
        json!({ "messages": [cy], "account": fixture.personal.id.0 }),
    );
    assert_eq!(refused["code"], "MESSAGE_NOT_FOUND", "{refused}");
    // Work shows it outside junk and trash, so a change there finds it.
    let moved = fixture.ok(
        "mail-label",
        json!({
            "messages": [cy],
            "account": fixture.work.id.0,
            "mailbox": fixture.mailbox(&fixture.work, "Archive").0,
        }),
    );
    assert_eq!(moved["changed"], 1, "{moved}");
    assert_eq!(
        fixture.servers.1.world().subjects("Deleted Messages").len(),
        1
    );
}

#[test]
fn a_change_in_a_guarded_account_is_a_proposal_that_keeps_its_account() {
    let fixture = Fixture::new();
    let shared = fixture.message("shared");
    fixture
        .engine
        .with_store(|store| {
            store.set_account_policy(
                fixture.work.id,
                loam_mail::store::AccountPolicyOverrides {
                    change_per_call: Some(0),
                    trash_per_call: Some(0),
                    trash_per_day: None,
                    ask_above: None,
                },
                0,
            )
        })
        .unwrap();
    let work = fixture.work.id.0;
    let proposed = fixture.ok(
        "mail-archive",
        json!({ "messages": [shared], "account": work }),
    );
    assert_eq!(proposed["state"], "proposed", "{proposed}");
    assert_eq!(proposed["asked"]["account"], work);
    assert!(fixture.servers.0.world().subjects("Archive").is_empty());
    // The other account keeps the default policy: the same message changes there at once.
    let done = fixture.ok(
        "mail-archive",
        json!({ "messages": [shared], "account": fixture.personal.id.0 }),
    );
    assert_eq!(done["state"], "done", "{done}");
}
