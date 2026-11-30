//! Step F7c (the app's amendment, E9): `mail-selection-create` with
//! `snoozed` divides a mailbox as `mail-thread-list` does, thread for
//! thread. One account on a scripted IMAP server holds four threads in its
//! inbox: one snoozed into the future, one whose snooze has passed, one
//! snoozed and then answered (mail arriving in a thread ends its snooze), and
//! one never snoozed. `{ mailbox, snoozed: false }` holds the mail of the
//! threads `mail-thread-list { mailbox }` lists and `snoozed: true` that of
//! the threads `mail-thread-list { mailbox, snoozed: true }` lists, and a
//! change to "all of these" leaves the snoozed mail where it was.

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use afd::{Actor, ActorKind, CommandContext, CommandInterface, CommandRegistry};
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::provider::imap::{Credentials, Endpoint, ICLOUD_NAMES, ImapConnector};
use loam_mail::store::{AccountRow, Proposer};
use loam_mail::sync::sync_account;
use serde_json::{Value, json};
use support::imap::{PASSWORD, Server, USER};
use support::synced::mail;

const DAY: i64 = 86_400_000;

struct Fixture {
    _directory: tempfile::TempDir,
    server: Server,
    engine: Arc<Engine>,
    registry: Arc<CommandRegistry>,
    account: AccountRow,
}

impl Fixture {
    fn new() -> Self {
        let server = Server::start(true, true);
        {
            let mut world = server.world();
            world.mailbox("INBOX", &[]);
            world.mailbox("Archive", &["\\Archive"]);
            for id in ["ahead", "passed", "answered", "never"] {
                world.add("INBOX", mail("Ada <ada@example.org>", id, ""), &[]);
            }
        }
        let connector = ImapConnector::new(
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
        );
        let directory = tempfile::tempdir().unwrap();
        let engine = Arc::new(
            Engine::new(Some(Home::at(directory.path().join("data"))))
                .with_connector(Arc::new(connector))
                .with_sync_options(loam_mail::sync::Options {
                    backoff: Duration::ZERO,
                    ..loam_mail::sync::Options::default()
                }),
        );
        let account = engine
            .with_store(|store| {
                let id = store.add_account("icloud", "me@example.com", 0)?;
                Ok(store
                    .accounts()?
                    .into_iter()
                    .find(|row| row.id == id)
                    .unwrap())
            })
            .unwrap();
        let registry = loam_mail::registry(&engine).unwrap();
        let fixture = Self {
            _directory: directory,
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

    fn inbox(&self) -> i64 {
        self.engine
            .with_store(|store| store.mailboxes(self.account.id))
            .unwrap()
            .into_iter()
            .find(|row| row.name == "INBOX")
            .unwrap()
            .id
            .0
    }

    /// The thread of the message whose Message-ID starts with `id`.
    fn thread(&self, id: &str) -> i64 {
        let found = self.ok("mail-search", json!({ "query": id }));
        found["hits"][0]["thread"].as_i64().unwrap()
    }

    /// Each message of every thread, by thread.
    fn threads_of_messages(&self, threads: &[i64]) -> BTreeMap<i64, i64> {
        let mut of = BTreeMap::new();
        for thread in threads {
            let opened = self.ok("mail-thread-open", json!({ "thread": thread }));
            for message in opened["messages"].as_array().unwrap() {
                of.insert(message["message"].as_i64().unwrap(), *thread);
            }
        }
        of
    }

    /// The threads `mail-thread-list` lists in the inbox, snoozed or not.
    fn listed(&self, snoozed: bool) -> BTreeSet<i64> {
        let listed = self.ok(
            "mail-thread-list",
            json!({ "mailbox": self.inbox(), "snoozed": snoozed }),
        );
        listed["threads"]
            .as_array()
            .unwrap()
            .iter()
            .map(|thread| thread["thread"].as_i64().unwrap())
            .collect()
    }

    /// The threads of the messages a selection of the inbox holds.
    fn selected(&self, snoozed: bool, of: &BTreeMap<i64, i64>) -> (Value, BTreeSet<i64>) {
        let made = self.ok(
            "mail-selection-create",
            json!({ "account": self.account.id.0, "mailbox": self.inbox(), "snoozed": snoozed }),
        );
        let id = made["selection"].as_i64().unwrap();
        let items = self
            .engine
            .with_store(|store| store.selection_items(id))
            .unwrap();
        let threads = items
            .iter()
            .map(|item| of[&item.message.unwrap()])
            .collect();
        (made, threads)
    }
}

fn now() -> i64 {
    i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis(),
    )
    .unwrap()
}

#[test]
fn a_selection_divides_a_mailbox_as_its_thread_list_does_thread_for_thread() {
    let fixture = Fixture::new();
    let [ahead, passed, answered, never] =
        ["ahead", "passed", "answered", "never"].map(|id| fixture.thread(id));
    let now = now();
    for thread in [ahead, answered] {
        fixture.ok(
            "mail-thread-snooze",
            json!({ "thread": thread, "until": now + DAY }),
        );
    }
    // A snooze whose time has passed, set as the store keeps one.
    let person = Proposer {
        kind: "human".to_string(),
        id: None,
    };
    fixture
        .engine
        .with_store(|store| store.snooze_thread(passed, Some(now - DAY), &person, now - 2 * DAY))
        .unwrap();
    // A reply arrives in a snoozed thread, which ends its snooze.
    fixture.server.world().add(
        "INBOX",
        mail(
            "Bea <bea@example.org>",
            "reply",
            "In-Reply-To: <answered@example.org>\r\n",
        ),
        &[],
    );
    fixture.sync();

    let of = fixture.threads_of_messages(&[ahead, passed, answered, never]);
    assert_eq!(of.len(), 5, "{of:?}");
    let shown = fixture.listed(false);
    assert_eq!(shown, BTreeSet::from([passed, answered, never]));
    let held = fixture.listed(true);
    assert_eq!(held, BTreeSet::from([ahead]));

    let (unsnoozed, threads) = fixture.selected(false, &of);
    assert_eq!(threads, shown, "{unsnoozed}");
    // The answered thread's two messages, and one each of the other two.
    assert_eq!(unsnoozed["count"], 4, "{unsnoozed}");
    let (snoozed, threads) = fixture.selected(true, &of);
    assert_eq!(threads, held, "{snoozed}");
    assert_eq!(snoozed["count"], 1, "{snoozed}");

    // "All of these" leaves the snoozed mail in the inbox.
    let archived = fixture.ok(
        "mail-archive",
        json!({ "selection": unsnoozed["selection"], "expectedCount": 4 }),
    );
    assert_eq!(archived["changed"], 4, "{archived}");
    assert_eq!(
        fixture.server.world().subjects("INBOX"),
        vec!["About ahead".to_string()]
    );
}

#[test]
fn snoozed_narrows_a_query_and_is_never_one_alone() {
    let fixture = Fixture::new();
    let alone = fixture.call("mail-selection-create", json!({ "snoozed": false }));
    assert_eq!(alone["error"]["code"], "INVALID_INPUT", "{alone}");
    let wrong = fixture.call(
        "mail-selection-create",
        json!({ "mailbox": fixture.inbox(), "snoozed": "no" }),
    );
    assert_eq!(wrong["error"]["code"], "VALIDATION_ERROR", "{wrong}");
}
