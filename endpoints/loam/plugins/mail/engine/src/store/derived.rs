//! What is derived from the log: a message's fields, its thread, where each
//! thread shows, and the search index (the specification's sections 4.1 and
//! 4.3).
//!
//! Every row here can be thrown away and made again from the log and the
//! tables that are not derived; [`Store::rebuild`] does exactly that. Two
//! rules make a rebuild give the same rows as the writes that came before it:
//!
//! - A thread's id is the lowest id of its messages, whatever order they
//!   arrived in.
//! - A thread's row and a thread's place in a mailbox are never adjusted.
//!   Each is computed again from the messages, once for each batch that
//!   touched it.

use std::collections::BTreeSet;

use rusqlite::{Connection, OptionalExtension, Transaction, params};

use super::{Kept, MailboxId, MessageId, Store, StoreError, count, note_change};
use crate::derive::{self, BodyFields, HeaderFields, PARSER_VERSION};
use crate::index::{Document, Index};
use crate::log::LogError;

/// The `engine_state` key of a rebuild under way: the highest message id it
/// has derived.
const REBUILD: &str = "rebuild";
/// The `engine_state` key of the highest `index_pending.seq` the index is
/// known to hold on the disk.
const INDEX_COMMITTED: &str = "index-committed";
/// The index is committed once this many documents wait.
const COMMIT_EVERY: usize = 5_000;
/// The most messages one search returns, whatever the caller asks for.
const SEARCH_LIMIT: u32 = 1_000;
/// How many messages a rebuild derives in one transaction.
const REBUILD_BATCH: i64 = 200;
/// A Date header this far after the message was first seen is not believed.
const DATE_SLACK_MS: i64 = 24 * 60 * 60 * 1000;

/// A thread's row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ThreadId(pub i64);

/// A thread as a list of a mailbox shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadListed {
    /// The thread.
    pub thread: ThreadId,
    /// The date of its newest message in this mailbox, in milliseconds.
    pub last_date: i64,
    /// How many of its messages this mailbox shows.
    pub shown: u64,
    /// How many of those are unread.
    pub unread: u64,
    /// How many messages it has in all.
    pub messages: u64,
    /// How many attachments its messages have.
    pub attachments: u64,
    /// The subject of its oldest message.
    pub subject: String,
    /// The snippet of its newest message.
    pub snippet: String,
    /// The sender of its newest message: the name, or the address.
    pub last_sender: String,
    /// The address of that sender, as the header wrote it; empty when the
    /// message's row is not there, as during a rebuild.
    pub last_sender_address: String,
}

/// A message a search found, with its thread.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    /// The message.
    pub message: MessageId,
    /// Its thread.
    pub thread: ThreadId,
    /// The date it is listed under, in milliseconds.
    pub date: i64,
    /// The thread's subject.
    pub subject: String,
    /// The message's snippet.
    pub snippet: String,
    /// The message's sender: the name, or the address.
    pub sender: String,
    /// The sender's address, as the header wrote it.
    pub sender_address: String,
    /// One account whose mailboxes show the message now: the lowest that
    /// shows it outside junk and trash, else the lowest that shows it, or
    /// `None` when none does (the rule of `read.rs`'s `account_of`).
    pub account: Option<i64>,
}

/// A message read back from the log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opened {
    /// What its headers say.
    pub header: HeaderFields,
    /// What its body says; `None` when only its headers are held.
    pub body: Option<BodyFields>,
}

/// How far a rebuild has come.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RebuildProgress {
    /// The highest message id derived.
    pub done: u64,
    /// The highest message id there is.
    pub total: u64,
    /// Whether the rebuild is over.
    pub finished: bool,
}

/// What a batch changed, so that each thread and each place is computed
/// again once, and each document reaches the index once.
#[derive(Debug)]
pub(super) struct Touched {
    /// A rebuild under way has derived messages up to this id.
    rebuild_cursor: Option<i64>,
    threads: BTreeSet<i64>,
    places: BTreeSet<(i64, i64)>,
    /// Addresses whose sender row is computed again ([`super::senders`]).
    pub(super) senders: BTreeSet<String>,
    /// Messages derived, whose screening class is computed again
    /// ([`super::classes`]).
    pub(super) messages: BTreeSet<i64>,
    /// Template keys a message gained or lost, whose count is computed again.
    pub(super) templates: BTreeSet<Vec<u8>>,
    /// Messages a mailbox started or stopped showing, whose place in the
    /// lists by class is computed again.
    pub(super) shown: BTreeSet<i64>,
    pub(super) documents: Vec<Document>,
}

impl Touched {
    pub(super) fn new(rebuild_cursor: Option<i64>) -> Self {
        Self {
            rebuild_cursor,
            threads: BTreeSet::new(),
            places: BTreeSet::new(),
            senders: BTreeSet::new(),
            messages: BTreeSet::new(),
            templates: BTreeSet::new(),
            shown: BTreeSet::new(),
            documents: Vec::new(),
        }
    }

    /// Whether `message` is left for the rebuild under way to derive: it has
    /// not reached it yet, and will.
    pub(super) fn awaits_rebuild(&self, message: i64) -> bool {
        self.rebuild_cursor.is_some_and(|cursor| message > cursor)
    }
}

fn state(connection: &Connection, key: &str) -> Result<Option<i64>, StoreError> {
    Ok(connection
        .query_row(
            "SELECT value FROM engine_state WHERE key = ?1",
            [key],
            |row| row.get(0),
        )
        .optional()?)
}

fn set_state(connection: &Connection, key: &str, value: i64) -> Result<(), StoreError> {
    connection.execute(
        "INSERT INTO engine_state (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// How far a rebuild under way has come, if one is.
pub(super) fn rebuild_cursor(connection: &Connection) -> Result<Option<i64>, StoreError> {
    state(connection, REBUILD)
}

/// Derives what a message's headers say: its row, its thread, and its
/// document for the index.
///
/// `gmail_thread` carries `(account_id, provider_thread)` when called from
/// `record_header` before the new observation row is inserted, so live sync
/// and `mail-rebuild` compute the exact same Gmail thread keys (section 5.5).
pub(super) fn derive_header(
    transaction: &Transaction<'_>,
    message: i64,
    header: &HeaderFields,
    gmail_thread: Option<(i64, &str)>,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    let (first_seen, received_at): (i64, Option<i64>) = transaction.one(
        "SELECT first_seen_at, received_at FROM message WHERE id = ?1",
        [message],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    // A sender writes the Date header, and can write one in the future to
    // stay on top of a list.
    let received = received_at.unwrap_or(first_seen);
    let date = match header.sent_at {
        Some(sent) if sent <= first_seen.saturating_add(DATE_SLACK_MS) => sent,
        _ => received,
    };

    // Gmail threads are Gmail's own (`provider_thread`, section 5.5); IMAP
    // joins every thread the message names or that names it (section 5.6).
    let mut gmail_keys: Vec<derive::ThreadKey> = Vec::new();
    {
        let mut stmt = transaction.prepare_cached(
            "SELECT DISTINCT mailbox.account_id, observation.provider_thread
             FROM observation
             JOIN mailbox ON mailbox.id = observation.mailbox_id
             JOIN account ON account.id = mailbox.account_id
             WHERE observation.message_id = ?1
               AND account.provider = 'gmail'
               AND observation.provider_thread IS NOT NULL
               AND observation.provider_thread <> ''",
        )?;
        let rows = stmt.query_map([message], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })?;
        for row in rows {
            let (account_id, thread_id) = row?;
            let key = derive::thread_key(&format!("gmail:{account_id}:{thread_id}"));
            if !gmail_keys.contains(&key) {
                gmail_keys.push(key);
            }
        }
    }
    if let Some((account_id, thread_id)) = gmail_thread
        && !thread_id.is_empty()
    {
        let key = derive::thread_key(&format!("gmail:{account_id}:{thread_id}"));
        if !gmail_keys.contains(&key) {
            gmail_keys.push(key);
        }
    }
    let effective_keys: &[derive::ThreadKey] = if gmail_keys.is_empty() {
        &header.keys
    } else {
        &gmail_keys
    };

    // The message joins every thread that it names or that names it (5.6),
    // or its Gmail provider thread (5.5). When that is more than one, they
    // were one thread all along.
    let mut found: BTreeSet<i64> = BTreeSet::new();
    let had: Option<(i64, String)> = transaction
        .one(
            "SELECT thread_id, sender_address FROM envelope WHERE message_id = ?1",
            [message],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let derived_before = had.is_some();
    if let Some((thread, sender)) = had {
        found.insert(thread);
        // A derivation that reads the sender otherwise moves the message.
        touched.senders.insert(sender);
    }
    for key in effective_keys {
        let named: Option<i64> = transaction
            .one(
                "SELECT thread_id FROM thread_key WHERE key = ?1",
                [key.as_slice()],
                |row| row.get(0),
            )
            .optional()?;
        found.extend(named);
    }
    // A message of the person's derived again names whom it named before
    // until the row below is replaced: those senders are computed again too.
    let persons = super::senders::is_persons(transaction, message)?;
    if persons && derived_before {
        super::senders::touch_correspondents(transaction, message, touched)?;
    }
    // A thread's id is the lowest id of its messages, this one included.
    let thread = found
        .first()
        .copied()
        .map_or(message, |lowest| lowest.min(message));
    for loser in found.iter().copied().filter(|other| *other != thread) {
        merge(transaction, loser, thread, touched)?;
    }
    for key in effective_keys {
        transaction.run(
            "INSERT INTO thread_key (key, thread_id) VALUES (?1, ?2)
             ON CONFLICT (key) DO UPDATE SET thread_id = excluded.thread_id",
            params![key.as_slice(), thread],
        )?;
    }

    let authentication = header.authentication.clone().unwrap_or_default();
    transaction.run(
        "INSERT INTO envelope
             (message_id, parser, thread_id, date, sent_at, sender_address, sender_name,
              subject, unparsed, list_id, unsubscribe, precedence, auto_submitted, reply_to,
              reply_to_differs, auth_server, auth_spf, auth_dkim, auth_dmarc, template_head,
              message_key, answers_key, received, resent_from)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17,
                 ?18, ?19, ?20, ?21, ?22, ?23, ?24)
         ON CONFLICT (message_id) DO UPDATE SET
             parser = excluded.parser, thread_id = excluded.thread_id, date = excluded.date,
             sent_at = excluded.sent_at, sender_address = excluded.sender_address,
             sender_name = excluded.sender_name, subject = excluded.subject,
             unparsed = excluded.unparsed, list_id = excluded.list_id,
             unsubscribe = excluded.unsubscribe, precedence = excluded.precedence,
             auto_submitted = excluded.auto_submitted, reply_to = excluded.reply_to,
             reply_to_differs = excluded.reply_to_differs, auth_server = excluded.auth_server,
             auth_spf = excluded.auth_spf, auth_dkim = excluded.auth_dkim,
             auth_dmarc = excluded.auth_dmarc, template_head = excluded.template_head,
             message_key = excluded.message_key, answers_key = excluded.answers_key,
             received = excluded.received, resent_from = excluded.resent_from",
        params![
            message,
            PARSER_VERSION,
            thread,
            date,
            header.sent_at,
            header.sender_address,
            header.sender_name,
            header.subject,
            header.unparsed,
            header.list_id,
            header.unsubscribe,
            header.precedence,
            header.auto_submitted,
            header.reply_to,
            !header.reply_to.is_empty() && header.reply_to != header.sender_address,
            authentication.server,
            authentication.spf,
            authentication.dkim,
            authentication.dmarc,
            header.template_head.as_slice(),
            header.message_key.as_ref().map(<[u8; 16]>::as_slice),
            header.answers_key.as_ref().map(<[u8; 16]>::as_slice),
            received,
            header.resent_from
        ],
    )?;
    super::senders::derive_recipients(transaction, message, header, persons, touched)?;
    touched.messages.insert(message);
    touched.threads.insert(thread);
    let mut shown = transaction.prepare_cached(
        "SELECT DISTINCT mailbox_id FROM observation WHERE message_id = ?1 AND ended_at IS NULL",
    )?;
    let mailboxes = shown.query_map([message], |row| row.get::<_, i64>(0))?;
    for mailbox in mailboxes {
        touched.places.insert((mailbox?, thread));
    }
    enqueue(
        transaction,
        Document {
            seq: 0,
            message,
            date,
            sender: header.sender_address.clone(),
            subject: header.subject.clone(),
            text: String::new(),
        },
        touched,
    )
}

/// Derives what a message's body says, once it is held whole: its snippet,
/// its parts, and its text for the index. A message with no row yet is left
/// alone: a rebuild is under way and will reach it.
pub(super) fn derive_body(
    transaction: &Transaction<'_>,
    message: i64,
    body: BodyFields,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    type EnvelopeRow = (i64, i64, String, String, Option<Vec<u8>>, Option<Vec<u8>>);
    let row: Option<EnvelopeRow> = transaction
        .one(
            "SELECT thread_id, date, sender_address, subject, template_head, template_key
             FROM envelope WHERE message_id = ?1",
            [message],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .optional()?;
    let Some((thread, date, sender, subject, head, had_template)) = row else {
        return Ok(());
    };
    // The template key needs the structure, which only the body gives.
    let head: Option<[u8; 16]> = head.and_then(|head| head.try_into().ok());
    let template = head
        .filter(|_| body.unparsed.is_none())
        .map(|head| crate::derive::template_key(&head, &body.structure));
    let mismatched = body.links.iter().filter(|link| link.mismatched).count();
    transaction.run(
        "UPDATE envelope SET snippet = ?2, attachments = ?3, unparsed = coalesce(?4, unparsed),
             hidden_chars = ?5, links = ?6, mismatched_links = ?7, template_key = ?8,
             body_shape = ?9
         WHERE message_id = ?1",
        params![
            message,
            body.snippet,
            body.attachments,
            body.unparsed,
            body.hidden_chars,
            i64::try_from(body.links.len()).unwrap_or(i64::MAX),
            i64::try_from(mismatched).unwrap_or(i64::MAX),
            template.as_ref().map(<[u8; 16]>::as_slice),
            body.body_shape.as_ref().map(<[u8; 16]>::as_slice)
        ],
    )?;
    // The template it had and the one it has are counted again.
    touched.templates.extend(had_template);
    touched
        .templates
        .extend(template.as_ref().map(|key| key.to_vec()));
    touched.messages.insert(message);
    transaction.run("DELETE FROM part WHERE message_id = ?1", [message])?;
    {
        let mut insert = transaction.prepare_cached(
            "INSERT INTO part
                 (message_id, place, content_type, name, size, attachment, detected,
                  type_differs, hash)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (message_id, place) DO NOTHING",
        )?;
        for part in &body.parts {
            insert.execute(params![
                message,
                part.place,
                part.content_type,
                part.name,
                i64::try_from(part.size).unwrap_or(i64::MAX),
                part.attachment,
                part.detected,
                part.type_differs,
                part.hash.as_ref().map(<[u8; 32]>::as_slice)
            ])?;
        }
    }
    transaction.run("DELETE FROM link WHERE message_id = ?1", [message])?;
    {
        let mut insert = transaction.prepare_cached(
            "INSERT INTO link (message_id, ordinal, target, target_host, text_host, mismatched)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        )?;
        for (ordinal, link) in body.links.iter().enumerate() {
            insert.execute(params![
                message,
                i64::try_from(ordinal).unwrap_or(i64::MAX),
                link.target,
                link.target_host,
                link.text_host,
                link.mismatched
            ])?;
        }
    }
    touched.threads.insert(thread);
    // The headers' document, when this batch made one, gains the text.
    if let Some(document) = touched
        .documents
        .iter_mut()
        .rev()
        .find(|document| document.message == message)
    {
        document.text = body.text;
        return Ok(());
    }
    enqueue(
        transaction,
        Document {
            seq: 0,
            message,
            date,
            sender,
            subject,
            text: body.text,
        },
        touched,
    )
}

/// Notes that the index lacks `document`, and keeps it for after the commit.
fn enqueue(
    transaction: &Transaction<'_>,
    mut document: Document,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    transaction.run(
        "INSERT INTO index_pending (message_id) VALUES (?1)",
        [document.message],
    )?;
    document.seq = count(transaction.last_insert_rowid());
    touched.documents.push(document);
    Ok(())
}

/// Makes `loser`'s messages part of `winner`.
fn merge(
    transaction: &Transaction<'_>,
    loser: i64,
    winner: i64,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    transaction.run(
        "UPDATE envelope SET thread_id = ?2 WHERE thread_id = ?1",
        params![loser, winner],
    )?;
    transaction.run(
        "UPDATE thread_key SET thread_id = ?2 WHERE thread_id = ?1",
        params![loser, winner],
    )?;
    {
        let mut places = transaction
            .prepare_cached("SELECT mailbox_id FROM thread_place WHERE thread_id = ?1")?;
        let mailboxes = places.query_map([loser], |row| row.get::<_, i64>(0))?;
        for mailbox in mailboxes {
            let mailbox = mailbox?;
            touched.places.insert((mailbox, loser));
            touched.places.insert((mailbox, winner));
        }
    }
    // A place this batch touched has no row yet for the query above to find.
    let unsettled: Vec<i64> = touched
        .places
        .iter()
        .filter(|(_, thread)| *thread == loser)
        .map(|(mailbox, _)| *mailbox)
        .collect();
    for mailbox in unsettled {
        touched.places.insert((mailbox, winner));
    }
    touched.threads.insert(loser);
    touched.threads.insert(winner);
    Ok(())
}

/// Notes that what `mailbox` shows of `message`'s thread changed. A message
/// with no row yet has no thread: a rebuild will reach it.
pub(super) fn touch_place(
    transaction: &Transaction<'_>,
    mailbox: i64,
    message: i64,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    touched.shown.insert(message);
    let thread: Option<i64> = transaction
        .one(
            "SELECT thread_id FROM envelope WHERE message_id = ?1",
            [message],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(thread) = thread {
        touched.places.insert((mailbox, thread));
    }
    Ok(())
}

/// Computes again every thread and every place the batch touched, and says
/// which threads changed.
pub(super) fn settle(
    transaction: &Transaction<'_>,
    touched: &Touched,
    now: i64,
) -> Result<(), StoreError> {
    for thread in &touched.threads {
        compute_thread(transaction, *thread)?;
        note_change(transaction, now, "thread", *thread)?;
    }
    for (mailbox, thread) in &touched.places {
        compute_place(transaction, *mailbox, *thread)?;
    }
    let (turned, moved) =
        super::senders::settle_senders_tracking(transaction, &touched.senders, now)?;
    // First contacts change with a sender whose first message, or first
    // message from the person, moved; and with a message within its
    // sender's first day, or one that was a first contact, derived again or
    // shown somewhere else. Mail past its sender's first day changes none.
    let mut contacts = moved;
    let near: BTreeSet<i64> = touched.messages.union(&touched.shown).copied().collect();
    contacts.extend(super::bursts::first_day_senders(transaction, &near)?);
    super::classes::settle(
        transaction,
        &super::classes::Reclassify {
            messages: Some(&touched.messages),
            templates: Some(&touched.templates),
            senders: Some(&turned),
            shown: Some(&touched.shown),
            contacts: Some(&contacts),
        },
        now,
    )?;
    Ok(())
}

fn compute_thread(transaction: &Transaction<'_>, thread: i64) -> Result<(), StoreError> {
    let (messages, last_date, attachments): (i64, Option<i64>, Option<i64>) = transaction.one(
        "SELECT count(*), max(date), sum(attachments) FROM envelope WHERE thread_id = ?1",
        [thread],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let Some(last_date) = last_date else {
        transaction.run("DELETE FROM thread WHERE id = ?1", [thread])?;
        return Ok(());
    };
    let subject: String = transaction.one(
        "SELECT subject FROM envelope WHERE thread_id = ?1 ORDER BY date, message_id LIMIT 1",
        [thread],
        |row| row.get(0),
    )?;
    let (last_message, snippet, last_sender): (i64, String, String) = transaction.one(
        "SELECT message_id, snippet,
                CASE WHEN sender_name = '' THEN sender_address ELSE sender_name END
         FROM envelope WHERE thread_id = ?1 ORDER BY date DESC, message_id DESC LIMIT 1",
        [thread],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    transaction.run(
        "INSERT INTO thread
             (id, last_date, messages, attachments, last_message, subject, snippet, last_sender)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (id) DO UPDATE SET
             last_date = excluded.last_date, messages = excluded.messages,
             attachments = excluded.attachments, last_message = excluded.last_message,
             subject = excluded.subject, snippet = excluded.snippet,
             last_sender = excluded.last_sender",
        params![
            thread,
            last_date,
            messages,
            attachments.unwrap_or(0),
            last_message,
            subject,
            snippet,
            last_sender
        ],
    )?;
    Ok(())
}

/// `\Seen` as the store writes it inside an observation's flags: a JSON
/// string, so its backslash is escaped.
pub(super) const SEEN_IN_FLAGS: &str = "\"\\\\Seen\"";

fn compute_place(
    transaction: &Transaction<'_>,
    mailbox: i64,
    thread: i64,
) -> Result<(), StoreError> {
    // A message is unread when no current observation of it in this mailbox
    // carries `\Seen`.
    let (messages, last_date, unread): (i64, Option<i64>, i64) = transaction.one(
        "SELECT count(*), max(envelope.date),
                count(*) FILTER (WHERE NOT EXISTS (
                    SELECT 1 FROM observation
                    WHERE observation.message_id = envelope.message_id
                      AND observation.mailbox_id = ?1 AND observation.ended_at IS NULL
                      AND instr(observation.flags, ?3) > 0))
         FROM envelope
         WHERE envelope.thread_id = ?2
           AND EXISTS (SELECT 1 FROM observation
                       WHERE observation.message_id = envelope.message_id
                         AND observation.mailbox_id = ?1 AND observation.ended_at IS NULL)",
        params![mailbox, thread, SEEN_IN_FLAGS],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    match last_date {
        None => {
            transaction.run(
                "DELETE FROM thread_place WHERE mailbox_id = ?1 AND thread_id = ?2",
                params![mailbox, thread],
            )?;
        }
        Some(last_date) => {
            transaction.run(
                "INSERT INTO thread_place (mailbox_id, thread_id, last_date, messages, unread)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT (mailbox_id, thread_id) DO UPDATE SET
                     last_date = excluded.last_date, messages = excluded.messages,
                     unread = excluded.unread",
                params![mailbox, thread, last_date, messages, unread],
            )?;
        }
    }
    Ok(())
}

/// Whether a read failed because the bytes are gone or damaged, which trying
/// again will not change. A file system that refuses for the moment is not
/// this: the caller stops and tries later.
pub(super) fn unreadable(error: &StoreError) -> bool {
    matches!(
        error,
        StoreError::NotFound(_)
            | StoreError::Log(LogError::NotHeld(_) | LogError::Corrupt(_) | LogError::TooLong(_))
    )
}

impl Store {
    /// Opens the search index if it is not open, and gives it the documents
    /// a stop left it without. Called before a transaction that will ask for
    /// new documents, so that those are never mistaken for ones a stop lost.
    ///
    /// # Errors
    /// [`StoreError::IndexStale`] when the index is older than the tables.
    pub(super) fn ensure_index(&mut self) -> Result<(), StoreError> {
        if self.index.is_some() {
            return Ok(());
        }
        let index = Index::open(&self.index_directory)?;
        let committed = i64::try_from(index.committed()?).unwrap_or(i64::MAX);
        let recorded = state(&self.connection, INDEX_COMMITTED)?.unwrap_or(0);
        if committed < recorded {
            return Err(StoreError::IndexStale);
        }
        self.connection
            .execute("DELETE FROM index_pending WHERE seq <= ?1", [committed])?;
        set_state(&self.connection, INDEX_COMMITTED, committed)?;
        // The index is flushed harder than the database. After a power
        // failure, or a database restored from an older copy, the index can
        // be ahead; a note numbered at or under what it holds would be
        // removed as if its document were there. So notes start above it.
        self.connection.execute(
            "INSERT INTO sqlite_sequence (name, seq)
             SELECT 'index_pending', ?1
             WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'index_pending')",
            [committed],
        )?;
        self.connection.execute(
            "UPDATE sqlite_sequence SET seq = max(seq, ?1) WHERE name = 'index_pending'",
            [committed],
        )?;
        self.index = Some(index);

        // What is still pending was asked for and never reached the disk.
        let pending: Vec<(i64, i64)> = {
            let mut statement = self.connection.prepare(
                "SELECT max(seq), message_id FROM index_pending GROUP BY message_id ORDER BY 1",
            )?;
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()?
        };
        let mut documents = Vec::with_capacity(pending.len());
        for (seq, message) in pending {
            if let Some(mut document) = self.document_of(message)? {
                document.seq = count(seq);
                documents.push(document);
            }
        }
        self.index_documents(&documents)?;
        self.commit_index()
    }

    /// The document of a message, made again from its row and its bytes.
    fn document_of(&self, message: i64) -> Result<Option<Document>, StoreError> {
        let row: Option<(i64, String, String)> = self
            .connection
            .query_row(
                "SELECT date, sender_address, subject FROM envelope WHERE message_id = ?1",
                [message],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((date, sender, subject)) = row else {
            return Ok(None);
        };
        // A body that is not held, or is damaged, leaves the subject
        // searchable. A file system that refuses for the moment does not: the
        // note stays, and the document is made when it can be read.
        let text = match self.body_text(MessageId(message)) {
            Ok(text) => text,
            Err(error) if unreadable(&error) => String::new(),
            Err(error) => return Err(error),
        };
        Ok(Some(Document {
            seq: 0,
            message,
            date,
            sender,
            subject,
            text,
        }))
    }

    /// Hands documents to the index, after the transaction that asked for
    /// them has committed.
    pub(super) fn index_documents(&mut self, documents: &[Document]) -> Result<(), StoreError> {
        if documents.is_empty() {
            return Ok(());
        }
        let Some(index) = self.index.as_mut() else {
            // `ensure_index` runs before every transaction that derives.
            return Err(StoreError::IndexStale);
        };
        for document in documents {
            if let Err(error) = index.replace(document) {
                return Err(self.index_failed(error));
            }
        }
        if index.uncommitted() >= COMMIT_EVERY {
            self.commit_index()?;
        }
        Ok(())
    }

    /// Closes the index after it refused. What it had not committed is
    /// still in `index_pending`, so the next use opens it again and gives it
    /// those documents; nothing is marked as indexed that is not.
    fn index_failed(&mut self, error: crate::index::IndexError) -> StoreError {
        self.index = None;
        StoreError::Index(error)
    }

    /// Writes the index's waiting documents to the disk, which also makes
    /// them searchable.
    ///
    /// # Errors
    /// When the index or the database refuses.
    pub fn commit_index(&mut self) -> Result<(), StoreError> {
        let Some(index) = self.index.as_mut() else {
            return Ok(());
        };
        match index.commit() {
            Ok(Some(highest)) => {
                let highest = i64::try_from(highest).unwrap_or(i64::MAX);
                self.connection
                    .execute("DELETE FROM index_pending WHERE seq <= ?1", [highest])?;
                set_state(&self.connection, INDEX_COMMITTED, highest)
            }
            Ok(None) => Ok(()),
            Err(error) => Err(self.index_failed(error)),
        }
    }

    /// Waits for the index to finish merging its files, and folds SQLite's
    /// write-ahead log into the database, so that the data directory is the
    /// size it settles at. For a clean stop and for measuring.
    ///
    /// # Errors
    /// When the index or the database refuses.
    pub fn settle_files(&mut self) -> Result<(), StoreError> {
        self.commit_index()?;
        if let Some(index) = self.index.as_mut() {
            index.settle()?;
        }
        self.connection
            .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
        Ok(())
    }

    /// The threads a mailbox shows, newest first: at most `limit`, starting
    /// after `before` (the `last_date` and thread of the last row of the page
    /// before), or from the newest. Snoozes are not looked at.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn list_threads(
        &self,
        mailbox: MailboxId,
        before: Option<(i64, ThreadId)>,
        limit: u32,
    ) -> Result<Vec<ThreadListed>, StoreError> {
        self.list_threads_snoozed(mailbox, before, limit, None, 0)
    }

    /// [`Store::list_threads`], with only the threads a snooze holds at `now`
    /// when `snoozed` is true, and only those it does not when false.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn list_threads_snoozed(
        &self,
        mailbox: MailboxId,
        before: Option<(i64, ThreadId)>,
        limit: u32,
        snoozed: Option<bool>,
        now: i64,
    ) -> Result<Vec<ThreadListed>, StoreError> {
        let (date, thread) = before.map_or((i64::MAX, i64::MAX), |(date, thread)| (date, thread.0));
        // The snoozed threads are few: found from the snoozes, not by
        // walking a mailbox's threads, which may be hundreds of thousands.
        // `CROSS JOIN` keeps SQLite to that order, which it would otherwise
        // change to walk the mailbox's threads by date for the `ORDER BY`
        // (385 ms against 0.1 at 500 000 messages).
        let sql = if snoozed == Some(true) {
            "SELECT DISTINCT thread_place.thread_id, thread_place.last_date, thread_place.messages,
                    thread.messages, thread.attachments, thread.subject, thread.snippet,
                    thread.last_sender, thread_place.unread,
                    (SELECT last.sender_address FROM envelope AS last
                     WHERE last.message_id = thread.last_message)
             FROM snooze
             CROSS JOIN envelope AS snoozed ON snoozed.message_id = snooze.message_id
             CROSS JOIN thread_place ON thread_place.thread_id = snoozed.thread_id
                                    AND thread_place.mailbox_id = ?1
             CROSS JOIN thread ON thread.id = thread_place.thread_id
             WHERE ?5 AND snooze.until > ?6
               AND (thread_place.last_date, thread_place.thread_id) < (?2, ?3)
               AND NOT EXISTS (
                   SELECT 1 FROM envelope AS arrived
                   WHERE arrived.thread_id = snoozed.thread_id
                     AND arrived.message_id > snooze.mark)
             ORDER BY thread_place.last_date DESC, thread_place.thread_id DESC
             LIMIT ?4"
        } else {
            "SELECT thread_place.thread_id, thread_place.last_date, thread_place.messages,
                    thread.messages, thread.attachments, thread.subject, thread.snippet,
                    thread.last_sender, thread_place.unread,
                    (SELECT last.sender_address FROM envelope AS last
                     WHERE last.message_id = thread.last_message)
             FROM thread_place JOIN thread ON thread.id = thread_place.thread_id
             WHERE thread_place.mailbox_id = ?1
               AND (thread_place.last_date, thread_place.thread_id) < (?2, ?3)
               AND (?5 IS NULL OR ?5 = EXISTS (
                   SELECT 1 FROM snooze
                   JOIN envelope AS snoozed ON snoozed.message_id = snooze.message_id
                   WHERE snoozed.thread_id = thread_place.thread_id AND snooze.until > ?6
                     AND NOT EXISTS (
                         SELECT 1 FROM envelope AS arrived
                         WHERE arrived.thread_id = thread_place.thread_id
                           AND arrived.message_id > snooze.mark)))
             ORDER BY thread_place.last_date DESC, thread_place.thread_id DESC
             LIMIT ?4"
        };
        let mut statement = self.connection.prepare_cached(sql)?;
        let rows = statement.query_map(
            params![mailbox.0, date, thread, limit, snoozed, now],
            |row| {
                Ok(ThreadListed {
                    thread: ThreadId(row.get(0)?),
                    last_date: row.get(1)?,
                    shown: count(row.get(2)?),
                    messages: count(row.get(3)?),
                    attachments: count(row.get(4)?),
                    subject: row.get(5)?,
                    snippet: row.get(6)?,
                    last_sender: row.get(7)?,
                    unread: count(row.get(8)?),
                    last_sender_address: row.get::<_, Option<String>>(9)?.unwrap_or_default(),
                })
            },
        )?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// The messages that best match `query`, best first, each with its
    /// thread: at most `limit`, and never more than 1 000. Everything
    /// recorded so far is searched.
    ///
    /// # Errors
    /// [`StoreError::IndexStale`] when the index is older than the tables.
    pub fn search(&mut self, query: &str, limit: u32) -> Result<Vec<Found>, StoreError> {
        self.ensure_index()?;
        self.commit_index()?;
        let Some(index) = self.index.as_ref() else {
            return Err(StoreError::IndexStale);
        };
        let messages = index.search(query, limit.min(SEARCH_LIMIT) as usize)?;
        let mut statement = self.connection.prepare_cached(
            "SELECT envelope.thread_id, envelope.date, thread.subject, envelope.snippet,
                    CASE WHEN envelope.sender_name = '' THEN envelope.sender_address
                         ELSE envelope.sender_name END,
                    envelope.sender_address,
                    (SELECT mailbox.account_id FROM observation
                     JOIN mailbox ON mailbox.id = observation.mailbox_id
                     WHERE observation.message_id = envelope.message_id
                       AND observation.ended_at IS NULL AND mailbox.gone_at IS NULL
                     ORDER BY mailbox.role IN ('junk', 'trash'), mailbox.account_id
                     LIMIT 1)
             FROM envelope JOIN thread ON thread.id = envelope.thread_id
             WHERE envelope.message_id = ?1",
        )?;
        let mut found = Vec::with_capacity(messages.len());
        for message in messages {
            let row = statement
                .query_row([message], |row| {
                    Ok(Found {
                        message: MessageId(message),
                        thread: ThreadId(row.get(0)?),
                        date: row.get(1)?,
                        subject: row.get(2)?,
                        snippet: row.get(3)?,
                        sender: row.get(4)?,
                        sender_address: row.get(5)?,
                        account: row.get(6)?,
                    })
                })
                .optional()?;
            // A document whose row is gone belongs to a rebuild under way.
            found.extend(row);
        }
        Ok(found)
    }

    /// Reads a message back from the log and parses it: the whole message
    /// when it is held, or its parts held, else its headers (or Gmail metadata
    /// headers for header-only mailboxes).
    ///
    /// # Errors
    /// [`StoreError::NotFound`] when not even the headers are held.
    pub fn open_message(&self, message: MessageId) -> Result<Opened, StoreError> {
        let header = self.read_header_fields(message)?;
        let body = self.body_of(message)?;
        Ok(Opened { header, body })
    }

    /// How many threads there are.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn thread_count(&self) -> Result<u64, StoreError> {
        let threads: i64 = self
            .connection
            .query_row("SELECT count(*) FROM thread", [], |row| row.get(0))?;
        Ok(count(threads))
    }

    /// Whether a rebuild was started and has not finished.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn rebuilding(&self) -> Result<bool, StoreError> {
        Ok(rebuild_cursor(&self.connection)?.is_some())
    }

    /// Recomputes every derived table and the index from the log and the
    /// tables that are not derived (the specification's section 4.3), calling
    /// `progress` after each batch. A rebuild that was stopped is carried on
    /// from where it stopped.
    ///
    /// # Errors
    /// When the database, the index or the log's directory refuses. A
    /// message whose bytes cannot be read back is given an empty row that
    /// says so; it does not stop the rebuild.
    pub fn rebuild(
        &mut self,
        now: i64,
        mut progress: impl FnMut(RebuildProgress),
    ) -> Result<RebuildProgress, StoreError> {
        if !self.rebuilding()? {
            self.rebuild_begin()?;
        }
        loop {
            let step = self.rebuild_step(now)?;
            progress(step);
            if step.finished {
                return Ok(step);
            }
        }
    }

    /// Throws away everything derived and marks a rebuild as under way.
    ///
    /// # Errors
    /// When the index's directory cannot be removed or the database refuses.
    pub fn rebuild_begin(&mut self) -> Result<(), StoreError> {
        // The index first. A stop after this leaves an index older than the
        // tables, which is reported, and never tables that claim documents
        // the index lacks.
        if let Some(index) = self.index.take() {
            index.close()?;
        }
        Index::remove(&self.index_directory)?;
        let transaction = self.connection.transaction()?;
        // Capture any derived-source drift before dropping `envelope` so an
        // open reply unit's generation advances before the rebuild re-derives
        // from raw bytes (plugin.spec.md section 9.1).
        super::replysets::sync_source_digests_on(
            &transaction,
            &self.log,
            None,
            super::wall_clock(),
        )?;
        transaction.execute_batch(
            "DELETE FROM part;
             DELETE FROM link;
             DELETE FROM recipient;
             DELETE FROM sender;
             DELETE FROM thread_place;
             DELETE FROM thread;
             DELETE FROM thread_key;
             DELETE FROM envelope;
             DELETE FROM index_pending;",
        )?;
        transaction.execute_batch(super::classes::CLEAR)?;
        transaction.execute_batch(super::stories::CLEAR)?;
        transaction.execute_batch(super::bursts::CLEAR)?;
        set_state(&transaction, REBUILD, 0)?;
        set_state(&transaction, INDEX_COMMITTED, 0)?;
        transaction.commit()?;
        Ok(())
    }

    /// What a message's bytes in the log say: its headers, and its body when
    /// it is held whole or in parts. Bytes that are gone or damaged give
    /// fields that say so; a file system that refuses for the moment is an
    /// error.
    fn read_derivation(
        &self,
        message: i64,
    ) -> Result<(HeaderFields, Option<BodyFields>), StoreError> {
        let header = match self.read_header_fields(MessageId(message)) {
            Ok(fields) => fields,
            Err(error) if unreadable(&error) => HeaderFields {
                unparsed: Some("the headers could not be read from the log"),
                ..HeaderFields::default()
            },
            Err(error) => return Err(error),
        };
        let body = match self.body_of(MessageId(message)) {
            Ok(body) => body,
            Err(error) if unreadable(&error) => Some(BodyFields {
                unparsed: Some("the body could not be read from the log"),
                ..BodyFields::default()
            }),
            Err(error) => return Err(error),
        };
        Ok((header, body))
    }

    /// Derives a message again from its bytes, as a rebuild would: after a
    /// damaged file is repaired, what was derived while it could not be read
    /// is replaced. A message a rebuild under way has not reached is left to
    /// it.
    ///
    /// # Errors
    /// When the log, the database or the index refuses.
    pub(super) fn rederive(&mut self, message: i64, now: i64) -> Result<(), StoreError> {
        let (header, body) = self.read_derivation(message)?;
        self.ensure_index()?;
        let transaction = self.connection.transaction()?;
        let mut touched = Touched::new(rebuild_cursor(&transaction)?);
        if touched.awaits_rebuild(message) {
            return Ok(());
        }
        derive_header(&transaction, message, &header, None, &mut touched)?;
        if let Some(body) = body {
            derive_body(&transaction, message, body, &mut touched)?;
        }
        settle(&transaction, &touched, now)?;
        super::replysets::sync_source_digests_on(
            &transaction,
            &self.log,
            Some(&touched.messages),
            now,
        )?;
        transaction.commit()?;
        self.index_documents(&touched.documents)?;
        Ok(())
    }

    /// How many messages were derived by an older version of the derivation
    /// and wait to be derived again.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn stale_count(&self) -> Result<u64, StoreError> {
        stale_count_on(&self.connection)
    }

    /// Derives again up to `limit` of the messages an older version of the
    /// derivation wrote, newest first, so that the oldest mail waits longest
    /// (the specification's 4.3). Returns how many it derived; 0 when none
    /// are left, or while a rebuild is under way, which derives everything.
    ///
    /// # Errors
    /// When the log, the database or the index refuses.
    pub fn rederive_stale(&mut self, limit: u32, now: i64) -> Result<usize, StoreError> {
        if rebuild_cursor(&self.connection)?.is_some() {
            return Ok(0);
        }
        let messages: Vec<i64> = {
            let mut statement = self.connection.prepare_cached(
                "SELECT message_id FROM envelope WHERE parser < ?1
                 ORDER BY message_id DESC LIMIT ?2",
            )?;
            statement
                .query_map(params![PARSER_VERSION, limit], |row| row.get(0))?
                .collect::<Result<_, _>>()?
        };
        if messages.is_empty() {
            return Ok(0);
        }
        // The bytes are read and parsed before the transaction opens.
        let mut derived = Vec::with_capacity(messages.len());
        for message in &messages {
            let (header, body) = self.read_derivation(*message)?;
            derived.push((*message, header, body));
        }
        self.ensure_index()?;
        let transaction = self.connection.transaction()?;
        let mut touched = Touched::new(None);
        for (message, header, body) in derived {
            derive_header(&transaction, message, &header, None, &mut touched)?;
            if let Some(body) = body {
                derive_body(&transaction, message, body, &mut touched)?;
            }
        }
        settle(&transaction, &touched, now)?;
        super::replysets::sync_source_digests_on(
            &transaction,
            &self.log,
            Some(&touched.messages),
            now,
        )?;
        transaction.commit()?;
        self.index_documents(&touched.documents)?;
        Ok(messages.len())
    }

    /// Derives the next batch of a rebuild under way.
    ///
    /// # Errors
    /// When the database or the index refuses.
    pub fn rebuild_step(&mut self, now: i64) -> Result<RebuildProgress, StoreError> {
        let total: i64 =
            self.connection
                .query_row("SELECT coalesce(max(id), 0) FROM message", [], |row| {
                    row.get(0)
                })?;
        let Some(cursor) = rebuild_cursor(&self.connection)? else {
            return Ok(RebuildProgress {
                done: count(total),
                total: count(total),
                finished: true,
            });
        };
        self.ensure_index()?;
        let messages: Vec<i64> = {
            let mut statement = self
                .connection
                .prepare_cached("SELECT id FROM message WHERE id > ?1 ORDER BY id LIMIT ?2")?;
            statement
                .query_map(params![cursor, REBUILD_BATCH], |row| row.get(0))?
                .collect::<Result<_, _>>()?
        };
        let Some(last) = messages.last().copied() else {
            self.commit_index()?;
            let transaction = self.connection.transaction()?;
            transaction.execute("DELETE FROM engine_state WHERE key = ?1", [REBUILD])?;
            // Every account's bursts, which batches leave while a rebuild
            // runs, and the stories they change.
            let changed = super::bursts::find_all(&transaction)?;
            super::stories::settle(&transaction, &changed, now)?;
            transaction.execute_batch(&super::stories::prune_sql())?;
            note_change(&transaction, now, "rebuilt", 0)?;
            transaction.commit()?;
            return Ok(RebuildProgress {
                done: count(total),
                total: count(total),
                finished: true,
            });
        };

        // The bytes are read and parsed before the transaction opens.
        let mut derived = Vec::with_capacity(messages.len());
        for message in &messages {
            let (header, body) = self.read_derivation(*message)?;
            derived.push((*message, header, body));
        }

        let transaction = self.connection.transaction()?;
        // Nothing awaits this rebuild inside its own batch.
        let mut touched = Touched::new(None);
        for (message, header, body) in derived {
            derive_header(&transaction, message, &header, None, &mut touched)?;
            if let Some(body) = body {
                derive_body(&transaction, message, body, &mut touched)?;
            }
        }
        settle(&transaction, &touched, now)?;
        super::replysets::sync_source_digests_on(
            &transaction,
            &self.log,
            Some(&touched.messages),
            now,
        )?;
        set_state(&transaction, REBUILD, last)?;
        transaction.commit()?;
        self.index_documents(&touched.documents)?;
        Ok(RebuildProgress {
            done: count(last),
            total: count(total),
            finished: false,
        })
    }
}

/// [`Store::stale_count`] on `connection`, for checks inside an open
/// transaction.
pub(super) fn stale_count_on(connection: &rusqlite::Connection) -> Result<u64, StoreError> {
    let stale: i64 = connection.query_row(
        "SELECT count(*) FROM envelope WHERE parser < ?1",
        [PARSER_VERSION],
        |row| row.get(0),
    )?;
    Ok(count(stale))
}
