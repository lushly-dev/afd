//! Who a reply set's replies go to (engine.spec.md 10.3): the one rule that
//! reads a recipient from its source message, used when the set is made and
//! again before it is previewed or sent, so that a reply never goes to an
//! address its source message no longer gives.

use rusqlite::Connection;

use super::replysets::{ReplyRow, ReplySetDetail};
use super::{MessageId, Store, StoreError, read_header_block_readonly_on};
use crate::derive;
use crate::drafts::address;
use crate::log::Log;

/// The first `From` address of a header block, as written: the local part's
/// case is kept (RFC 5321), which `envelope.sender_address`, lowercased in
/// full for sender grouping, does not. `None` when the engine cannot read the
/// block, an empty one included; `Some(None)` when it can and the block gives
/// no address.
#[allow(clippy::option_option)]
fn from_address(block: &[u8]) -> Option<Option<String>> {
    if block.trim_ascii().is_empty() || block.len() > derive::HEADER_LIMIT {
        return None;
    }
    let parsed = mail_parser::MessageParser::new().parse_headers(block)?;
    Some(
        parsed
            .from()
            .and_then(|from| from.first())
            .and_then(|mailbox| mailbox.address())
            .map(str::to_string),
    )
}

/// The recipient a new reply gets: the source message's `From` as its header
/// `block` writes it, or `envelope`'s sender where the block cannot be read.
/// `None` when that is not a plain ASCII address. A block that can be read and
/// gives no address has none, whatever `envelope` holds: [`has_changed`] would
/// refuse every send to it.
pub(super) fn recipient(block: Option<&[u8]>, envelope: &str) -> Option<String> {
    match block.and_then(from_address) {
        Some(written) => address(&written?),
        None => address(envelope),
    }
}

/// Whether `reply`'s source message can be read and no longer gives the
/// recipient stored with the reply. Addresses are compared as the engine
/// compares senders, without regard to case. A source message that is gone,
/// not held or not readable changes nothing.
///
/// `envelope` is not asked: it is derived from the same header block, and may
/// still be of the reading before.
fn has_changed(connection: &Connection, log: &Log, reply: &ReplyRow) -> Result<bool, StoreError> {
    let Some(message) = reply.message else {
        return Ok(false);
    };
    let block = match read_header_block_readonly_on(connection, log, MessageId(message)) {
        Ok(block) => block,
        Err(StoreError::NotFound(_) | StoreError::Log(_)) => return Ok(false),
        Err(error) => return Err(error),
    };
    let Some(written) = from_address(&block) else {
        return Ok(false);
    };
    Ok(!written
        .as_deref()
        .and_then(address)
        .is_some_and(|now| now.eq_ignore_ascii_case(&reply.recipient_address)))
}

/// The replies a send of `detail`, of `named` when given, would send whose
/// recipient [`has_changed`], by id in the set's order.
pub(super) fn changed_recipients_on(
    connection: &Connection,
    log: &Log,
    detail: &ReplySetDetail,
    named: Option<&[i64]>,
) -> Result<Vec<i64>, StoreError> {
    let mut changed = Vec::new();
    for reply in detail.to_send(named) {
        if has_changed(connection, log, reply)? {
            changed.push(reply.id);
        }
    }
    Ok(changed)
}

impl Store {
    /// The replies a send of `detail`, of `named` when given, would send
    /// whose source message can be read and no longer gives the recipient
    /// stored with the reply, by id. A send with any is refused.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn changed_recipients(
        &self,
        detail: &ReplySetDetail,
        named: Option<&[i64]>,
    ) -> Result<Vec<i64>, StoreError> {
        changed_recipients_on(&self.connection, &self.log, detail, named)
    }
}
