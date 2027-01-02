//! Removing an account (the specification's section 11, `mail-account-remove`):
//! its mailboxes, what the provider showed in them, and every message no
//! other account's mailbox has shown, with the files in the log only those
//! messages held. Nothing at the provider is touched.

use std::collections::HashSet;

use rusqlite::OptionalExtension;

use super::{AccountId, AccountRow, Store, StoreError, note_change};
use crate::derive;
use crate::log::BlobId;

/// What removing an account would take, for the person to read before they
/// approve it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemovalPreview {
    /// The account.
    pub account: AccountRow,
    /// Its mailboxes.
    pub mailboxes: u64,
    /// The messages no other account shows, which go with it.
    pub messages: u64,
    /// Its drafts, discarded or not, which go with it for good.
    pub drafts: u64,
    /// Its reply sets, which go with it for good.
    pub replysets: u64,
    /// Its sends whose outcome is unknown, whose records go with it.
    pub unknown_sends: u64,
}

/// What removing an account took.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Removed {
    /// Messages removed: those no other account showed.
    pub messages: u64,
    /// Files removed from the log: bytes no message left holds.
    pub files: u64,
    /// Files that could not be removed. Nothing refers to them; they are
    /// left as they are.
    pub files_left: u64,
}

/// The messages any mailbox of the account has shown, now or before, that no
/// other account's mailbox has.
const ONLY_THIS_ACCOUNT: &str = "
    SELECT observation.message_id FROM observation
        JOIN mailbox ON mailbox.id = observation.mailbox_id
        WHERE mailbox.account_id = ?1
    EXCEPT
    SELECT observation.message_id FROM observation
        JOIN mailbox ON mailbox.id = observation.mailbox_id
        WHERE mailbox.account_id <> ?1";

/// Operations that removal deletes, including chains of undo.
const GOING: &str = "WITH RECURSIVE going (id) AS (
                 SELECT operation_id FROM operation_item
                 WHERE mailbox_id IN (SELECT id FROM mailbox WHERE account_id = ?1)
                    OR to_mailbox_id IN (SELECT id FROM mailbox WHERE account_id = ?1)
                 UNION
                 SELECT operation.id FROM operation JOIN going ON operation.undo_of = going.id
             )";

impl Store {
    pub(crate) fn removal_operations(
        &self,
        account: AccountId,
    ) -> Result<HashSet<i64>, StoreError> {
        let mut statement = self
            .connection
            .prepare(&format!("{GOING} SELECT id FROM going"))?;
        Ok(statement
            .query_map([account.0], |row| row.get(0))?
            .collect::<Result<_, _>>()?)
    }

    /// What removing `account` would take, or `None` when there is no such
    /// account.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn removal_preview(
        &self,
        account: AccountId,
    ) -> Result<Option<RemovalPreview>, StoreError> {
        let Some(row) = self.accounts()?.into_iter().find(|row| row.id == account) else {
            return Ok(None);
        };
        let mailboxes: i64 = self.connection.query_row(
            "SELECT count(*) FROM mailbox WHERE account_id = ?1",
            [account.0],
            |row| row.get(0),
        )?;
        let messages: i64 = self.connection.query_row(
            &format!("SELECT count(*) FROM ({ONLY_THIS_ACCOUNT})"),
            [account.0],
            |row| row.get(0),
        )?;
        let drafts: i64 = self.connection.query_row(
            "SELECT count(*) FROM draft WHERE account_id = ?1",
            [account.0],
            |row| row.get(0),
        )?;
        let replysets: i64 = self.connection.query_row(
            "SELECT count(*) FROM replyset WHERE account_id = ?1",
            [account.0],
            |row| row.get(0),
        )?;
        let unknown_sends: i64 = self.connection.query_row(
            "SELECT count(*) FROM outbound WHERE account_id = ?1 AND state = 'unknown'",
            [account.0],
            |row| row.get(0),
        )?;
        Ok(Some(RemovalPreview {
            account: row,
            mailboxes: u64::try_from(mailboxes).unwrap_or(0),
            messages: u64::try_from(messages).unwrap_or(0),
            drafts: u64::try_from(drafts).unwrap_or(0),
            replysets: u64::try_from(replysets).unwrap_or(0),
            unknown_sends: u64::try_from(unknown_sends).unwrap_or(0),
        }))
    }

    /// Removes `account`: its mailboxes, what the provider showed in them,
    /// and every message no other account's mailbox has shown, then the
    /// files in the log that only those messages held.
    ///
    /// Everything derived is thrown away first and a rebuild is marked as
    /// under way ([`Store::rebuild_begin`]), so that nothing derived refers
    /// to what goes and the rebuild derives what is left. The rows go in one
    /// transaction; the files after it, so a stop between leaves files that
    /// nothing refers to, never a row whose file is gone.
    ///
    /// # Errors
    /// [`StoreError::NotFound`] when there is no such account, and when the
    /// database or the index refuses.
    pub fn remove_account(&mut self, account: AccountId, now: i64) -> Result<Removed, StoreError> {
        let exists = self
            .connection
            .query_row("SELECT 1 FROM account WHERE id = ?1", [account.0], |_| {
                Ok(())
            })
            .optional()?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound("account"));
        }
        if self.has_sending_outbound(account)? {
            return Err(StoreError::Sending);
        }
        self.rebuild_begin()?;
        let transaction = self.connection.transaction()?;
        transaction.execute_batch(
            "CREATE TEMP TABLE IF NOT EXISTS removing_message (id INTEGER PRIMARY KEY);
             DELETE FROM removing_message;",
        )?;
        transaction.execute(
            &format!("INSERT INTO removing_message (id) {ONLY_THIS_ACCOUNT}"),
            [account.0],
        )?;
        let messages: i64 =
            transaction.query_row("SELECT count(*) FROM removing_message", [], |row| {
                row.get(0)
            })?;
        // The files only the messages that go hold.
        let blobs: Vec<Vec<u8>> = {
            let mut statement = transaction.prepare(
                "SELECT blob FROM held WHERE message_id IN (SELECT id FROM removing_message)
                 EXCEPT
                 SELECT blob FROM held WHERE message_id NOT IN (SELECT id FROM removing_message)",
            )?;
            statement
                .query_map([], |row| row.get(0))?
                .collect::<Result<_, _>>()?
        };
        transaction.execute_batch(
            "DELETE FROM held WHERE message_id IN (SELECT id FROM removing_message);
             DELETE FROM refetch WHERE message_id IN (SELECT id FROM removing_message);
             DELETE FROM body_missing WHERE message_id IN (SELECT id FROM removing_message);
             DELETE FROM structure WHERE message_id IN (SELECT id FROM removing_message);",
        )?;
        // A selection that holds any of the account's mail no longer counts
        // what it counted: it goes whole, with what it froze.
        transaction.execute(
            "DELETE FROM selection WHERE id IN
                 (SELECT selection_id FROM selection_item WHERE mailbox_id IN
                      (SELECT id FROM mailbox WHERE account_id = ?1))",
            [account.0],
        )?;
        // So does an operation that acted on it, or put mail there: its
        // places name mailboxes that are gone, and it can be neither resumed
        // nor undone. An undo of one acts on the same mail, and goes with it,
        // and so do the undos of that undo: one dismissed or expired as a
        // proposal kept no items to find it by, only what it would undo.
        transaction.execute(
            &format!("{GOING} DELETE FROM operation WHERE id IN (SELECT id FROM going)"),
            [account.0],
        )?;
        transaction.execute(
            "DELETE FROM observation WHERE mailbox_id IN
                 (SELECT id FROM mailbox WHERE account_id = ?1)",
            [account.0],
        )?;
        transaction.execute(
            "DELETE FROM unreturned WHERE mailbox_id IN
                 (SELECT id FROM mailbox WHERE account_id = ?1)",
            [account.0],
        )?;
        transaction.execute("DELETE FROM mailbox WHERE account_id = ?1", [account.0])?;
        // The account's reply sets, outbound records and drafts go with it:
        // nothing could send them. Another account's draft or reply set reply
        // that references mail that goes keeps its text and clears the message
        // link; a snooze on mail that goes goes.
        transaction.execute("DELETE FROM replyset WHERE account_id = ?1", [account.0])?;
        transaction.execute("DELETE FROM outbound WHERE account_id = ?1", [account.0])?;
        transaction.execute("DELETE FROM draft WHERE account_id = ?1", [account.0])?;
        transaction.execute(
            "DELETE FROM account_policy WHERE account_id = ?1",
            [account.0],
        )?;
        let cleared_drafts: Vec<i64> = {
            let mut stmt = transaction.prepare(
                "SELECT id FROM draft
                 WHERE answers_message_id IN (SELECT id FROM removing_message)",
            )?;
            let rows = stmt.query_map([], |row| row.get(0))?;
            rows.collect::<Result<_, _>>()?
        };
        transaction.execute_batch(
            "UPDATE draft SET answers_message_id = NULL, revision = revision + 1
                 WHERE answers_message_id IN (SELECT id FROM removing_message);
             UPDATE replyset_reply SET message_id = NULL
                 WHERE message_id IN (SELECT id FROM removing_message);
             DELETE FROM snooze WHERE message_id IN (SELECT id FROM removing_message);
             UPDATE record SET superseded_by = NULL, state = 'withdrawn'
                 WHERE message_id IN (SELECT id FROM removing_message)
                   AND superseded_by IS NOT NULL;
             DELETE FROM record WHERE message_id IN (SELECT id FROM removing_message);
             DELETE FROM proposed_story_member
                 WHERE message_id IN (SELECT id FROM removing_message);
             UPDATE proposed_story SET
                 messages = (SELECT count(*) FROM proposed_story_member
                             WHERE proposed_story_member.story_id = proposed_story.id),
                 first_date = coalesce(
                     (SELECT min(date) FROM proposed_story_member
                      WHERE proposed_story_member.story_id = proposed_story.id),
                     first_date
                 ),
                 last_date = coalesce(
                     (SELECT max(date) FROM proposed_story_member
                      WHERE proposed_story_member.story_id = proposed_story.id),
                     last_date
                 );
             DELETE FROM proposed_story WHERE messages = 0;",
        )?;
        transaction.execute_batch(
            "DELETE FROM message WHERE id IN (SELECT id FROM removing_message);
             DELETE FROM removing_message;",
        )?;
        // SQLite gives a removed message's id again to the next message, so
        // a snooze's mark (the highest id when it was set) comes down to the
        // highest id left: every message after is above it again.
        transaction.execute(
            "UPDATE snooze SET mark = min(mark, (SELECT coalesce(max(id), 0) FROM message))",
            [],
        )?;
        transaction.execute("DELETE FROM account WHERE id = ?1", [account.0])?;
        // Refresh fixed recipient bases on surviving drafts after the removed
        // account and its mailboxes are deleted, deriving surviving `own` and
        // `written-to` evidence directly from surviving accounts, decisions,
        // and held sent-mailbox headers (independent of the cleared derived
        // tables). Skip header decompression when no surviving drafts exist.
        let has_surviving_drafts: bool =
            transaction.query_row("SELECT EXISTS (SELECT 1 FROM draft)", [], |row| row.get(0))?;
        if has_surviving_drafts {
            let (surviving_own, surviving_written) =
                surviving_mail_evidence(&transaction, &self.log)?;
            super::drafts::refresh_draft_bases_after_account_remove(
                &transaction,
                &cleared_drafts,
                &surviving_own,
                &surviving_written,
            )?;
        }
        note_change(&transaction, now, "account-removed", account.0)?;
        transaction.commit()?;
        let _ = self.collect_files();
        let mut removed = Removed {
            messages: u64::try_from(messages).unwrap_or(0),
            files: 0,
            files_left: 0,
        };
        for blob in blobs {
            let Some(id) = BlobId::from_bytes(&blob) else {
                continue;
            };
            match self.log.remove(id) {
                Ok(true) => removed.files += 1,
                Ok(false) => {}
                Err(_) => removed.files_left += 1,
            }
        }
        Ok(removed)
    }
}

/// Derives surviving `own` and `written-to` addresses from surviving accounts,
/// `sender_decision = 'mine'` rows, and held headers of messages in surviving
/// `sent` mailboxes (independent of derived tables cleared by `rebuild_begin`).
fn surviving_mail_evidence(
    connection: &rusqlite::Connection,
    log: &crate::log::Log,
) -> Result<(HashSet<String>, HashSet<String>), StoreError> {
    const HEADER_READ_LIMIT: u64 = 1024 * 1024;
    let mut own = HashSet::new();
    {
        let mut stmt = connection.prepare(
            "SELECT lower(address) FROM account
             UNION
             SELECT lower(address) FROM sender_decision WHERE decision = 'mine'",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        for addr in rows {
            let addr = addr?;
            if !addr.is_empty() {
                own.insert(addr);
            }
        }
    }
    let mut written = HashSet::new();
    let blobs: Vec<Vec<u8>> = {
        let mut stmt = connection.prepare(
            "SELECT DISTINCT held.blob
             FROM mailbox AS sent
             JOIN observation AS mine ON mine.mailbox_id = sent.id
             JOIN held ON held.message_id = mine.message_id
             WHERE sent.role = 'sent'
               AND held.part = (
                   SELECT part FROM held AS h2
                   WHERE h2.message_id = mine.message_id
                     AND h2.part IN ('header', 'whole')
                   ORDER BY CASE h2.part WHEN 'header' THEN 0 ELSE 1 END
                   LIMIT 1
               )",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, Vec<u8>>(0))?;
        rows.collect::<Result<_, _>>()?
    };
    for raw in blobs {
        let Some(blob_id) = BlobId::from_bytes(&raw) else {
            continue;
        };
        let Ok(header_bytes) = log.get(blob_id, HEADER_READ_LIMIT) else {
            continue;
        };
        let fields = derive::header_fields(&header_bytes);
        let sender = if fields.resent_from.is_empty() {
            fields.sender_address
        } else {
            fields.resent_from
        };
        if !sender.is_empty() {
            own.insert(sender);
        }
        for recipient in fields.recipients {
            if !recipient.is_empty() {
                written.insert(recipient);
            }
        }
    }
    Ok((own, written))
}

/// Every table that refers to a message, a mailbox or an account, and what
/// removing an account does with it. A table added later fails the test
/// below until removal handles it.
#[cfg(test)]
const HANDLED: &[(&str, &str)] = &[
    // Not derived: removed here.
    ("held", "message"),
    ("refetch", "message"),
    ("body_missing", "message"),
    ("structure", "message"),
    ("observation", "message"),
    ("observation", "mailbox"),
    ("unreturned", "mailbox"),
    ("mailbox", "account"),
    ("selection_item", "message"),
    ("selection_item", "mailbox"),
    ("operation_item", "message"),
    ("draft", "account"),
    ("draft", "message"),
    ("outbound", "account"),
    ("replyset", "account"),
    ("replyset_reply", "message"),
    ("snooze", "message"),
    ("record", "message"),
    ("account_policy", "account"),
    ("proposed_story_member", "message"),
    // Twice: where the message was, and where it goes.
    ("operation_item", "mailbox"),
    ("operation_item", "mailbox"),
    // Derived: emptied by the rebuild that removal begins.
    ("envelope", "message"),
    ("part", "message"),
    ("link", "message"),
    ("recipient", "message"),
    ("screening", "message"),
    ("story_member", "message"),
    ("first_contact", "message"),
    ("burst_message", "message"),
    ("thread_place", "mailbox"),
];

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::HANDLED;

    #[test]
    fn removal_handles_every_table_that_refers_to_what_it_removes() {
        let directory = tempfile::tempdir().unwrap();
        let home = crate::home::Home::at(directory.path().join("data"));
        let store = crate::store::Store::open(&home).unwrap();
        let mut referring = Vec::new();
        let tables: Vec<String> = {
            let mut statement = store
                .connection
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .unwrap();
            statement
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        for table in tables {
            let mut statement = store
                .connection
                .prepare("SELECT \"table\" FROM pragma_foreign_key_list(?1)")
                .unwrap();
            let targets: Vec<String> = statement
                .query_map([&table], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            for target in targets {
                if ["message", "mailbox", "account"].contains(&target.as_str()) {
                    referring.push((table.clone(), target));
                }
            }
        }
        let mut handled: Vec<(String, String)> = HANDLED
            .iter()
            .map(|(table, target)| ((*table).to_string(), (*target).to_string()))
            .collect();
        handled.sort();
        referring.sort();
        assert_eq!(referring, handled);
    }
}
