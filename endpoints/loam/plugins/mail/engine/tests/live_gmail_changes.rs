//! Step D2's run against a real Gmail account (#4235): the four change
//! commands (the specification's 9.2) and the undo of each (9.3), made by
//! the person at Gmail, on a few messages under a label the owner chose,
//! timed. Ignored: it changes the owner's mailbox, so it runs only when the
//! owner runs it. It signs in itself, asking for `gmail.modify` through the
//! browser, and keeps the sign-in in memory alone: never in a file, the
//! keychain, an environment variable or its output.
//!
//! **What it changes.** Only the messages under one label the owner names
//! (`LOAM_MAIL_LIVE_LABEL_FILE`, a file holding the label's name as Gmail
//! shows it), one of the person's own labels, which must hold between 1 and
//! 20 messages, none of them in the trash or spam. In turn it marks them read and
//! starred and undoes that; adds the inbox label and undoes that; moves them
//! to the inbox, archives them from there, and undoes both; adds the inbox
//! label again, trashes them from the inbox, and undoes both. Each step is
//! checked against a pass of sync, and the run ends by checking that the
//! messages have every label they had at its start, read from Gmail by
//! id, and the same flags. While the
//! messages are in the inbox, for a few seconds, a device may show them
//! there.
//!
//! **What it checks of Gmail** beside the engine: that Gmail keeps the
//! person's own labels on a message it trashes (the specification's 9.2,
//! "One place of each message"): a trashed message must still carry the
//! run's label, read from Gmail by id.
//!
//! **When a step fails**, the run makes no new change: it finishes each
//! operation it made that is not undone yet, newest first, and undoes it,
//! then fails, printing each operation's id and how its undo went. What it
//! could not put back is put back by hand in Gmail: the messages are in the
//! inbox, All Mail or the trash.
//!
//! **What it reads.** The run's messages alone, wherever they are: under the
//! run's label, in the inbox, in the trash and in All Mail, headers only
//! (`format=metadata`; no message is fetched whole). The label is checked
//! and its messages counted, by id, before any is read, and the run's
//! messages are fixed then: mail that arrives under the label later is left
//! alone. The inbox, the trash and All Mail are not listed: a message is
//! looked for in them by its id. The headers, addresses and subjects among
//! them, are kept
//! in the run's data directory, which must be empty or new at the start;
//! delete it after the run.
//!
//! It prints the sign-in's address in the browser to open, and otherwise
//! prints and writes counts, ids and times only: no address, subject, label
//! name or text.
//!
//! ```text
//! LOAM_MAIL_LIVE_ADDRESS_FILE=... LOAM_MAIL_LIVE_LABEL_FILE=... \
//! LOAM_MAIL_GMAIL_CLIENT=~/.config/loam-mail/gmail-client.json \
//! LOAM_MAIL_LIVE_DIR=/tmp/live-gmail-d2 \
//! LOAM_MAIL_LIVE_OUT=live-gmail-d2.results.json \
//!   cargo test --release --test live_gmail_changes -- --ignored --nocapture
//! ```

#![allow(clippy::expect_used, clippy::unwrap_used)]

mod support;

use std::collections::{BTreeSet, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use afd::{ActorKind, CommandContext, CommandInterface, CommandRegistry, SystemClock};
use async_trait::async_trait;
use loam_mail::engine::Engine;
use loam_mail::home::Home;
use loam_mail::parts::Structure;
use loam_mail::provider::gmail::{
    GMAIL_MODIFY_SCOPE, GmailConnector, GmailCredential, GmailEndpoint, OAuthClientConfig,
    run_loopback_sign_in,
};
use loam_mail::provider::{
    Connector, Copied, Fetched, FlagsSeen, Listing, NextId, Opened, OpenedToChange, PartFetched,
    Provider, ProviderError, RemoteMailbox, Returned, Since,
};
use loam_mail::store::{AccountRow, HeaderSeen};
use loam_mail::sync::{Options, sync_account};
use serde_json::{Value, json};

/// The most messages the run's label may hold.
const MOST: usize = 20;

/// Gmail's own keys of the mailboxes the run's messages pass through.
const INBOX: &str = "INBOX";
const TRASH: &str = "TRASH";
const ALL: &str = "ALL";

/// What every connection of the run shares: the run's label, once found,
/// and the ids of the messages under it.
#[derive(Default)]
struct Scope {
    /// The run label's key (`Label_...`), found by its name.
    key: Option<String>,
    /// The ids of the run's messages, as the first listing of the run's
    /// label found them: fixed for the run, so that mail that arrives under
    /// the label later is neither read nor changed.
    ids: BTreeSet<String>,
    /// Each of the run's messages with every label it had at the start.
    labels: Vec<(String, Vec<String>)>,
}

/// A provider that shows the run's label, the inbox, the trash and All
/// Mail, each holding only the run's messages, and reads headers alone.
/// Every change is passed on.
struct Scoped {
    inner: Box<dyn Provider>,
    /// The run label's name, as the owner wrote it.
    label: String,
    scope: Arc<Mutex<Scope>>,
    /// The mailbox open now, by key.
    open: Option<String>,
}

impl Scoped {
    fn is_run(&self) -> bool {
        let scope = self.scope.lock().unwrap();
        scope.key.is_some() && scope.key == self.open
    }

    /// The run's messages in the open mailbox, by id, asked of Gmail one by
    /// one rather than listed.
    async fn held(&mut self) -> Result<Vec<String>, ProviderError> {
        let ids: Vec<String> = self.scope.lock().unwrap().ids.iter().cloned().collect();
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut held = self.inner.present(&ids).await?;
        held.sort();
        Ok(held)
    }
}

#[async_trait]
impl Provider for Scoped {
    async fn mailboxes(&mut self) -> Result<Vec<RemoteMailbox>, ProviderError> {
        let all = self.inner.mailboxes().await?;
        let named: Vec<&RemoteMailbox> = all
            .iter()
            .filter(|mailbox| mailbox.name == self.label)
            .collect();
        assert_eq!(named.len(), 1, "exactly one label has the run's name");
        let key = named[0].key.clone();
        // Checked before anything under it is listed or read.
        assert!(
            key.starts_with("Label_"),
            "the run's label is one of the person's own labels"
        );
        // The run's messages are fixed before a pass looks for them
        // anywhere, whichever mailbox it opens first, and checked before a
        // message is read: ids only, then each one's labels.
        if self.scope.lock().unwrap().key.is_none() {
            self.inner.open(&key).await?;
            let listing = self.inner.list().await?;
            assert!(
                !listing.ids.is_empty() && listing.ids.len() <= MOST,
                "the run's label holds {} messages: it must hold 1 to {MOST}",
                listing.ids.len()
            );
            let labels = self.inner.labels_of(&listing.ids).await?;
            assert!(
                labels.len() == listing.ids.len()
                    && labels
                        .iter()
                        .all(|(_, labels)| !labels.iter().any(|l| l == "TRASH" || l == "SPAM")),
                "the run's label holds 1 to {MOST} messages, none of them in the trash or spam"
            );
            let mut scope = self.scope.lock().unwrap();
            scope.ids.extend(listing.ids);
            scope.labels = labels;
            scope.key = Some(key.clone());
        }
        Ok(all
            .into_iter()
            .filter(|mailbox| {
                mailbox.key == key || [INBOX, TRASH, ALL].contains(&mailbox.key.as_str())
            })
            .collect())
    }
    async fn open(&mut self, mailbox: &str) -> Result<Opened, ProviderError> {
        self.open = Some(mailbox.to_string());
        self.inner.open(mailbox).await
    }
    async fn list(&mut self) -> Result<Listing, ProviderError> {
        if self.is_run() {
            let mut listing = self.inner.list().await?;
            let scope = self.scope.lock().unwrap();
            listing.ids.retain(|id| scope.ids.contains(id));
            return Ok(listing);
        }
        // Any other mailbox is never listed: All Mail is the whole account.
        // Its cursor is never used, since its changes are always too old.
        Ok(Listing {
            ids: self.held().await?,
            cursor: "scoped".to_string(),
        })
    }
    async fn returned(&mut self) -> Result<Returned, ProviderError> {
        let listing = self.list().await?;
        let held = u64::try_from(listing.ids.len()).unwrap();
        Ok(Returned {
            ids: listing.ids,
            held_when_opened: held,
        })
    }
    async fn changes(&mut self, cursor: &str) -> Result<Since, ProviderError> {
        // Every mailbox is listed again each pass: the run's label by ids
        // alone, kept to the run's, and the rest by the run's ids. Its
        // history is not read, since Gmail's history can name mail that came
        // later, whose labels would then be read.
        let _ = cursor;
        Ok(Since::TooOld)
    }
    async fn flags(&mut self) -> Result<Vec<FlagsSeen>, ProviderError> {
        self.inner.flags().await
    }
    async fn flags_for(
        &mut self,
        shown: &HashSet<String>,
    ) -> Result<Vec<FlagsSeen>, ProviderError> {
        self.inner.flags_for(shown).await
    }
    fn supports_parts(&self) -> bool {
        self.inner.supports_parts()
    }
    fn header_batch_size(&self, default: usize) -> usize {
        self.inner.header_batch_size(default)
    }
    async fn headers(&mut self, ids: &[String]) -> Result<Vec<HeaderSeen>, ProviderError> {
        self.inner.headers(ids).await
    }
    async fn headers_with_held(
        &mut self,
        ids: &[String],
        already_held: &HashSet<String>,
    ) -> Result<Vec<HeaderSeen>, ProviderError> {
        self.inner.headers_with_held(ids, already_held).await
    }
    async fn messages(&mut self, _ids: &[String]) -> Result<Vec<Fetched>, ProviderError> {
        // No body: sync takes nothing returned as "not now".
        Ok(Vec::new())
    }
    async fn structure(&mut self, _id: &str) -> Result<Option<Structure>, ProviderError> {
        Ok(None)
    }
    async fn parts(
        &mut self,
        _id: &str,
        _places: &[String],
    ) -> Result<Vec<PartFetched>, ProviderError> {
        Ok(Vec::new())
    }
    async fn open_to_change(&mut self, mailbox: &str) -> Result<OpenedToChange, ProviderError> {
        self.open = Some(mailbox.to_string());
        self.inner.open_to_change(mailbox).await
    }
    async fn next_id(&mut self, mailbox: &str) -> Result<NextId, ProviderError> {
        self.inner.next_id(mailbox).await
    }
    fn keeps_ids(&self) -> bool {
        self.inner.keeps_ids()
    }
    async fn labels_of(
        &mut self,
        ids: &[String],
    ) -> Result<Vec<(String, Vec<String>)>, ProviderError> {
        self.inner.labels_of(ids).await
    }
    async fn present(&mut self, ids: &[String]) -> Result<Vec<String>, ProviderError> {
        self.inner.present(ids).await
    }
    async fn ids_from(&mut self, from: &str) -> Result<Vec<String>, ProviderError> {
        self.inner.ids_from(from).await
    }
    async fn flags_of(&mut self, ids: &[String]) -> Result<Vec<FlagsSeen>, ProviderError> {
        self.inner.flags_of(ids).await
    }
    async fn copy(&mut self, ids: &[String], to: &str) -> Result<Copied, ProviderError> {
        self.inner.copy(ids, to).await
    }
    fn moves(&self) -> bool {
        self.inner.moves()
    }
    async fn move_to(&mut self, ids: &[String], to: &str) -> Result<Copied, ProviderError> {
        self.inner.move_to(ids, to).await
    }
    async fn set_flags(
        &mut self,
        ids: &[String],
        flags: &[&str],
        on: bool,
    ) -> Result<(), ProviderError> {
        self.inner.set_flags(ids, flags, on).await
    }
    async fn remove(&mut self, ids: &[String]) -> Result<(), ProviderError> {
        self.inner.remove(ids).await
    }
    async fn close(&mut self) {
        self.inner.close().await;
    }
}

struct Live {
    gmail: GmailConnector,
    label: String,
    scope: Arc<Mutex<Scope>>,
}

impl Live {
    fn new(endpoint: GmailEndpoint, credential: GmailCredential, label: String) -> Self {
        Self {
            gmail: GmailConnector::new(endpoint, move |_| Ok(credential.clone()))
                .reading_headers_only(),
            label,
            scope: Arc::default(),
        }
    }
}

#[async_trait]
impl Connector for Live {
    async fn connect(&self, account: &AccountRow) -> Result<Box<dyn Provider>, ProviderError> {
        let inner = self.gmail.connect(account).await?;
        Ok(Box::new(Scoped {
            inner,
            label: self.label.clone(),
            scope: Arc::clone(&self.scope),
            open: None,
        }))
    }
}

fn read_secret(variable: &str) -> String {
    let path = std::env::var(variable).unwrap_or_else(|_| panic!("{variable} names a file"));
    std::fs::read_to_string(path)
        .expect("the file can be read")
        .trim()
        .to_string()
}

/// Where each message is and with which flags: (the mailbox, as `run` for
/// the run's label or else its role, message, flags), in order. No name
/// and no text.
type Places = Vec<(String, i64, String)>;

struct Run {
    engine: Arc<Engine>,
    registry: Arc<CommandRegistry>,
    account: AccountRow,
    scope: Arc<Mutex<Scope>>,
    database: std::path::PathBuf,
    runtime: tokio::runtime::Runtime,
    steps: Vec<Value>,
    /// The operations made and not undone yet, oldest first, each with the
    /// undo of it that stopped part-way, if one did.
    open: Vec<(i64, Option<i64>)>,
}

impl Run {
    /// A pass of sync, which must reach every mailbox; its seconds.
    fn sync(&self) -> f64 {
        let connector = Arc::clone(self.engine.connector().unwrap());
        let started = Instant::now();
        let report = self
            .runtime
            .block_on(sync_account(
                &self.engine,
                connector.as_ref(),
                &self.account,
                self.engine.sync_options(),
                &SystemClock,
                &|_| {},
            ))
            .expect("a pass completes");
        let failed = report
            .mailboxes
            .iter()
            .filter(|mailbox| mailbox.error.is_some())
            .count();
        assert_eq!(failed, 0, "a pass failed in {failed} mailboxes");
        started.elapsed().as_secs_f64()
    }

    fn run_key(&self) -> String {
        self.scope.lock().unwrap().key.clone().unwrap()
    }

    /// Each of the run's messages with every label it has now at Gmail,
    /// read by id.
    fn labels(&self) -> Vec<(String, Vec<String>)> {
        let ids: Vec<String> = self.scope.lock().unwrap().ids.iter().cloned().collect();
        let connector = Arc::clone(self.engine.connector().unwrap());
        self.runtime.block_on(async {
            let mut provider = connector.connect(&self.account).await.unwrap();
            let labels = provider.labels_of(&ids).await.unwrap();
            provider.close().await;
            labels
        })
    }

    /// Where the store shows the messages `messages`.
    fn places(&self, messages: &[i64]) -> Places {
        let run = self.run_key();
        let connection = rusqlite::Connection::open(&self.database).unwrap();
        let mut statement = connection
            .prepare(
                "SELECT mailbox.role, mailbox.provider_key, observation.message_id,
                        observation.flags
                 FROM observation JOIN mailbox ON mailbox.id = observation.mailbox_id
                 WHERE observation.ended_at IS NULL",
            )
            .unwrap();
        let wanted: BTreeSet<i64> = messages.iter().copied().collect();
        let mut places: Places = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                ))
            })
            .unwrap()
            .map(Result::unwrap)
            .filter(|(_, _, message, _)| wanted.contains(message))
            .map(|(role, key, message, flags)| {
                let at = if key == run { "run".to_string() } else { role };
                (at, message, flags)
            })
            .collect();
        places.sort();
        places
    }

    /// The person's call of `name`: its whole result.
    fn call(&self, name: &str, input: Value) -> Value {
        let context = CommandContext::new()
            .with_interface(CommandInterface::Cli)
            .with_actor(ActorKind::Human);
        let result = self
            .runtime
            .block_on(self.registry.execute(name, input, Some(context)));
        serde_json::to_value(&result).unwrap()
    }

    /// Resumes operation `id` until it is done, a few times at most.
    fn finish(&self, id: &Value) -> Value {
        let mut shown = Value::Null;
        for _ in 0..8 {
            shown = self.call("mail-operation-show", json!({ "operation": id }));
            if shown["data"]["state"] == "done" {
                break;
            }
            self.call("mail-operation-resume", json!({ "operation": id }));
        }
        shown
    }

    /// Finishes and undoes, newest first, each operation the run made and
    /// did not undo; prints how each went.
    fn put_back(&mut self) {
        while let Some((id, stopped_undo)) = self.open.pop() {
            let outcome = if let Some(undo) = stopped_undo {
                // Its undo began: finishing that undo puts it back.
                self.finish(&json!(undo))
            } else {
                self.finish(&json!(id));
                let outcome = self.call("mail-operation-undo", json!({ "operation": id }));
                let started = outcome["data"]["operation"]
                    .as_i64()
                    .or_else(|| outcome["error"]["details"]["operation"].as_i64());
                if let Some(undo) = started
                    && (outcome["success"] != true || outcome["data"]["state"] != "done")
                {
                    self.finish(&json!(undo))
                } else {
                    outcome
                }
            };
            eprintln!(
                "{}",
                json!({
                    "putBack": id,
                    "success": outcome["success"],
                    "code": outcome["error"]["code"],
                    "state": outcome["data"]["state"],
                    "changed": outcome["data"]["changed"],
                    "missing": outcome["data"]["missing"],
                })
            );
        }
    }

    /// The person's call of `name`, which must succeed; its data.
    fn person(&self, name: &str, input: Value) -> Value {
        let result = self.call(name, input);
        assert_eq!(
            result["success"], true,
            "{name} failed: {}",
            result["error"]
        );
        result["data"].clone()
    }

    /// Runs `name` and checks that the store shows what a pass of sync then
    /// finds, and that `expect` holds of the places; records the step.
    fn step(
        &mut self,
        label: &str,
        name: &str,
        input: Value,
        messages: &[i64],
        expect: impl Fn(&Places) -> bool,
    ) -> Value {
        let undoing = input["operation"].as_i64();
        let started = Instant::now();
        let result = self.call(name, input);
        let seconds = started.elapsed().as_secs_f64();
        let data = result["data"].clone();
        // An operation that failed part-way names itself in its failure's
        // details: it is put back as one that ran.
        let made = data["operation"]
            .as_i64()
            .or_else(|| result["error"]["details"]["operation"].as_i64());
        let done = result["success"] == true && data["state"] == "done";
        if let Some(id) = made {
            match undoing {
                Some(undone) if done => self.open.retain(|(open, _)| *open != undone),
                Some(undone) => {
                    for open in &mut self.open {
                        if open.0 == undone {
                            open.1 = Some(id);
                        }
                    }
                }
                None => self.open.push((id, None)),
            }
            eprintln!("{label}: operation {id}");
        }
        assert_eq!(
            result["success"], true,
            "{label}: failed, {}",
            result["error"]["code"]
        );
        assert_eq!(data["state"], "done", "{label}: {}", data["state"]);
        let shown = self.places(messages);
        let pass = self.sync();
        let synced = self.places(messages);
        assert!(
            shown == synced,
            "{label}: the store did not show what sync finds"
        );
        assert!(
            expect(&synced),
            "{label}: the messages are not where expected"
        );
        let record = json!({
            "step": label,
            "command": name,
            "seconds": seconds,
            "changed": data["changed"],
            "unchanged": data["unchanged"],
            "missing": data["missing"],
            "ignored": data["ignored"],
            "passSeconds": pass,
        });
        eprintln!("{record}");
        self.steps.push(record);
        data
    }
}

/// Whether every one of `messages` has a place in `at` (`run`, or a role).
fn every(places: &Places, messages: &[i64], at: &str) -> bool {
    messages
        .iter()
        .all(|message| places.iter().any(|(a, m, _)| a == at && m == message))
}

/// Whether none of `messages` has a place in `at`.
fn none(places: &Places, messages: &[i64], at: &str) -> bool {
    !places
        .iter()
        .any(|(a, m, _)| a == at && messages.contains(m))
}

/// The run's sign-in: a new one, through the browser, for `gmail.modify`.
fn sign_in() -> GmailCredential {
    let client_path =
        std::env::var("LOAM_MAIL_GMAIL_CLIENT").expect("LOAM_MAIL_GMAIL_CLIENT names a file");
    let client = OAuthClientConfig::from_google_file(std::path::Path::new(&client_path))
        .expect("the OAuth client file can be read");
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    // No login hint: the address stays out of the printed URL.
    let credential = runtime
        .block_on(run_loopback_sign_in(
            &GmailEndpoint::Google,
            &client,
            None,
            Duration::from_secs(300),
            |url| eprintln!("Sign in to the run's account at:\n{url}"),
        ))
        .expect("the sign-in completes");
    assert_eq!(credential.scope, GMAIL_MODIFY_SCOPE);
    credential
}

#[test]
#[ignore = "changes a real Gmail account; the owner runs it with the files named and signs in"]
fn the_four_changes_and_their_undos_on_gmail() {
    let address = read_secret("LOAM_MAIL_LIVE_ADDRESS_FILE");
    let label = read_secret("LOAM_MAIL_LIVE_LABEL_FILE");
    let directory = std::env::var("LOAM_MAIL_LIVE_DIR").expect("LOAM_MAIL_LIVE_DIR is set");
    let credential = sign_in();
    let results = round_trip(
        Live::new(GmailEndpoint::Google, credential, label),
        &address,
        std::path::Path::new(&directory),
    );
    eprintln!("{results}");
    if let Ok(out) = std::env::var("LOAM_MAIL_LIVE_OUT") {
        std::fs::write(out, serde_json::to_string_pretty(&results).unwrap()).unwrap();
    }
}

/// The scripted Gmail API with an inbox, a label the run must not touch,
/// and the run's label `Loam run` over two messages: one also in the inbox,
/// unread, and one under the run's label alone.
fn scripted() -> support::gmail::GmailServer {
    use support::gmail::USER_EMAIL;
    let server = support::gmail::GmailServer::start();
    {
        let mut world = server.world();
        world.add_user_label("Label_1", "Receipts");
        world.add_user_label("Label_9", "Loam run");
        for (number, labels) in [
            (0, &["INBOX", "CATEGORY_UPDATES"][..]),
            (1, &["Label_1"][..]),
            (2, &["INBOX", "CATEGORY_UPDATES", "UNREAD", "Label_9"][..]),
            (3, &["Label_9"][..]),
        ] {
            let raw = format!(
                "From: News <news@example.net>\r\nTo: {USER_EMAIL}\r\nSubject: About n{number}\r\n\
                 Date: Tue, 01 Dec 2026 10:00:00 +0000\r\nMessage-ID: <n{number}@example.org>\r\n\
                 Content-Type: text/plain\r\n\r\nWords of n{number}.\r\n"
            );
            world.add_message(
                &format!("m{number}"),
                &format!("t{number}"),
                labels,
                1_764_000_000_000 + number,
                raw.into_bytes(),
            );
        }
    }
    server
}

fn scripted_live(server: &support::gmail::GmailServer) -> Live {
    use support::gmail::{CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN};
    Live::new(
        GmailEndpoint::loopback(server.address),
        GmailCredential {
            client_id: CLIENT_ID.to_string(),
            client_secret: CLIENT_SECRET.to_string(),
            refresh_token: REFRESH_TOKEN.to_string(),
            scope: GMAIL_MODIFY_SCOPE.to_string(),
        },
        "Loam run".to_string(),
    )
}

/// Each message's labels at the scripted server, sorted.
fn labels(server: &support::gmail::GmailServer) -> Vec<(String, Vec<String>)> {
    let world = server.world();
    let mut labels: Vec<(String, Vec<String>)> = world
        .messages
        .iter()
        .map(|(id, message)| {
            let mut labels = message.label_ids.clone();
            labels.sort();
            (id.clone(), labels)
        })
        .collect();
    labels.sort();
    labels
}

/// The run itself, on the scripted Gmail API: what the owner runs is
/// tested here first.
#[test]
fn the_round_trip_on_the_scripted_gmail_api_ends_as_it_started() {
    let server = scripted();
    let before = labels(&server);
    let directory = tempfile::tempdir().unwrap();
    let results = round_trip(
        scripted_live(&server),
        support::gmail::USER_EMAIL,
        directory.path(),
    );
    assert_eq!(results["messages"], 2);
    assert_eq!(results["steps"].as_array().unwrap().len(), 12);
    assert_eq!(results["keptOwnLabelInTrash"], 2);
    assert_eq!(results["labelsChanged"], 0);
    assert_eq!(labels(&server), before, "every message ends as it started");
    // The messages outside the run were never read by id, nor changed, and
    // nothing was listed but the run's label.
    let log = server.take_log();
    for outside in ["m0", "m1"] {
        assert!(
            !log.iter().any(|request| request.path.ends_with(outside)),
            "{outside} was read: {log:?}"
        );
    }
    assert!(
        log.iter()
            .filter(|request| request.path.ends_with("/messages"))
            .all(|request| request.query.contains("labelIds=Label_9")),
        "only the run's label was listed: {log:?}"
    );
    assert!(
        !log.iter()
            .any(|request| request.query.contains("format=raw")),
        "no message was fetched whole: {log:?}"
    );
    assert!(
        server
            .world()
            .modifies
            .iter()
            .all(|modify| modify.ids.iter().all(|id| id == "m2" || id == "m3")),
        "only the run's messages were changed"
    );
}

/// When a step fails part-way, the run puts back what it changed: here
/// after a mark, a move to the inbox and an archive, none undone.
#[test]
fn a_failed_run_puts_back_what_it_changed() {
    let server = scripted();
    let before = labels(&server);
    let directory = tempfile::tempdir().unwrap();
    let Ready {
        mut run,
        messages,
        inbox,
        ..
    } = ready(
        scripted_live(&server),
        support::gmail::USER_EMAIL,
        directory.path(),
    );
    let ids = json!(messages);
    run.step(
        "mark",
        "mail-mark",
        json!({ "messages": ids, "flagged": true }),
        &messages,
        |_| true,
    );
    run.step(
        "move",
        "mail-label",
        json!({ "messages": ids, "mailbox": inbox }),
        &messages,
        |_| true,
    );
    run.step(
        "archive",
        "mail-archive",
        json!({ "messages": ids }),
        &messages,
        |_| true,
    );
    assert_eq!(run.open.len(), 3);
    assert_ne!(labels(&server), before);
    run.put_back();
    assert!(run.open.is_empty());
    assert_eq!(labels(&server), before);
}

/// A sign-in that holds `gmail.readonly` alone stops the run at its first
/// change, which changes nothing, with `SIGN_IN_REQUIRED`.
#[test]
fn a_read_only_sign_in_stops_the_run_at_its_first_change() {
    use support::gmail::{CLIENT_ID, CLIENT_SECRET, REFRESH_TOKEN};
    let server = scripted();
    let before = labels(&server);
    let directory = tempfile::tempdir().unwrap();
    let live = Live::new(
        GmailEndpoint::loopback(server.address),
        GmailCredential {
            client_id: CLIENT_ID.to_string(),
            client_secret: CLIENT_SECRET.to_string(),
            refresh_token: REFRESH_TOKEN.to_string(),
            scope: loam_mail::provider::gmail::GMAIL_READONLY_SCOPE.to_string(),
        },
        "Loam run".to_string(),
    );
    let Ready { run, messages, .. } = ready(live, support::gmail::USER_EMAIL, directory.path());
    let marked = run.call(
        "mail-mark",
        json!({ "messages": messages, "flagged": true }),
    );
    assert_eq!(marked["error"]["code"], "SIGN_IN_REQUIRED", "{marked}");
    assert!(server.world().modifies.is_empty());
    assert_eq!(labels(&server), before);
}

/// The run refuses a label that is not one of the person's own, one of
/// more than 20 messages, and one with a message in the trash or spam,
/// before it reads any message's headers; a system label before it lists
/// anything.
#[test]
fn the_run_refuses_a_system_label_too_much_mail_or_mail_in_trash_or_spam() {
    let server = scripted();
    {
        let mut world = server.world();
        world.add_user_label("Label_6", "Spam");
        world.add_user_label("Label_7", "Trashed");
        world.add_user_label("Label_8", "Big");
        let raw = |n: i64| {
            format!(
                "From: a@example.net
Subject: x{n}
Message-ID: <x{n}@example.org>

x
"
            )
            .into_bytes()
        };
        world.add_message("m6", "t6", &["SPAM", "Label_6"], 1_764_000_000_006, raw(6));
        world.add_message("m7", "t7", &["TRASH", "Label_7"], 1_764_000_000_007, raw(7));
        for n in 0..=MOST {
            let n = i64::try_from(n).unwrap();
            world.add_message(
                &format!("b{n}"),
                &format!("u{n}"),
                &["Label_8"],
                1_764_000_001_000 + n,
                raw(100 + n),
            );
        }
    }
    for (label, why) in [
        ("INBOX", "one of the person's own labels"),
        ("Big", "it must hold 1 to 20"),
        ("Trashed", "none of them in the trash or spam"),
        ("Spam", "none of them in the trash or spam"),
    ] {
        server.take_log();
        let directory = tempfile::tempdir().unwrap();
        let mut live = scripted_live(&server);
        live.label = label.to_string();
        let err = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            ready(live, support::gmail::USER_EMAIL, directory.path());
        }))
        .err()
        .unwrap_or_else(|| panic!("{label} must be refused"));
        let message = err
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| err.downcast_ref::<&str>().copied())
            .unwrap_or("");
        assert!(message.contains(why), "{label}: {message}");
        let log = server.take_log();
        assert!(
            !log.iter()
                .any(|request| request.query.contains("format=metadata")
                    || request.query.contains("format=raw")),
            "{label}: no message's headers were read: {log:?}"
        );
        if label == "INBOX" {
            assert!(
                !log.iter().any(|request| request.path.contains("/messages")),
                "{label}: nothing was listed: {log:?}"
            );
        }
    }
}

/// Mail that arrives under the run's label after the run began is neither
/// read nor changed: the run's messages are fixed at its start.
#[test]
fn mail_that_arrives_under_the_label_mid_run_is_left_alone() {
    let server = scripted();
    let directory = tempfile::tempdir().unwrap();
    let Ready {
        mut run, messages, ..
    } = ready(
        scripted_live(&server),
        support::gmail::USER_EMAIL,
        directory.path(),
    );
    server.world().history_without_labels = true;
    server.world().add_message(
        "m5",
        "t5",
        &["INBOX", "Label_9"],
        1_764_000_000_005,
        b"From: a@example.net
Subject: late
Message-ID: <late@example.org>

x
"
        .to_vec(),
    );
    server.take_log();
    run.step(
        "archive",
        "mail-archive",
        json!({ "messages": messages }),
        &messages,
        |_| true,
    );
    run.put_back();
    let log = server.take_log();
    assert!(
        !log.iter().any(|request| request.path.ends_with("m5")),
        "the late message was not read: {log:?}"
    );
    assert!(
        server
            .world()
            .modifies
            .iter()
            .all(|modify| !modify.ids.iter().any(|id| id == "m5")),
        "the late message was not changed"
    );
}

/// The run, synced and ready: its messages, where they start, and the
/// inbox's id.
struct Ready {
    run: Run,
    messages: Vec<i64>,
    start: Places,
    inbox: i64,
    first_pass: f64,
}

/// Syncs the scoped account into a store at `directory`, then makes and
/// undoes each change; its counts and times.
fn round_trip(connector: Live, address: &str, directory: &std::path::Path) -> Value {
    let Ready {
        mut run,
        messages,
        start,
        inbox,
        first_pass,
    } = ready(connector, address, directory);
    let ran = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        changes(&mut run, &messages, &start, inbox)
    }));
    let kept = match ran {
        Ok(kept) => kept,
        Err(failed) => {
            eprintln!("a step failed: putting back what the run changed");
            run.put_back();
            std::panic::resume_unwind(failed);
        }
    };
    json!({
        "run": "step D2's four change commands and their undos on Gmail",
        "messages": messages.len(),
        "firstPassSeconds": first_pass,
        "steps": run.steps,
        "keptOwnLabelInTrash": kept,
        "labelsChanged": 0,
        "endedAsStarted": true,
    })
}

/// Syncs the scoped account into a new store at `directory`, and checks
/// that the run's label can be run on.
fn ready(connector: Live, address: &str, directory: &std::path::Path) -> Ready {
    assert!(
        std::fs::read_dir(directory).map_or(true, |mut entries| entries.next().is_none()),
        "the run's data directory is empty or new"
    );
    let home = Home::at(directory);
    let scope = Arc::clone(&connector.scope);
    let engine = Arc::new(
        Engine::new(Some(home))
            .with_connector(Arc::new(connector))
            .with_sync_options(Options::default()),
    );
    let account = engine
        .with_store(|store| {
            store.add_account("gmail", address, 0)?;
            Ok(store.accounts()?.remove(0))
        })
        .unwrap();
    let registry = loam_mail::registry(&engine).unwrap();
    let run = Run {
        database: directory.join("mail.sqlite3"),
        engine,
        registry,
        account,
        scope,
        runtime: tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap(),
        steps: Vec::new(),
        open: Vec::new(),
    };
    let first_pass = run.sync();
    let key = run.run_key();

    let unreturned: i64 = {
        let connection = rusqlite::Connection::open(&run.database).unwrap();
        connection
            .query_row(
                "SELECT count(*) FROM unreturned JOIN mailbox
                     ON mailbox.id = unreturned.mailbox_id",
                [],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(unreturned, 0, "Gmail did not return a message it listed");
    let messages: Vec<i64> = {
        let connection = rusqlite::Connection::open(&run.database).unwrap();
        let mut statement = connection
            .prepare(
                "SELECT DISTINCT observation.message_id FROM observation
                 JOIN mailbox ON mailbox.id = observation.mailbox_id
                 WHERE observation.ended_at IS NULL AND mailbox.provider_key = ?1",
            )
            .unwrap();
        statement
            .query_map([&key], |row| row.get(0))
            .unwrap()
            .map(Result::unwrap)
            .collect()
    };
    assert_eq!(
        messages.len(),
        run.scope.lock().unwrap().ids.len(),
        "each of the run's messages is in the store"
    );
    let start = run.places(&messages);
    assert_eq!(
        start.iter().filter(|(at, _, _)| at == "run").count(),
        messages.len(),
        "each message is under the run's label once"
    );
    let mailboxes = run.person("mail-status", json!({}))["accounts"][0]["mailboxes"].clone();
    let inbox = mailboxes
        .as_array()
        .unwrap()
        .iter()
        .find(|mailbox| mailbox["role"] == "inbox")
        .expect("the account has an inbox")["mailbox"]
        .as_i64()
        .unwrap();
    Ready {
        run,
        messages,
        start,
        inbox,
        first_pass,
    }
}

/// Each change, checked, and its undo, in the run's order; how many of the
/// trashed messages Gmail kept under the run's label.
fn changes(run: &mut Run, messages: &[i64], start: &Places, inbox: i64) -> usize {
    let ids = json!(messages);
    // Mark, and undo.
    let marked = run.step(
        "mark read and starred",
        "mail-mark",
        json!({ "messages": ids, "read": true, "flagged": true }),
        messages,
        |places| {
            places
                .iter()
                .all(|(_, _, flags)| flags.contains("\\\\Seen") && flags.contains("\\\\Flagged"))
        },
    );
    run.step(
        "undo the mark",
        "mail-operation-undo",
        json!({ "operation": marked["operation"] }),
        messages,
        |places| places == start,
    );

    // Add the inbox label, and undo: the run's label stays on.
    let copied = run.step(
        "copy to the inbox",
        "mail-label",
        json!({ "messages": ids, "mailbox": inbox, "copy": true }),
        messages,
        |places| every(places, messages, "inbox") && every(places, messages, "run"),
    );
    run.step(
        "undo the copy",
        "mail-operation-undo",
        json!({ "operation": copied["operation"] }),
        messages,
        |places| places == start,
    );

    // Move to the inbox, archive from there, and undo both.
    let moved = run.step(
        "move to the inbox",
        "mail-label",
        json!({ "messages": ids, "mailbox": inbox }),
        messages,
        |places| every(places, messages, "inbox") && none(places, messages, "run"),
    );
    let archived = run.step(
        "archive",
        "mail-archive",
        json!({ "messages": ids }),
        messages,
        |places| {
            none(places, messages, "inbox")
                && none(places, messages, "run")
                && every(places, messages, "all")
        },
    );
    run.step(
        "undo the archive",
        "mail-operation-undo",
        json!({ "operation": archived["operation"] }),
        messages,
        |places| every(places, messages, "inbox") && none(places, messages, "run"),
    );
    run.step(
        "undo the move",
        "mail-operation-undo",
        json!({ "operation": moved["operation"] }),
        messages,
        |places| places == start,
    );

    // Add the inbox label again, trash from the inbox, and undo both. The
    // trash takes the inbox label off; the run's label is the person's own,
    // and Gmail keeps it.
    let copied = run.step(
        "copy to the inbox again",
        "mail-label",
        json!({ "messages": ids, "mailbox": inbox, "copy": true }),
        messages,
        |places| every(places, messages, "inbox") && every(places, messages, "run"),
    );
    let trashed = run.step(
        "trash",
        "mail-trash",
        json!({ "messages": ids }),
        messages,
        |places| {
            every(places, messages, "trash")
                && none(places, messages, "inbox")
                && none(places, messages, "all")
        },
    );
    // Read from Gmail by id, not from the store.
    let run_key = run.run_key();
    let kept = run
        .labels()
        .iter()
        .filter(|(_, labels)| labels.contains(&run_key))
        .count();
    eprintln!("{}", json!({ "keptOwnLabelInTrash": kept }));
    assert_eq!(
        kept,
        messages.len(),
        "Gmail took the person's own label off a message it trashed"
    );
    run.step(
        "undo the trash",
        "mail-operation-undo",
        json!({ "operation": trashed["operation"] }),
        messages,
        |places| every(places, messages, "inbox") && every(places, messages, "run"),
    );
    run.step(
        "undo the copy again",
        "mail-operation-undo",
        json!({ "operation": copied["operation"] }),
        messages,
        |places| places == start,
    );

    let end = run.places(messages);
    assert!(
        &end == start,
        "the run's messages did not end as they started"
    );
    // Every label, the categories, `IMPORTANT` and the person's other
    // labels among them, as Gmail has it: counted, not named.
    let started = run.scope.lock().unwrap().labels.clone();
    let ended = run.labels();
    let differ = started
        .iter()
        .filter(|(id, labels)| !ended.iter().any(|(e, l)| e == id && l == labels))
        .count();
    eprintln!("{}", json!({ "labelsChanged": differ }));
    assert_eq!(
        differ, 0,
        "a message did not end with the labels it started with"
    );
    kept
}
