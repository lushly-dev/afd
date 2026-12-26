//! `knowledge-stale` (specification sections 8.5 and 9.3): the readable documents that are past
//! their `stale_after`, `deprecated` with no successor that resolves, or never verified.
//!
//! The list is read from the document store under the caller's reader filter, a bounded scan at a
//! time (from [`DocMeta`], without loading document bodies), and continues from a cursor.

use chrono::DateTime;
use serde_json::{Value, json};
use umbel_okf::is_stale;
use umbel_sdk::{Cx, HostError, Outcome, success};
use umbel_store::{DocMeta, ListQuery, Status, Tier};

use crate::budget::fit_page;
use crate::doc::{label, meta};
use crate::fail;

/// The most documents one call reads.
const SCAN: usize = 2000;
const PAGE: u32 = 250;
const REASONS: [&str; 3] = [
    "past-stale-after",
    "deprecated-without-successor",
    "never-verified",
];

pub(crate) fn run(input: &Value, cx: &mut Cx) -> Outcome {
    let cx: &Cx = cx;
    let Some(space) = cx.call().space.clone() else {
        return fail::no_space();
    };
    let text = |name: &str| input.get(name).and_then(Value::as_str).map(str::to_owned);
    let limit = input
        .get("limit")
        .and_then(Value::as_u64)
        .unwrap_or(50)
        .clamp(1, 200);
    let limit = usize::try_from(limit).unwrap_or(50);
    let wanted: Vec<String> = input
        .get("reasons")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let wants = |reason: &str| wanted.is_empty() || wanted.iter().any(|w| w == reason);
    let as_of = match text("as_of") {
        Some(time) => match DateTime::parse_from_rfc3339(&time) {
            Ok(time) => time.timestamp_millis(),
            Err(_) => {
                return umbel_sdk::failure(
                    "QUERY_INVALID",
                    "as_of is not an RFC 3339 time",
                    "Write it like 2026-01-01T00:00:00Z.",
                );
            }
        },
        None => match cx.now_ms() {
            Ok(now) => now,
            Err(error) => return fail::host(&error),
        },
    };
    let collections = cx
        .content_collections(&space)
        .map(|found| found.into_iter().map(|c| c.id).collect::<Vec<_>>())
        .unwrap_or_default();
    let run = || -> Result<Outcome, HostError> {
        let mut found: Vec<Value> = Vec::new();
        let after = text("after");
        let mut cursor = after.clone();
        let mut scanned = 0usize;
        let mut finished = false;
        'scan: loop {
            let page = cx.doc_list(
                &space,
                &ListQuery {
                    collection: text("collection"),
                    prefix: None,
                    doc_type: None,
                    after: cursor.clone(),
                    limit: PAGE,
                },
            )?;
            for item in &page.items {
                if found.len() >= limit || scanned >= SCAN {
                    break 'scan;
                }
                scanned += 1;
                cursor = Some(item.id.clone());
                if item.doc_type == "okf-index" || item.doc_type == "okf-log" {
                    continue;
                }
                let mut reasons: Vec<&str> = Vec::new();
                if wants(REASONS[0]) && is_stale(item.stale_after.as_deref(), as_of) {
                    reasons.push(REASONS[0]);
                }
                if wants(REASONS[1])
                    && item.status == Status::Deprecated
                    && !has_successor(cx, &space, item, &collections)?
                {
                    reasons.push(REASONS[1]);
                }
                if wants(REASONS[2]) && item.verification_tier == Tier::Unverified {
                    reasons.push(REASONS[2]);
                }
                if !reasons.is_empty() {
                    found.push(json!({
                        "doc": item.id,
                        "title": item.title,
                        "type": item.doc_type,
                        "status": label(&item.status),
                        "verification": label(&item.verification_tier),
                        "staleAfter": item.stale_after,
                        "reasons": reasons,
                        "trust": "content",
                    }));
                }
            }
            match page.next {
                Some(_) => {}
                None => {
                    finished = true;
                    break;
                }
            }
        }
        let total = found.len();
        let ids: Vec<String> = found
            .iter()
            .filter_map(|entry| entry["doc"].as_str().map(str::to_owned))
            .collect();
        let first = after.is_none();
        let (_, outcome) = fit_page(total, cx.call().output_budget, first, |kept| {
            // Resume after the last entry shown when the budget cut the list, else after the last
            // document scanned. A page cut to none resumes where it began: a null cursor ends it.
            let next = if kept < total {
                kept.checked_sub(1)
                    .and_then(|at| ids.get(at).cloned())
                    .or_else(|| after.clone())
            } else if finished {
                None
            } else {
                cursor.clone()
            };
            let mut outcome = success(json!({
                "space": space,
                "documents": &found[..kept],
                "count": kept,
                "scanned": scanned,
                "nextAfter": next,
            }))
            .with_metadata("dev.umbel/trust", json!("content"));
            if kept < total {
                outcome = outcome.with_warning_details(
                    "RESULTS_LIMITED",
                    if kept == 0 {
                        "no document fits the output budget; ask for a larger budget, then continue from nextAfter"
                    } else {
                        "fewer documents are shown than were found, to fit the output budget; continue from nextAfter"
                    },
                    json!({ "found": total, "shown": kept }),
                );
            }
            outcome
        });
        Ok(outcome)
    };
    run().unwrap_or_else(|error| fail::host(&error))
}

/// Whether a deprecated document's `superseded_by` names a document the caller can read.
fn has_successor(
    cx: &Cx,
    space: &str,
    item: &DocMeta,
    collections: &[String],
) -> Result<bool, HostError> {
    let Some(value) = item.superseded_by.as_deref() else {
        return Ok(false);
    };
    match crate::graph::successor(value, &item.id, collections) {
        Some(id) => Ok(meta(cx, space, &id)?.is_some()),
        None => Ok(false),
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use serde_json::{Value, json};
    use umbel_sdk::{
        CallContext, ClockServices, CollectionInfo, ConfigServices, ContentServices,
        ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
        EventServices, GraphServices, GraphWriteServices, HostError, IndexServices,
        IndexWriteServices, LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices,
        PackServices, Plugin, RandomServices, ReaderServices, RecordServices, RecordWriteServices,
    };
    use umbel_store::conformance::samples;
    use umbel_store::{
        ByAt, DocMeta, Document, DocumentStore, Expect, ListQuery, Page, ReaderFilter, Status,
        StoreError, Tier, Verification,
    };
    use umbel_store_embedded::{SqliteStore, StoreOptions};

    struct CountingHost {
        docs: Arc<SqliteStore>,
        reader: ReaderFilter,
        list_calls: Arc<AtomicUsize>,
        get_calls: Arc<AtomicUsize>,
    }

    fn map_err(err: StoreError) -> HostError {
        match err {
            StoreError::Invalid(m) => HostError::Invalid(m),
            StoreError::NotFound => HostError::NotFound("not found".to_owned()),
            StoreError::Conflict { current } => HostError::Conflict { current },
            StoreError::Busy => HostError::Busy("busy".to_owned()),
            StoreError::Corrupt(m) => HostError::Corrupt(m),
            other => HostError::Io(other.to_string()),
        }
    }

    impl ConfigServices for CountingHost {
        fn config(&self) -> Result<Value, HostError> {
            Ok(json!({}))
        }
    }
    impl LogServices for CountingHost {}
    impl EventServices for CountingHost {}
    impl PackServices for CountingHost {}
    impl ClockServices for CountingHost {
        fn now_ms(&self) -> Result<i64, HostError> {
            Ok(1_798_243_200_000) // 2026-12-26T00:00:00Z
        }
    }
    impl RandomServices for CountingHost {}
    impl ContentWriteServices for CountingHost {}
    impl DocumentWriteServices for CountingHost {}
    impl IndexServices for CountingHost {}
    impl IndexWriteServices for CountingHost {}
    impl GraphServices for CountingHost {}
    impl GraphWriteServices for CountingHost {}
    impl DeriveServices for CountingHost {}
    impl MaintenanceServices for CountingHost {}
    impl ReaderServices for CountingHost {}
    impl RecordServices for CountingHost {}
    impl RecordWriteServices for CountingHost {}
    impl MemoryServices for CountingHost {}
    impl MemoryWriteServices for CountingHost {}

    impl ContentServices for CountingHost {
        fn content_collections(&self, _space: &str) -> Result<Vec<CollectionInfo>, HostError> {
            Ok(vec![CollectionInfo {
                id: "handbook".to_owned(),
                kind: "markdown".to_owned(),
                include: vec!["**/*.md".to_owned()],
                exclude: Vec::new(),
                access: vec!["space".to_owned()],
                sensitivity: "internal".to_owned(),
                default_type: "note".to_owned(),
                strict: false,
                max_file_bytes: 1_048_576,
                source: "files".to_owned(),
            }])
        }
    }

    impl DocumentServices for CountingHost {
        fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
            self.get_calls.fetch_add(1, Ordering::Relaxed);
            self.docs.get_document(id, &self.reader).map_err(map_err)
        }

        fn doc_list(&self, _space: &str, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
            self.list_calls.fetch_add(1, Ordering::Relaxed);
            self.docs
                .list_documents(query, &self.reader)
                .map_err(map_err)
        }
    }

    fn verified() -> Verification {
        Verification {
            tier: Tier::Human,
            last: Some(ByAt {
                by: "human:ada".to_owned(),
                at: "2026-01-01T00:00:00Z".to_owned(),
            }),
            count: 1,
        }
    }

    #[test]
    fn knowledge_stale_scans_pages_without_calling_doc_get() {
        let dir = tempfile::tempdir().expect("tempdir");
        let store = Arc::new(
            SqliteStore::open(
                &dir.path().join("space.sqlite3"),
                "main",
                StoreOptions::default(),
            )
            .expect("open sqlite"),
        );

        // 255 fresh verified docs so the scan crosses the 250-document page boundary.
        for i in 0..255 {
            let mut doc =
                samples::document(&format!("handbook/f-{i:03}"), &["space"], "fresh", "t");
            doc.status = Status::Stable;
            doc.verification = verified();
            doc.stale_after = Some("2028-01-01T00:00:00Z".to_owned());
            store.put_document(doc, Expect::Any).expect("put fresh");
        }
        // Reserved OKF files are skipped.
        let mut okf = samples::document("handbook/z-index", &["space"], "idx", "t");
        okf.doc_type = "okf-index".to_owned();
        store.put_document(okf, Expect::Any).expect("put okf-index");

        // Past stale_after.
        let mut due = samples::document("handbook/z-due", &["space"], "due", "t");
        due.verification = verified();
        due.stale_after = Some("2025-06-01T00:00:00Z".to_owned());
        store.put_document(due, Expect::Any).expect("put due");

        // Deprecated with readable successor -> not stale.
        let mut replaced = samples::document("handbook/z-replaced", &["space"], "old", "t");
        replaced.status = Status::Deprecated;
        replaced.verification = verified();
        replaced.superseded_by = Some("handbook/f-000".to_owned());
        store
            .put_document(replaced, Expect::Any)
            .expect("put replaced");

        // Restricted successor target -> invisible to outsider, so z-secret-succ is stale for outsider.
        let mut secret_target = samples::document(
            "handbook/z-secret-target",
            &["group:platform"],
            "secret",
            "t",
        );
        secret_target.verification = verified();
        secret_target.stale_after = Some("2025-01-01T00:00:00Z".to_owned());
        store
            .put_document(secret_target, Expect::Any)
            .expect("put secret target");

        let mut secret_succ = samples::document("handbook/z-secret-succ", &["space"], "old", "t");
        secret_succ.status = Status::Deprecated;
        secret_succ.verification = verified();
        secret_succ.superseded_by = Some("handbook/z-secret-target".to_owned());
        store
            .put_document(secret_succ, Expect::Any)
            .expect("put secret succ");

        // Never verified.
        let never = samples::document("handbook/z-never", &["space"], "never", "t");
        store.put_document(never, Expect::Any).expect("put never");

        let run_as = |tokens: &[&str]| {
            let list_calls = Arc::new(AtomicUsize::new(0));
            let get_calls = Arc::new(AtomicUsize::new(0));
            let host = CountingHost {
                docs: Arc::clone(&store),
                reader: ReaderFilter::tokens(tokens.iter().copied()).expect("reader"),
                list_calls: Arc::clone(&list_calls),
                get_calls: Arc::clone(&get_calls),
            };
            let mut cx = Cx::new(
                CallContext {
                    command: "knowledge-stale".to_owned(),
                    trace_id: "trace-test".to_owned(),
                    space: Some("main".to_owned()),
                    spaces: vec!["main".to_owned()],
                    actor_kind: "human".to_owned(),
                    actor_id: Some("ada".to_owned()),
                    interface: "cli".to_owned(),
                    person: true,
                    ..CallContext::default()
                },
                host,
            );
            let outcome = crate::plugin().handle("knowledge-stale", json!({}), &mut cx);
            (
                outcome.as_value().clone(),
                list_calls.load(Ordering::Relaxed),
                get_calls.load(Ordering::Relaxed),
            )
        };

        // Outsider: 260 readable docs (2 pages) + 2 successor meta lookups, 0 doc_get calls.
        let (out, list_calls, get_calls) = run_as(&["space"]);
        assert_eq!(out["success"], true, "{out}");
        assert_eq!(get_calls, 0, "knowledge-stale must never call doc_get");
        assert_eq!(list_calls, 4, "2 scan pages + 2 successor meta lookups");
        let docs: Vec<(&str, Vec<&str>)> = out["data"]["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| {
                (
                    d["doc"].as_str().unwrap(),
                    d["reasons"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|r| r.as_str().unwrap())
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            docs,
            vec![
                ("handbook/z-due", vec!["past-stale-after"]),
                ("handbook/z-never", vec!["never-verified"]),
                (
                    "handbook/z-secret-succ",
                    vec!["deprecated-without-successor"]
                ),
            ]
        );

        // Member: sees z-secret-target as stale AND resolves z-secret-succ's successor, still 0 doc_get calls.
        let (mem, mem_list_calls, mem_get_calls) = run_as(&["space", "group:platform"]);
        assert_eq!(mem["success"], true, "{mem}");
        assert_eq!(mem_get_calls, 0, "knowledge-stale must never call doc_get");
        assert_eq!(mem_list_calls, 4, "2 scan pages + 2 successor meta lookups");
        let mem_ids: Vec<&str> = mem["data"]["documents"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["doc"].as_str().unwrap())
            .collect();
        assert_eq!(
            mem_ids,
            vec![
                "handbook/z-due",
                "handbook/z-never",
                "handbook/z-secret-target",
            ]
        );
    }
}
