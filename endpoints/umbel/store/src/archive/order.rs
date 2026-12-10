//! The item order and change-log rules every space archive import applies, shared by both stores'
//! archive importers and PostgreSQL's move import (phase 6 specification, sections 6.1 and 6.2;
//! D245, D253, #4808 review row 24).
//!
//! - Order: an import takes items in strictly ascending [`ArchiveItem::sort_key`] order, the
//!   order `export` and `store-restore`'s reader give, and refuses a repeated or out-of-order item
//!   ([`ArchiveOrder`]). An archive written in another order is refused, whichever importer reads
//!   it.
//! - Change log: since changes then arrive by ascending `rev`, after every document and record,
//!   [`ChangeLogCheck`] checks the log as it streams, holding one entry per document or record
//!   target, never the whole log.

use std::collections::HashMap;

use crate::document::{ChangeKind, Rev};
use crate::error::{Result, StoreError};

use super::{ArchiveItem, ArchiveSortKey};

/// Refuses an import item that repeats or comes before the previous one in canonical order.
#[derive(Debug, Clone, Default)]
pub struct ArchiveOrder {
    last: Option<ArchiveSortKey>,
}

impl ArchiveOrder {
    /// Start before the first item.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Accept `item` if it comes strictly after the previous item in canonical order.
    ///
    /// # Errors
    /// [`StoreError::Invalid`]: "the archive names one … item twice" for a repeat, or "the
    /// archive … items are not in canonical ascending order" for an item out of order.
    pub fn check(&mut self, item: &ArchiveItem) -> Result<()> {
        let key = item.sort_key();
        if let Some(prev) = &self.last {
            match prev.cmp(&key) {
                std::cmp::Ordering::Less => {}
                std::cmp::Ordering::Equal => {
                    return Err(StoreError::invalid(format!(
                        "the archive names one {} item twice",
                        item.file_name()
                    )));
                }
                std::cmp::Ordering::Greater => {
                    return Err(StoreError::invalid(format!(
                        "the archive {} items are not in canonical ascending order",
                        item.file_name()
                    )));
                }
            }
        }
        self.last = Some(key);
        Ok(())
    }
}

/// A live document or record as the import holds it: its revision, content hash and canonical
/// access tokens.
pub type ArchivedHead = (Rev, String, Vec<String>);

/// Checks a space archive's change log as its items stream, in canonical order: the log is dense
/// from revision 1, each delete names a live document with its hash and access, and at the end
/// every live document and record agrees both ways with the last change that wrote it.
#[derive(Debug, Clone)]
pub struct ChangeLogCheck {
    next_rev: Rev,
    expected_docs: HashMap<String, (Rev, Option<String>, Vec<String>)>,
    expected_records: HashMap<String, (Rev, Option<String>, Vec<String>)>,
}

impl Default for ChangeLogCheck {
    fn default() -> Self {
        Self::new()
    }
}

impl ChangeLogCheck {
    /// Start before revision 1.
    #[must_use]
    pub fn new() -> Self {
        Self {
            next_rev: 1,
            expected_docs: HashMap::new(),
            expected_records: HashMap::new(),
        }
    }

    /// The change log's head so far: the last revision accepted, 0 before any.
    #[must_use]
    pub fn head(&self) -> Rev {
        self.next_rev - 1
    }

    /// Take the next change. `access` is the change's access tokens, compared sorted and without
    /// repeats.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] when `rev` is not the next revision, or a delete names no live
    /// document or disagrees with its hash or access.
    pub fn push(
        &mut self,
        rev: Rev,
        kind: ChangeKind,
        target: String,
        content_hash: Option<String>,
        access: &[String],
    ) -> Result<()> {
        if rev != self.next_rev {
            return Err(StoreError::invalid(format!(
                "archive change log is not dense: expected rev {}, found {rev}",
                self.next_rev
            )));
        }
        let access = canonical(access);
        match kind {
            ChangeKind::Put => {
                self.expected_docs
                    .insert(target, (rev, content_hash, access));
            }
            ChangeKind::Delete => {
                let Some((_, prev_hash, prev_access)) = self.expected_docs.remove(&target) else {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {rev} targets `{target}` with no live document"
                    )));
                };
                if access != prev_access {
                    return Err(StoreError::invalid(format!(
                        "archive delete change rev {rev} access disagrees with deleted document `{target}`"
                    )));
                }
                match (&content_hash, &prev_hash) {
                    (Some(deleted), Some(previous)) if deleted == previous => {}
                    _ => {
                        return Err(StoreError::invalid(format!(
                            "archive delete change rev {rev} contentHash is missing or disagrees with deleted document `{target}`"
                        )));
                    }
                }
            }
            ChangeKind::Record => {
                self.expected_records
                    .insert(target, (rev, content_hash, access));
            }
            ChangeKind::Standing => {}
        }
        self.next_rev += 1;
        Ok(())
    }

    /// Check the live documents and records the archive held against the log, and that no graph
    /// contribution is past the log's head.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] when a document or record disagrees with the log, the log expects
    /// one the archive lacks, or `max_graph_rev` is past the head.
    pub fn finish(
        &self,
        docs: &HashMap<String, ArchivedHead>,
        records: &HashMap<String, ArchivedHead>,
        max_graph_rev: Rev,
    ) -> Result<()> {
        for (what, held, expected) in [
            ("document", docs, &self.expected_docs),
            ("record", records, &self.expected_records),
        ] {
            for (target, (rev, hash, access)) in held {
                match expected.get(target) {
                    Some((exp_rev, Some(exp_hash), exp_access))
                        if exp_rev == rev && exp_hash == hash && exp_access == access => {}
                    _ => {
                        return Err(StoreError::invalid(format!(
                            "archived {what} `{target}` (rev {rev}) disagrees with the change log"
                        )));
                    }
                }
            }
            for target in expected.keys() {
                if !held.contains_key(target) {
                    return Err(StoreError::invalid(format!(
                        "archive change log expects live {what} `{target}`, which is missing"
                    )));
                }
            }
        }
        if max_graph_rev > self.head() {
            return Err(StoreError::invalid(format!(
                "archived graph revision ({max_graph_rev}) is past change log head ({})",
                self.head()
            )));
        }
        Ok(())
    }
}

fn canonical(tokens: &[String]) -> Vec<String> {
    let mut out = tokens.to_vec();
    out.sort();
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn space() -> Vec<String> {
        vec!["space".to_owned()]
    }

    fn doc(id: &str) -> ArchiveItem {
        ArchiveItem::Document {
            id: id.to_owned(),
            rev: 1,
            bytes: String::new(),
            metadata: serde_json::Value::Null,
            envelope: serde_json::Value::Null,
            access: space(),
            sensitivity: String::new(),
            flags: Vec::new(),
            own: None,
            held: None,
        }
    }

    fn change(rev: Rev) -> ArchiveItem {
        ArchiveItem::Change {
            rev,
            change: "put".to_owned(),
            target: "notes/a".to_owned(),
            content_hash: None,
            trace_id: None,
            principal: None,
            at: String::new(),
            access: None,
        }
    }

    #[test]
    fn order_takes_ascending_items_and_refuses_a_repeat_or_a_step_back() {
        let mut order = ArchiveOrder::new();
        order.check(&change(1)).expect("rev 1");
        order.check(&change(2)).expect("rev 2");
        let twice = order.check(&change(2)).expect_err("repeat");
        assert!(
            twice
                .to_string()
                .contains("names one changes.jsonl item twice"),
            "{twice}"
        );
        let back = order.check(&change(1)).expect_err("step back");
        assert!(
            back.to_string()
                .contains("not in canonical ascending order"),
            "{back}"
        );
        // Kinds order before keys: a change (2) after a document (0) is ascending, not back.
        let mut kinds = ArchiveOrder::new();
        kinds.check(&doc("notes/z")).expect("document");
        kinds.check(&change(1)).expect("then a change");
        kinds
            .check(&doc("notes/a"))
            .expect_err("a document after a change");
    }

    #[test]
    fn change_log_streams_a_put_then_delete_and_agrees_with_the_live_documents() {
        let mut log = ChangeLogCheck::new();
        log.push(
            1,
            ChangeKind::Put,
            "notes/a".into(),
            Some("h1".into()),
            &space(),
        )
        .expect("rev 1");
        log.push(
            2,
            ChangeKind::Put,
            "notes/b".into(),
            Some("h2".into()),
            &space(),
        )
        .expect("rev 2");
        log.push(
            3,
            ChangeKind::Delete,
            "notes/a".into(),
            Some("h1".into()),
            &space(),
        )
        .expect("rev 3");
        assert_eq!(log.head(), 3);
        let docs = HashMap::from([("notes/b".to_owned(), (2, "h2".to_owned(), space()))]);
        log.finish(&docs, &HashMap::new(), 3).expect("agrees");
        let err = log
            .finish(&HashMap::new(), &HashMap::new(), 3)
            .expect_err("missing doc");
        assert!(
            err.to_string().contains("expects live document `notes/b`"),
            "{err}"
        );
    }

    #[test]
    fn change_log_refuses_a_gap_a_step_back_and_a_graph_past_its_head() {
        let mut gap = ChangeLogCheck::new();
        let err = gap
            .push(
                2,
                ChangeKind::Put,
                "notes/a".into(),
                Some("h".into()),
                &space(),
            )
            .expect_err("gap");
        assert!(err.to_string().contains("expected rev 1, found 2"), "{err}");

        let mut back = ChangeLogCheck::new();
        back.push(
            1,
            ChangeKind::Put,
            "notes/a".into(),
            Some("h".into()),
            &space(),
        )
        .expect("rev 1");
        let err = back
            .push(
                1,
                ChangeKind::Put,
                "notes/a".into(),
                Some("h".into()),
                &space(),
            )
            .expect_err("repeat");
        assert!(err.to_string().contains("expected rev 2, found 1"), "{err}");

        let docs = HashMap::from([("notes/a".to_owned(), (1, "h".to_owned(), space()))]);
        let err = back
            .finish(&docs, &HashMap::new(), 2)
            .expect_err("graph past head");
        assert!(
            err.to_string().contains("past change log head (1)"),
            "{err}"
        );
    }

    #[test]
    fn change_log_refuses_a_delete_of_nothing_or_with_other_access() {
        let mut log = ChangeLogCheck::new();
        let err = log
            .push(
                1,
                ChangeKind::Delete,
                "notes/a".into(),
                Some("h".into()),
                &space(),
            )
            .expect_err("nothing to delete");
        assert!(err.to_string().contains("with no live document"), "{err}");

        let mut log = ChangeLogCheck::new();
        log.push(
            1,
            ChangeKind::Put,
            "notes/a".into(),
            Some("h".into()),
            &space(),
        )
        .expect("rev 1");
        let err = log
            .push(
                2,
                ChangeKind::Delete,
                "notes/a".into(),
                Some("h".into()),
                &["other".to_owned()],
            )
            .expect_err("other access");
        assert!(err.to_string().contains("access disagrees"), "{err}");
    }

    #[test]
    fn change_log_checks_records_and_standing_and_refuses_disagreement() {
        let mut log = ChangeLogCheck::new();
        log.push(
            1,
            ChangeKind::Record,
            "ns/kind/r".into(),
            Some("hr".into()),
            &space(),
        )
        .expect("record");
        log.push(2, ChangeKind::Standing, "ns/kind/r".into(), None, &space())
            .expect("standing");
        log.push(
            3,
            ChangeKind::Put,
            "notes/a".into(),
            Some("h1".into()),
            &space(),
        )
        .expect("put");
        assert_eq!(log.head(), 3);
        let docs = HashMap::from([("notes/a".to_owned(), (3, "h1".to_owned(), space()))]);
        let records = HashMap::from([("ns/kind/r".to_owned(), (1, "hr".to_owned(), space()))]);
        log.finish(&docs, &records, 3).expect("agrees");

        let err = log
            .finish(&docs, &HashMap::new(), 3)
            .expect_err("missing record");
        assert!(
            err.to_string().contains("expects live record `ns/kind/r`"),
            "{err}"
        );
        let other = HashMap::from([("ns/kind/r".to_owned(), (2, "hr".to_owned(), space()))]);
        let err = log
            .finish(&docs, &other, 3)
            .expect_err("record at another rev");
        assert!(
            err.to_string()
                .contains("archived record `ns/kind/r` (rev 2) disagrees"),
            "{err}"
        );
        for (rev, hash, access) in [
            (2, "h1", space()),
            (3, "h2", space()),
            (3, "h1", vec!["other".to_owned()]),
        ] {
            let docs = HashMap::from([("notes/a".to_owned(), (rev, hash.to_owned(), access))]);
            let err = log
                .finish(&docs, &records, 3)
                .expect_err("document disagrees");
            assert!(
                err.to_string().contains("archived document `notes/a`"),
                "{err}"
            );
        }
    }

    #[test]
    fn change_log_refuses_a_delete_without_or_with_another_hash() {
        for hash in [None, Some("h2".to_owned())] {
            let mut log = ChangeLogCheck::new();
            log.push(
                1,
                ChangeKind::Put,
                "notes/a".into(),
                Some("h1".into()),
                &space(),
            )
            .expect("put");
            let err = log
                .push(2, ChangeKind::Delete, "notes/a".into(), hash, &space())
                .expect_err("delete hash");
            assert!(
                err.to_string()
                    .contains("contentHash is missing or disagrees"),
                "{err}"
            );
        }
    }
}
