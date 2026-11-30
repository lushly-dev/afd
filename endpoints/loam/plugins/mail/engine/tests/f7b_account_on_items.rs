//! Step F7b (the app's amendment, E6): an account on each listed message,
//! and the sender's address beside its name in a list and a search. Two
//! accounts are synced from two scripted IMAP servers, each holding one
//! message of the same bytes, which the store keeps as one message (the
//! specification's 4.2) shown by both. `message_item` (`mail-thread-open`,
//! `mail-message-list`, `mail-story-open`) and `mail-search`'s hits give
//! `account`; `mail-thread-list`'s threads give `lastSenderAddress` and
//! `mail-search`'s hits `senderAddress`, labelled as content as the names
//! beside them are (12.1).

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
use support::synced::{assert_labelled, mail};

const WORK: &str = "work@example.com";
const PERSONAL: &str = "personal@example.com";
/// A sender with a display name.
const ADA: &str = "ada@example.org";
/// A sender with none: the header names the address alone.
const BARE: &str = "bare@example.org";
const BEA: &str = "bea@example.org";
const NEWS: &str = "news@example.net";
/// The first sender of a thread of two, and the one who replied.
const DEE: &str = "dee@example.org";
const EVE: &str = "eve@example.org";
/// The sender of a message both accounts hold, personal's only in its trash.
const CY: &str = "cy@example.org";
/// The sender of a message both accounts hold, personal's in a mailbox a
/// test removes at the provider.
const GIL: &str = "gil@example.org";

/// Words from the messages, which only a part labelled as content holds.
const FROM_MESSAGES: &[&str] = &[
    "Ada", "Bea", "Dee", "Eve", "ada@", "bare@", "bea@", "news@", "dee@", "eve@", "cy@", "gil@",
    "About",
];

/// An issue of the news list.
fn news(id: &str) -> Vec<u8> {
    format!(
        "From: News <{NEWS}>\r\nMessage-ID: <{id}@example.org>\r\nSubject: Issue {id}\r\n\
         List-Id: News <news.example.net>\r\nContent-Type: text/plain\r\n\r\nNews of {id}.\r\n"
    )
    .into_bytes()
}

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

struct Fixture {
    _directory: tempfile::TempDir,
    servers: (Server, Server),
    engine: Arc<Engine>,
    registry: Arc<CommandRegistry>,
    work: AccountRow,
    personal: AccountRow,
}

/// Work's inbox: Ada, a sender with no display name, the news list's five
/// issues, the shared issue, Dee's message and Eve's reply to it, Cy's and
/// Gil's. Personal's: Bea and the shared issue in its inbox, Cy's in its
/// trash and Gil's in a mailbox of its own.
fn work_world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    // Uid 1, which a test expunges.
    world.add("INBOX", mail(&format!("Ada <{ADA}>"), "w1", ""), &[]);
    world.add("INBOX", mail(BARE, "w2", ""), &[]);
    for number in 0..5 {
        world.add("INBOX", news(&format!("n{number}")), &[]);
    }
    world.add("INBOX", news("shared"), &[]);
    world.add(
        "INBOX",
        mail(
            &format!("Dee <{DEE}>"),
            "q1",
            "Date: Mon, 2 Mar 2026 10:00:00 +0000\r\n",
        ),
        &[],
    );
    world.add(
        "INBOX",
        mail(
            &format!("Eve <{EVE}>"),
            "q2",
            "Date: Mon, 2 Mar 2026 11:00:00 +0000\r\nIn-Reply-To: <q1@example.org>\r\n",
        ),
        &[],
    );
    world.add("INBOX", mail(CY, "t1", ""), &[]);
    world.add("INBOX", mail(GIL, "g1", ""), &[]);
}

fn personal_world(world: &mut World) {
    world.mailbox("INBOX", &[]);
    world.mailbox("Deleted Messages", &["\\Trash"]);
    world.mailbox("Old", &[]);
    world.add("INBOX", mail(&format!("Bea <{BEA}>"), "p1", ""), &[]);
    world.add("INBOX", news("shared"), &[]);
    world.add("Deleted Messages", mail(CY, "t1", ""), &[]);
    world.add("Old", mail(GIL, "g1", ""), &[]);
}

impl Fixture {
    fn new() -> Self {
        let work_server = Server::start(true, true);
        let personal_server = Server::start(true, true);
        work_world(&mut work_server.world());
        personal_world(&mut personal_server.world());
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
        // Personal is added first, so the shared message's lowest account
        // is not simply the first one synced.
        let (work, personal) = engine
            .with_store(|store| {
                let personal = store.add_account("icloud", PERSONAL, 0)?;
                let work = store.add_account("icloud", WORK, 0)?;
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

    /// An agent's call over MCP, which succeeds with everything from mail
    /// labelled.
    fn ok(&self, name: &str, input: Value) -> Value {
        let context = CommandContext::new()
            .with_interface(CommandInterface::Mcp)
            .with_actor(Actor::new(ActorKind::Agent).with_id("a"));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let result = runtime.block_on(self.registry.execute(name, input, Some(context)));
        let result = serde_json::to_value(&result).unwrap();
        assert_eq!(result["success"], true, "{result}");
        assert_labelled(&result, FROM_MESSAGES);
        result["data"].clone()
    }

    fn inbox(&self, account: &AccountRow) -> MailboxId {
        self.engine
            .with_store(|store| store.mailboxes(account.id))
            .unwrap()
            .into_iter()
            .find(|row| row.name == "INBOX")
            .unwrap()
            .id
    }

    fn work_id(&self) -> i64 {
        self.work.id.0
    }

    fn personal_id(&self) -> i64 {
        self.personal.id.0
    }

    /// The one hit of a search for `words`.
    fn hit(&self, words: &str) -> Value {
        let found = self.ok("mail-search", json!({ "query": words }));
        let hits = found["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1, "{found}");
        hits[0].clone()
    }
}

/// The thread of a mailbox's list whose last sender is `address`.
fn thread_from<'a>(threads: &'a [Value], address: &str) -> &'a Value {
    threads
        .iter()
        .find(|thread| thread["content"]["lastSenderAddress"] == address)
        .unwrap_or_else(|| panic!("no thread from {address}: {threads:?}"))
}

#[test]
fn a_thread_list_gives_the_last_sender_s_address_beside_the_name() {
    let fixture = Fixture::new();
    let listed = fixture.ok(
        "mail-thread-list",
        json!({ "mailbox": fixture.inbox(&fixture.work).0 }),
    );
    let threads = listed["threads"].as_array().unwrap();
    let ada = thread_from(threads, ADA);
    assert_eq!(ada["content"]["lastSender"], "Ada");
    assert_eq!(ada["content"]["trust"], "content");
    // With no display name, both name the address, as `lastSender` did.
    let bare = thread_from(threads, BARE);
    assert_eq!(bare["content"]["lastSender"], BARE);
    // The fields a caller had are all still there.
    for field in [
        "thread",
        "snoozedUntil",
        "lastDate",
        "shown",
        "unread",
        "messages",
        "attachments",
    ] {
        assert!(ada.get(field).is_some(), "{field} missing: {ada}");
    }

    let personal = fixture.ok(
        "mail-thread-list",
        json!({ "mailbox": fixture.inbox(&fixture.personal).0 }),
    );
    let bea = thread_from(personal["threads"].as_array().unwrap(), BEA);
    assert_eq!(bea["content"]["lastSender"], "Bea");
    // The news list's thread of one issue, which both inboxes show.
    let shared = thread_from(personal["threads"].as_array().unwrap(), NEWS);
    assert_eq!(shared["content"]["lastSender"], "News");
}

#[test]
fn a_thread_s_messages_each_give_their_account() {
    let fixture = Fixture::new();
    let threads = |account: &AccountRow| {
        fixture.ok(
            "mail-thread-list",
            json!({ "mailbox": fixture.inbox(account).0 }),
        )["threads"]
            .as_array()
            .unwrap()
            .clone()
    };
    let opened = |thread: &Value| {
        let opened = fixture.ok("mail-thread-open", json!({ "thread": thread["thread"] }));
        opened["messages"].as_array().unwrap().clone()
    };
    let work = threads(&fixture.work);
    let ada = opened(thread_from(&work, ADA));
    assert_eq!(ada[0]["account"], fixture.work_id());
    assert_eq!(ada[0]["content"]["sender"]["address"], ADA);
    let bare = opened(thread_from(&work, BARE));
    assert_eq!(bare[0]["account"], fixture.work_id());
    assert_eq!(
        bare[0]["content"]["sender"],
        json!({ "name": "", "address": BARE })
    );
    let personal = threads(&fixture.personal);
    let bea = opened(thread_from(&personal, BEA));
    assert_eq!(bea[0]["account"], fixture.personal_id());

    // The issue both accounts hold is one message, given the lower account.
    let shared = opened(thread_from(&personal, NEWS));
    assert_eq!(shared.len(), 1);
    let lower = fixture.work_id().min(fixture.personal_id());
    assert_eq!(lower, fixture.personal_id());
    assert_eq!(shared[0]["account"], lower);
    let in_work = opened(
        work.iter()
            .find(|thread| thread["thread"] == thread_from(&personal, NEWS)["thread"])
            .unwrap(),
    );
    assert_eq!(in_work[0]["message"], shared[0]["message"]);
    assert_eq!(in_work[0]["account"], lower);
}

#[test]
fn a_search_hit_gives_its_account_and_the_sender_s_address() {
    let fixture = Fixture::new();
    let ada = fixture.hit("w1");
    assert_eq!(ada["account"], fixture.work_id());
    assert_eq!(
        (&ada["content"]["sender"], &ada["content"]["senderAddress"]),
        (&json!("Ada"), &json!(ADA))
    );
    let bare = fixture.hit("w2");
    assert_eq!(bare["account"], fixture.work_id());
    assert_eq!(
        (
            &bare["content"]["sender"],
            &bare["content"]["senderAddress"]
        ),
        (&json!(BARE), &json!(BARE))
    );
    let bea = fixture.hit("p1");
    assert_eq!(bea["account"], fixture.personal_id());
    assert_eq!(bea["content"]["senderAddress"], BEA);
    let shared = fixture.hit("shared");
    assert_eq!(shared["account"], fixture.personal_id());
    assert_eq!(shared["content"]["senderAddress"], NEWS);
    for field in ["message", "thread", "date"] {
        assert!(ada.get(field).is_some(), "{field} missing: {ada}");
    }
}

#[test]
fn a_class_s_list_and_a_story_s_messages_give_each_one_s_account() {
    let fixture = Fixture::new();
    let mut seen = Vec::new();
    for class in ["known", "unknown", "bulk", "blocked"] {
        let listed = fixture.ok("mail-message-list", json!({ "class": class }));
        for item in listed["messages"].as_array().unwrap() {
            seen.push((
                item["content"]["sender"]["address"]
                    .as_str()
                    .unwrap()
                    .to_string(),
                item["account"].clone(),
            ));
        }
    }
    let account_of = |address: &str| {
        seen.iter()
            .filter(|(from, _)| from == address)
            .map(|(_, account)| account.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(account_of(ADA), vec![json!(fixture.work_id())], "{seen:?}");
    assert_eq!(account_of(BARE), vec![json!(fixture.work_id())]);
    assert_eq!(account_of(BEA), vec![json!(fixture.personal_id())]);

    let story = fixture
        .engine
        .with_store(|store| store.list_story("news.example.net"))
        .unwrap()
        .unwrap();
    let opened = fixture.ok("mail-story-open", json!({ "story": story }));
    let members = opened["messages"].as_array().unwrap();
    assert_eq!(members.len(), 6, "{opened}");
    for member in members {
        let expected = if member["content"]["subject"] == "Issue shared" {
            fixture.personal_id()
        } else {
            fixture.work_id()
        };
        assert_eq!(member["account"], expected, "{member}");
    }
}

#[test]
fn a_message_no_mailbox_shows_now_has_no_account() {
    let fixture = Fixture::new();
    let work = fixture.ok(
        "mail-thread-list",
        json!({ "mailbox": fixture.inbox(&fixture.work).0 }),
    );
    let thread = thread_from(work["threads"].as_array().unwrap(), ADA)["thread"].clone();
    fixture.servers.0.world().expunge("INBOX", 1);
    fixture.sync(&fixture.work);
    let opened = fixture.ok("mail-thread-open", json!({ "thread": thread }));
    let messages = opened["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1, "{opened}");
    assert_eq!(messages[0]["account"], Value::Null);
    let hit = fixture.hit("w1");
    assert_eq!(hit["account"], Value::Null);
    assert_eq!(hit["content"]["senderAddress"], ADA);
}

#[test]
fn a_thread_s_last_sender_is_its_newest_message_s_in_both_lists() {
    let fixture = Fixture::new();
    let inbox = fixture.inbox(&fixture.work).0;
    let listed = fixture.ok("mail-thread-list", json!({ "mailbox": inbox }));
    let thread = thread_from(listed["threads"].as_array().unwrap(), EVE);
    assert_eq!(thread["messages"], 2, "{thread}");
    assert_eq!(thread["content"]["lastSender"], "Eve");
    let id = thread["thread"].clone();

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let until = i64::try_from(now).unwrap() + 86_400_000;
    fixture.ok(
        "mail-thread-snooze",
        json!({ "thread": id, "until": until }),
    );
    let snoozed = fixture.ok(
        "mail-thread-list",
        json!({ "mailbox": inbox, "snoozed": true }),
    );
    let threads = snoozed["threads"].as_array().unwrap();
    assert_eq!(threads.len(), 1, "{snoozed}");
    assert_eq!(threads[0]["thread"], id);
    assert_eq!(
        (
            &threads[0]["content"]["lastSender"],
            &threads[0]["content"]["lastSenderAddress"]
        ),
        (&json!("Eve"), &json!(EVE))
    );
}

#[test]
fn a_message_in_one_account_s_trash_is_given_the_account_that_shows_it_elsewhere() {
    let fixture = Fixture::new();
    // Personal is the lower account, and shows Cy's message only in its trash.
    assert!(fixture.personal_id() < fixture.work_id());
    let hit = fixture.hit("t1");
    assert_eq!(hit["account"], fixture.work_id(), "{hit}");
    let thread = fixture.ok("mail-thread-open", json!({ "thread": hit["thread"] }));
    assert_eq!(thread["messages"][0]["account"], fixture.work_id());
    let unknown = fixture.ok("mail-message-list", json!({ "class": "unknown" }));
    let cy = unknown["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["content"]["sender"]["address"] == CY)
        .unwrap_or_else(|| panic!("Cy's message is unknown mail: {unknown}"))
        .clone();
    assert_eq!(cy["account"], fixture.work_id());
}

#[test]
fn a_selection_s_sample_gives_each_message_s_account() {
    let fixture = Fixture::new();
    let made = fixture.ok(
        "mail-selection-create",
        json!({
            "account": fixture.work_id(),
            "mailbox": fixture.inbox(&fixture.work).0,
        }),
    );
    let sample = made["sample"].as_array().unwrap();
    let mut accounts = Vec::new();
    for item in sample {
        // The shared issue and Gil's are in personal's inbox and mailbox
        // too, and personal is the lower account.
        let shared = item["content"]["subject"] == "Issue shared"
            || item["content"]["sender"]["address"] == GIL;
        let expected = if shared {
            fixture.personal_id()
        } else {
            fixture.work_id()
        };
        assert_eq!(item["account"], expected, "{item}");
        accounts.push(expected);
    }
    // The newest five hold mail of each account, so the sample shows that
    // an item's account is not simply the selection's.
    assert!(accounts.contains(&fixture.work_id()), "{made}");
    assert!(accounts.contains(&fixture.personal_id()), "{made}");
}

#[test]
fn a_mailbox_the_provider_no_longer_lists_no_longer_gives_its_account() {
    let fixture = Fixture::new();
    let hit = fixture.hit("g1");
    assert_eq!(hit["account"], fixture.personal_id(), "{hit}");
    fixture.servers.1.world().remove_mailbox("Old");
    fixture.sync(&fixture.personal);
    let hit = fixture.hit("g1");
    assert_eq!(hit["account"], fixture.work_id(), "{hit}");
    let thread = fixture.ok("mail-thread-open", json!({ "thread": hit["thread"] }));
    assert_eq!(thread["messages"][0]["account"], fixture.work_id());
}
