//! What a change of step D1 shows in the store at an account whose
//! mailboxes are labels (Gmail), as the next pass would find it: All Mail,
//! labels Gmail never takes off, and flags that are the message's own.

use rusqlite::{OptionalExtension, Transaction};

use rusqlite::params;

use super::derived::{Touched, touch_place};
use super::operations::{end_shown, show_copy};
use super::{
    Kept, OperationItem, SelectionItem, Store, StoreError, flags_after, flags_json, note_change,
};

impl Store {
    /// Every place the store shows message `message` in now, trash and junk
    /// included, in mailboxes the provider still lists.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn current_places(&self, message: i64) -> Result<Vec<SelectionItem>, StoreError> {
        let mut statement = self.connection.prepare_cached(
            "SELECT observation.mailbox_id, observation.validity, observation.provider_id
             FROM observation JOIN mailbox ON mailbox.id = observation.mailbox_id
             WHERE observation.message_id = ?1 AND observation.ended_at IS NULL
               AND mailbox.gone_at IS NULL AND observation.validity = mailbox.validity
             ORDER BY 1, 2, 3",
        )?;
        let rows = statement.query_map([message], |row| {
            Ok(SelectionItem {
                mailbox: row.get(0)?,
                validity: row.get(1)?,
                provider_id: row.get(2)?,
                message: Some(message),
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }
}

/// Whether mailbox `mailbox` is of an account whose mailboxes are labels.
fn labelled(transaction: &Transaction<'_>, mailbox: i64) -> Result<bool, StoreError> {
    let provider: Option<String> = transaction
        .one(
            "SELECT account.provider FROM mailbox JOIN account ON account.id = mailbox.account_id
             WHERE mailbox.id = ?1",
            [mailbox],
            |row| row.get(0),
        )
        .optional()?;
    Ok(provider.is_some_and(|provider| crate::provider::labels_are_mailboxes(&provider)))
}

fn role(transaction: &Transaction<'_>, mailbox: i64) -> Result<Option<String>, StoreError> {
    Ok(transaction
        .one("SELECT role FROM mailbox WHERE id = ?1", [mailbox], |row| {
            row.get(0)
        })
        .optional()?)
}

fn away(role: Option<&str>) -> bool {
    matches!(role, Some("trash" | "junk"))
}

/// Ends what a moved message's mailbox showed, and returns the date the
/// provider gave it there. At a labels account, All Mail is no label: a
/// move out of it into anything but trash or junk only adds a label, and
/// the message stays in All Mail; and Gmail never takes `SENT` off, so a
/// message moved from the sent mailbox stays there too.
pub(super) fn end_moved(
    transaction: &Transaction<'_>,
    item: &OperationItem,
    now: i64,
    touched: &mut Touched,
) -> Result<Option<i64>, StoreError> {
    let to_role = item
        .to_mailbox
        .map(|to| role(transaction, to))
        .transpose()?
        .flatten();
    let stays = match role(transaction, item.mailbox)?.as_deref() {
        Some("all") => !away(to_role.as_deref()),
        Some("sent") => true,
        _ => false,
    } && labelled(transaction, item.mailbox)?;
    if !stays {
        return end_shown(transaction, item, now, touched);
    }
    Ok(transaction
        .one(
            "SELECT internal_date FROM observation
             WHERE mailbox_id = ?1 AND validity = ?2 AND provider_id = ?3 AND ended_at IS NULL",
            rusqlite::params![item.mailbox, item.validity, item.provider_id],
            |row| row.get(0),
        )
        .optional()?
        .flatten())
}

/// Shows a moved message where it went, and in or out of All Mail with it.
pub(super) fn show_moved(
    transaction: &Transaction<'_>,
    item: &OperationItem,
    internal_date: Option<i64>,
    now: i64,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    show_copy(transaction, item, internal_date, now, touched)?;
    follow(transaction, item, internal_date, now, touched)
}

/// At a labels account with an All Mail (Gmail's, where a mailbox is a label and a
/// message keeps one id in all of them), All Mail holds every message not
/// in spam or trash, and so does a category (`CATEGORY_*`), though Gmail
/// keeps the label. A move into trash or junk takes the message out of
/// them, and a move out of them puts it back, as the next pass would find:
/// into All Mail always, and into each category it left while it was away.
fn follow(
    transaction: &Transaction<'_>,
    item: &OperationItem,
    internal_date: Option<i64>,
    now: i64,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    let Some(to) = item.to_mailbox else {
        return Ok(());
    };
    let (from_role, to_role) = (role(transaction, item.mailbox)?, role(transaction, to)?);
    if away(from_role.as_deref()) == away(to_role.as_deref()) || !labelled(transaction, to)? {
        return Ok(());
    }
    let Some(provider_id) = item.to_provider_id.clone() else {
        return Ok(());
    };
    let going = away(to_role.as_deref());
    // When it went away: when the store took it out of All Mail, which a
    // move into trash or junk, or a pass that found it there, does at once
    // with its categories. A mark or a move between trash and junk while
    // it is away leaves that moment as it was. If All Mail is the target,
    // show_moved has already added a new, open observation there.
    let away_since: Option<i64> = if going {
        None
    } else {
        transaction
            .one(
                "SELECT observation.ended_at FROM observation
                 JOIN mailbox ON mailbox.id = observation.mailbox_id
                 WHERE mailbox.role = 'all' AND mailbox.gone_at IS NULL
                   AND mailbox.account_id = (SELECT account_id FROM mailbox WHERE id = ?1)
                   AND observation.validity = mailbox.validity
                   AND observation.provider_id = ?2
                   AND observation.ended_at IS NOT NULL
                 ORDER BY observation.id DESC LIMIT 1",
                params![to, provider_id],
                |row| row.get(0),
            )
            .optional()?
    };
    let mut statement = transaction.prepare_cached(
        "SELECT mailbox.id, mailbox.validity, mailbox.role = 'all',
                (SELECT ended_by = 'removed' AND ended_at >= ?3 FROM observation
                 WHERE observation.mailbox_id = mailbox.id
                   AND observation.validity = mailbox.validity
                   AND observation.provider_id = ?2
                 ORDER BY observation.id DESC LIMIT 1)
         FROM mailbox
         WHERE gone_at IS NULL
           AND account_id = (SELECT account_id FROM mailbox WHERE id = ?1)
           AND (role = 'all' OR provider_key LIKE 'CATEGORY\\_%' ESCAPE '\\')",
    )?;
    let places: Vec<(i64, String, bool, Option<bool>)> = statement
        .query_map(
            params![to, provider_id, away_since.unwrap_or(i64::MAX)],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?
        .collect::<Result<_, _>>()?;
    for (mailbox, validity, all, left_while_away) in places {
        let there = OperationItem {
            mailbox,
            validity: validity.clone(),
            provider_id: provider_id.clone(),
            to_mailbox: Some(mailbox),
            to_validity: Some(validity),
            to_provider_id: Some(provider_id.clone()),
            ..item.clone()
        };
        if going {
            end_shown(transaction, &there, now, touched)?;
        } else if all || left_while_away == Some(true) {
            show_copy(transaction, &there, internal_date, now, touched)?;
        }
    }
    Ok(())
}

/// Shows the flags a mark set. At a labels account the flags are the
/// message's, not a label's, so every place of it shows them.
pub(super) fn show_flags(
    transaction: &Transaction<'_>,
    item: &OperationItem,
    now: i64,
    touched: &mut Touched,
) -> Result<(), StoreError> {
    let (Some(before), Some(wanted)) = (&item.flags_before, &item.flags_wanted) else {
        return Ok(());
    };
    let flags = flags_json(&flags_after(before, wanted));
    let sql = if labelled(transaction, item.mailbox)? {
        "SELECT observation.id, observation.mailbox_id, observation.message_id, observation.flags
         FROM observation JOIN mailbox ON mailbox.id = observation.mailbox_id
         WHERE mailbox.account_id = (SELECT account_id FROM mailbox WHERE id = ?1)
           AND observation.provider_id = ?3 AND observation.ended_at IS NULL"
    } else {
        "SELECT id, mailbox_id, message_id, flags FROM observation
         WHERE mailbox_id = ?1 AND validity = ?2 AND provider_id = ?3 AND ended_at IS NULL"
    };
    let mut statement = transaction.prepare_cached(sql)?;
    let current: Vec<(i64, i64, i64, String)> = statement
        .query_map(
            params![item.mailbox, item.validity, item.provider_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )?
        .collect::<Result<_, _>>()?;
    for (observation, mailbox, message, had) in current {
        if had == flags {
            continue;
        }
        transaction.run(
            "UPDATE observation SET ended_at = ?2, ended_by = 'superseded' WHERE id = ?1",
            params![observation, now],
        )?;
        transaction.run(
            "INSERT INTO observation
                 (message_id, mailbox_id, validity, provider_id, provider_thread, flags,
                  internal_date, seen_at)
             SELECT message_id, mailbox_id, validity, provider_id, provider_thread, ?2,
                    internal_date, ?3
             FROM observation WHERE id = ?1",
            params![observation, flags, now],
        )?;
        note_change(
            transaction,
            now,
            "observation",
            transaction.last_insert_rowid(),
        )?;
        touch_place(transaction, mailbox, message, touched)?;
    }
    Ok(())
}
