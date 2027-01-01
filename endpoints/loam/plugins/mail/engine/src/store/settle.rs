//! Settling a send of unknown outcome (the app's amendment, E7; step F7h;
//! the specification's 9.5 and 10.3). Not derived: what it changes survives
//! a rebuild.
//!
//! An attempt in `outbound` whose connection dropped after the hand-over is
//! `unknown` and is never retried by the engine. The person, having looked
//! at their sent mail, says whether it went:
//!
//! - it went: the attempt is `sent`, and its draft `sent`, or its reply
//!   `sent` with its set `sent` or `partial` as its replies then stand;
//! - it did not go: the attempt is `failed`, and its draft returns to open,
//!   or its reply to `failed` (sent again by the set's next send) with its
//!   set `open` or `partial`.
//!
//! Either way the draft's or the set's revision rises, so a send approved
//! before names a revision that is no longer current (`PREVIEW_CHANGED`)
//! and a new send needs a new approval. An unsubscribe attempt
//! (`kind = 'unsubscribe'`) has nothing to reopen: only the attempt changes.
//! Each settles in one transaction, and only an attempt still `unknown`.

use rusqlite::{OptionalExtension, Transaction, params};

use super::{AccountId, OutboundState, ReplySendState, ReplySetDetail, Store, StoreError};

/// The engine's own words on an attempt the person said did not go.
const DID_NOT_GO: &str = "the person said this send did not go";

/// The reply set and reply an attempt sent: `mail-status`'s lookup.
const REPLY_OF_ATTEMPT: &str = "SELECT replyset_id, id FROM replyset_reply WHERE outbound_id = ?1";

/// The reply an attempt left `unknown`, with its set: settling's lookup.
const UNKNOWN_REPLY_OF_ATTEMPT: &str = "SELECT id, replyset_id FROM replyset_reply
             WHERE outbound_id = ?1 AND send_state = 'unknown'";

/// Every query by attempt, named, for the store's query-plan test.
#[cfg(test)]
pub(super) fn every_query() -> [(&'static str, &'static str); 2] {
    [
        ("reply of attempt", REPLY_OF_ATTEMPT),
        ("unknown reply of attempt", UNKNOWN_REPLY_OF_ATTEMPT),
    ]
}

/// A draft an attempt settled, as it stands after.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledDraft {
    /// Its id.
    pub draft: i64,
    /// `sent`, or `open` again.
    pub state: &'static str,
    /// Its new revision.
    pub revision: i64,
}

/// A reply an attempt settled, and its set as it stands after.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettledReply {
    /// The reply set's id.
    pub replyset: i64,
    /// The reply's id.
    pub reply: i64,
    /// The reply's send state: `sent`, or `failed`, which the set's next
    /// send sends again.
    pub reply_state: &'static str,
    /// The set's state: `sent`, `partial`, `open`, or `unknown` while
    /// another of its replies is.
    pub state: String,
    /// The set's new revision.
    pub revision: i64,
}

/// What settling an attempt changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settled {
    /// The attempt's id.
    pub outbound: i64,
    /// The account that sent it.
    pub account: AccountId,
    /// `draft`, `replyset` or `unsubscribe`.
    pub kind: String,
    /// `sent` or `failed`.
    pub state: OutboundState,
    /// The draft it came from, when it came from one that is still kept.
    pub draft: Option<SettledDraft>,
    /// The reply it sent, when it sent one that is still kept.
    pub reply: Option<SettledReply>,
}

impl Store {
    /// Settles the attempt `outbound`, which must be `unknown`: `went`
    /// says whether the person found it sent. Returns `None`, changing
    /// nothing, when no attempt with that id is `unknown`.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn settle_outbound(
        &mut self,
        outbound: i64,
        went: bool,
        now: i64,
    ) -> Result<Option<Settled>, StoreError> {
        let transaction = self.connection.transaction()?;
        let row: Option<(i64, String, Option<i64>)> = transaction
            .query_row(
                "SELECT account_id, kind, draft_id FROM outbound
                 WHERE id = ?1 AND state = 'unknown'",
                [outbound],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((account, kind, draft)) = row else {
            return Ok(None);
        };
        let (state, error) = if went {
            (OutboundState::Sent, None)
        } else {
            (OutboundState::Failed, Some(DID_NOT_GO))
        };
        let changed = transaction.execute(
            "UPDATE outbound SET state = ?2, error = ?3 WHERE id = ?1 AND state = 'unknown'",
            params![outbound, state.as_str(), error],
        )?;
        if changed != 1 {
            return Ok(None);
        }
        let draft = match (kind.as_str(), draft) {
            ("draft", Some(draft)) => settle_draft(&transaction, draft, went, now)?,
            _ => None,
        };
        let reply = if kind == "replyset" {
            settle_reply(&transaction, outbound, went, now)?
        } else {
            None
        };
        transaction.commit()?;
        if went && draft.is_some() {
            let _ = self.collect_files();
        }
        Ok(Some(Settled {
            outbound,
            account: AccountId(account),
            kind,
            state,
            draft,
            reply,
        }))
    }

    /// The reply set and reply that attempt `outbound` sent, while that reply
    /// is kept: what `mail-status` names beside a reply set's attempt.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn reply_of_attempt(&self, outbound: i64) -> Result<Option<(i64, i64)>, StoreError> {
        Ok(self
            .connection
            .query_row(REPLY_OF_ATTEMPT, [outbound], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .optional()?)
    }
}

/// The draft of a settled attempt: `sent`, or open again, at a new revision.
fn settle_draft(
    transaction: &Transaction<'_>,
    draft: i64,
    went: bool,
    now: i64,
) -> Result<Option<SettledDraft>, StoreError> {
    let (send_state, state) = if went {
        ("sent", "sent")
    } else {
        ("none", "open")
    };
    let changed = transaction.execute(
        "UPDATE draft SET send_state = ?2, revision = revision + 1, updated_at = ?3
         WHERE id = ?1 AND send_state = 'unknown'",
        params![draft, send_state, now],
    )?;
    if changed != 1 {
        return Ok(None);
    }
    let revision: i64 =
        transaction.query_row("SELECT revision FROM draft WHERE id = ?1", [draft], |row| {
            row.get(0)
        })?;
    Ok(Some(SettledDraft {
        draft,
        state,
        revision,
    }))
}

/// The reply of a settled attempt, and its set as its replies then stand,
/// at a new revision.
fn settle_reply(
    transaction: &Transaction<'_>,
    outbound: i64,
    went: bool,
    now: i64,
) -> Result<Option<SettledReply>, StoreError> {
    let found: Option<(i64, i64)> = transaction
        .query_row(UNKNOWN_REPLY_OF_ATTEMPT, [outbound], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()?;
    let Some((reply, replyset)) = found else {
        return Ok(None);
    };
    let reply_state = if went { "sent" } else { "failed" };
    transaction.execute(
        "UPDATE replyset_reply SET send_state = ?2, updated_at = ?3 WHERE id = ?1",
        params![reply, reply_state, now],
    )?;
    let (total, sent, unknown): (i64, i64, i64) = transaction.query_row(
        "SELECT count(*),
                coalesce(sum(CASE WHEN send_state = 'sent' THEN 1 ELSE 0 END), 0),
                coalesce(sum(CASE WHEN send_state = 'unknown' THEN 1 ELSE 0 END), 0)
         FROM replyset_reply WHERE replyset_id = ?1",
        [replyset],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )?;
    let state = if unknown > 0 {
        "unknown"
    } else if sent == total {
        "sent"
    } else if sent > 0 {
        "partial"
    } else {
        "open"
    };
    transaction.execute(
        "UPDATE replyset SET state = ?2, revision = revision + 1, updated_at = ?3
         WHERE id = ?1 AND state <> 'sending'",
        params![replyset, state, now],
    )?;
    let (state, revision): (String, i64) = transaction.query_row(
        "SELECT state, revision FROM replyset WHERE id = ?1",
        [replyset],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(Some(SettledReply {
        replyset,
        reply,
        reply_state,
        state,
        revision,
    }))
}

impl ReplySetDetail {
    /// The attempt of the set's first reply of unknown outcome, read with
    /// the set: the one a refusal of the set names for settling.
    #[must_use]
    pub fn unknown_attempt(&self) -> Option<i64> {
        self.replies
            .iter()
            .find(|reply| reply.send_state == ReplySendState::Unknown)
            .and_then(|reply| reply.outbound)
    }
}
