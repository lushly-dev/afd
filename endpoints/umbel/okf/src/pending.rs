//! Whether an index is behind the documents, for the plugins that warn `INDEX_STALE`.

use umbel_store::{Change, ChangeKind, MAX_CHANGES_LIMIT, Rev};

/// Whether the caller can see a document change the index has not caught up with, and the
/// highest revision of any change they can read after `applied`. `changes(after, limit)` reads
/// one page of the caller's readable changes; pages are read until one is short.
///
/// # Errors
/// The first error `changes` returns.
pub fn pending<E>(
    applied: Rev,
    changes: impl Fn(Rev, u32) -> Result<Vec<Change>, E>,
) -> Result<(bool, Rev), E> {
    let mut stale = false;
    let mut head = applied;
    loop {
        let page = changes(head, MAX_CHANGES_LIMIT)?;
        stale = stale
            || page
                .iter()
                .any(|change| matches!(change.kind, ChangeKind::Put | ChangeKind::Delete));
        let Some(last) = page.last() else {
            return Ok((stale, head));
        };
        if last.rev <= head {
            return Ok((stale, head));
        }
        head = last.rev;
        if page.len() < MAX_CHANGES_LIMIT as usize {
            return Ok((stale, head));
        }
    }
}
