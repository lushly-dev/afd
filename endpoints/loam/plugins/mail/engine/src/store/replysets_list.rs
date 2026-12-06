//! The reply sets as `mail-replyset-list` lists them (the app's amendment,
//! E1): each set's own facts and its counts of replies, never its content.

use rusqlite::params;

use super::replysets::ReplySetState;
use super::{AccountId, Store, StoreError};

/// One reply set as listed: what `mail-replyset-show` gives of it outside
/// its content, under the same names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplySetListed {
    /// Its id.
    pub id: i64,
    /// Its revision.
    pub revision: i64,
    /// Its state.
    pub state: ReplySetState,
    /// The account every reply sends from.
    pub account: AccountId,
    /// The cohort story it was made from, if any.
    pub story: Option<i64>,
    /// How many replies it has.
    pub total_replies: usize,
    /// How many have text, counted as `mail-replyset-show` counts them.
    pub ready_replies: usize,
    /// How many were sent.
    pub sent_replies: usize,
    /// When it was made (ms).
    pub created_at: i64,
    /// When it last changed (ms).
    pub updated_at: i64,
}

/// A page of sets, newest first from a cursor: read in order from the
/// `replyset_created` index (migration 28), never by reading every set.
const SETS: &str = "SELECT id, revision, state, account_id, story_id, created_at, updated_at
     FROM replyset WHERE (created_at, id) < (?1, ?2)
     ORDER BY created_at DESC, id DESC LIMIT ?3";

/// One set's replies, for its counts: read from `replyset_reply_set`.
const REPLIES: &str = "SELECT text, send_state FROM replyset_reply WHERE replyset_id = ?1";

impl Store {
    /// The reply sets, the newest first (by when each was made, then by
    /// id), from just after `before`, the `(created_at, id)` of the last set
    /// of the page before: at most `limit`.
    ///
    /// # Errors
    /// When the database refuses.
    pub fn replysets(
        &self,
        before: Option<(i64, i64)>,
        limit: u32,
    ) -> Result<Vec<ReplySetListed>, StoreError> {
        let (date, id) = before.unwrap_or((i64::MAX, i64::MAX));
        let mut sets = self.connection.prepare_cached(SETS)?;
        let mut listed: Vec<ReplySetListed> = sets
            .query_map(params![date, id, limit], |row| {
                Ok(ReplySetListed {
                    id: row.get(0)?,
                    revision: row.get(1)?,
                    state: ReplySetState::parse(&row.get::<_, String>(2)?),
                    account: AccountId(row.get(3)?),
                    story: row.get(4)?,
                    total_replies: 0,
                    ready_replies: 0,
                    sent_replies: 0,
                    created_at: row.get(5)?,
                    updated_at: row.get(6)?,
                })
            })?
            .collect::<Result<_, _>>()?;
        // Counted here, as `mail-replyset-show` counts them, one reply at a
        // time: a reply's text is read to see whether it has any and is not
        // kept.
        let mut replies = self.connection.prepare_cached(REPLIES)?;
        for set in &mut listed {
            let mut rows = replies.query([set.id])?;
            while let Some(row) = rows.next()? {
                let text: Option<String> = row.get(0)?;
                let state: String = row.get(1)?;
                set.total_replies += 1;
                if text.is_some_and(|t| !t.trim().is_empty()) {
                    set.ready_replies += 1;
                }
                if state == "sent" {
                    set.sent_replies += 1;
                }
            }
        }
        Ok(listed)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::super::Store;
    use super::{REPLIES, SETS};
    use crate::home::Home;

    /// The plan SQLite chooses for `sql`, one line a step.
    fn plan(store: &Store, sql: &str) -> String {
        let mut statement = store
            .connection
            .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
            .unwrap();
        let bound = statement.parameter_count();
        let lines: Vec<String> = statement
            .query_map(rusqlite::params_from_iter(vec![1_i64; bound]), |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        lines.join(
            "
",
        )
    }

    /// A page of the list reads its sets by index, in the list's order, and
    /// each set's replies by the set: no scan of every set and no sort.
    #[test]
    fn a_page_of_reply_sets_is_read_by_index_without_a_sort() {
        let directory = tempfile::tempdir().unwrap();
        let store = Store::open(&Home::at(directory.path().join("data"))).unwrap();
        let sets = plan(&store, SETS);
        assert!(sets.contains("replyset_created"), "{sets}");
        assert!(!sets.lines().any(|line| line.starts_with("SCAN")), "{sets}");
        assert!(!sets.contains("TEMP B-TREE"), "{sets}");
        let replies = plan(&store, REPLIES);
        assert!(replies.contains("replyset_reply_set"), "{replies}");
        assert!(
            !replies.lines().any(|line| line.starts_with("SCAN")),
            "{replies}"
        );
    }
}
