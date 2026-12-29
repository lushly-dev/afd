//! `curator-candidates` (phase 4 specification, section 11.1): the caller's candidates in a space
//! by status, with counts, authority and access, and the content hash only for candidates whose
//! sources are all the caller's. **No memory text**: no subject, text, tag or constraint, and no
//! rejection reason, which is an approver's text.
//!
//! It computes the candidates at the call's `now` from what the caller can read (section 4.6) and
//! merges the caller's own curator records; it writes nothing.

use std::collections::BTreeSet;

use serde::Deserialize;
use serde_json::{Value, json};
use umbel_sdk::{Cx, Outcome, success};
use umbel_store::MAX_DOC_EXISTS_LOOKUP;
use umbel_store::memory::format_instant;

use crate::evaluate::{self, Candidate, Inputs, Mode, Status};
use crate::fail;
use crate::read;
use crate::records::{self, Stored};
use crate::settings::Call;

/// The default page.
const DEFAULT_LIMIT: usize = 100;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    #[serde(default)]
    #[allow(dead_code)]
    space: Option<String>,
    #[serde(default)]
    status: Vec<String>,
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

pub(crate) fn run(input: &Value, cx: &Cx) -> Outcome {
    match list(input, cx) {
        Ok(outcome) | Err(outcome) => outcome,
    }
}

/// What the candidates of one call are, with the counts of what the bounds left out.
pub(crate) struct Found {
    pub(crate) evaluation: evaluate::Evaluation,
    pub(crate) read: read::Read,
    pub(crate) stored: Vec<Stored>,
}

/// Batch-check which document ids exist and are readable in `space`, without loading bodies.
pub(crate) fn docs_exist(
    cx: &Cx,
    space: &str,
    ids: &[String],
) -> Result<BTreeSet<String>, Outcome> {
    let mut found = BTreeSet::new();
    for chunk in ids.chunks(MAX_DOC_EXISTS_LOOKUP) {
        let batch = cx
            .doc_exists(space, chunk)
            .map_err(|error| fail::host(&error))?;
        found.extend(batch);
    }
    Ok(found)
}

/// The caller's candidates in the call's space at its `now`.
pub(crate) fn find(cx: &Cx, call: &Call) -> Result<Found, Outcome> {
    let read = read::memory(cx, &call.space, call.now, &call.settle)?;
    let stored = records::stored(cx, &call.space, &call.principal)?;
    let consents = records::consents(cx, &call.space, &call.principal)?;
    let inputs = Inputs {
        space: &call.space,
        principal: &call.principal,
        now: call.now,
        settle: &call.settle,
        target: &call.target,
        records: read.records.clone(),
        stored: &stored,
        consents: &consents,
    };
    let evaluation = evaluate::evaluate_batch(inputs, |docs| docs_exist(cx, &call.space, docs))?;
    Ok(Found {
        evaluation,
        read,
        stored,
    })
}

/// One candidate as the list shows it: ids, counts and labels, never memory text.
fn shown(candidate: &Candidate) -> Value {
    json!({
        "candidate": candidate.id,
        "status": candidate.status.as_str(),
        "reason": candidate.reason.map(|r| r.as_str()),
        "class": candidate.class.as_str(),
        "authority": candidate.authority.map(|a| a.as_str()),
        "sources": candidate.source_count,
        "sessions": candidate.sessions,
        "principals": candidate.principals,
        "own": candidate.own,
        "contentHash": candidate.own.then(|| candidate.content_hash.clone()),
        "access": candidate.access,
        "sensitivity": candidate.sensitivity,
        "conflictSet": candidate.conflict_set,
        "doc": candidate.doc,
        "mode": candidate.mode.as_ref().map(|mode| match mode {
            Mode::Scheduled => "scheduled",
            Mode::Promoted { .. } => "promoted",
        }),
        "stableAt": candidate.stable_at.map(format_instant),
        "settledAt": candidate.snapshot.map(|s| format_instant(s.settled_at)),
        "drafts": candidate.drafts,
        "quietUntil": candidate.quiet_until.map(format_instant),
        "promotedTo": candidate.promoted_to,
    })
}

/// A recorded outcome with no live group now: what the record holds, never a reason's text.
fn shown_recorded(stored: &Stored) -> Value {
    json!({
        "candidate": stored.id,
        "status": stored.status.as_str(),
        "reason": null,
        "class": stored.class.as_str(),
        "authority": stored.snapshot.map(|s| s.authority.as_str()),
        "sources": null,
        "sessions": stored.snapshot.map(|s| s.sessions),
        "principals": stored.snapshot.map(|s| s.principals),
        "own": null,
        "contentHash": null,
        "access": stored.access,
        "sensitivity": stored.sensitivity,
        "conflictSet": stored.conflict_set,
        "doc": null,
        "mode": null,
        "stableAt": null,
        "settledAt": stored.snapshot.map(|s| format_instant(s.settled_at)),
        "drafts": stored.drafts,
        "quietUntil": stored.quiet_until.map(format_instant),
        "promotedTo": stored.promoted_to,
    })
}

fn list(input: &Value, cx: &Cx) -> Result<Outcome, Outcome> {
    let input: Input = serde_json::from_value(input.clone())
        .map_err(|_| fail::invalid("the input does not match curator-candidates' schema"))?;
    let mut wanted = Vec::new();
    for name in &input.status {
        wanted.push(Status::parse(name).ok_or_else(|| fail::invalid("status names a status"))?);
    }
    if input
        .after
        .as_deref()
        .is_some_and(|after| !umbel_okf::draft::is_candidate_id(after))
    {
        return Err(fail::invalid(
            "after is a candidate id, c- and 20 hex digits",
        ));
    }
    let limit = input.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=500).contains(&limit) {
        return Err(fail::invalid("limit is from 1 to 500"));
    }
    let call = Call::open(cx)?;
    let Found {
        evaluation, read, ..
    } = find(cx, &call)?;

    let mut rows: Vec<(String, Status, Value)> = evaluation
        .candidates
        .iter()
        .map(|c| (c.id.clone(), c.status, shown(c)))
        .chain(
            evaluation
                .recorded
                .iter()
                .map(|s| (s.id.clone(), s.status, shown_recorded(s))),
        )
        .collect();
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let mut counts = serde_json::Map::new();
    for status in Status::ALL {
        let n = rows.iter().filter(|row| row.1 == status).count();
        counts.insert(status.as_str().to_owned(), json!(n));
    }
    counts.insert("candidates".to_owned(), json!(rows.len()));
    counts.insert("listed".to_owned(), json!(read.listed));
    counts.insert("eligible".to_owned(), json!(read.eligible));
    counts.insert("read".to_owned(), json!(read.records.len()));
    counts.insert("unread".to_owned(), json!(read.unread));
    counts.insert("unopened".to_owned(), json!(read.unopened));

    let selected: Vec<(String, Value)> = rows
        .into_iter()
        .filter(|(_, status, _)| wanted.is_empty() || wanted.contains(status))
        .filter(|(id, _, _)| {
            input
                .after
                .as_deref()
                .is_none_or(|after| id.as_str() > after)
        })
        .map(|(id, _, row)| (id, row))
        .collect();
    let next = (selected.len() > limit).then(|| selected[limit - 1].0.clone());
    let page: Vec<Value> = selected
        .into_iter()
        .take(limit)
        .map(|(_, row)| row)
        .collect();
    Ok(success(json!({
        "space": call.space,
        "principal": call.principal,
        "at": format_instant(call.now),
        "target": {
            "collection": call.target.collection,
            "prefix": call.target.prefix,
            "access": call.target.access,
            "sensitivity": call.target.sensitivity,
        },
        "counts": counts,
        "more": read.more,
        "candidates": page,
        "next": next,
    })))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use serde_json::{Value, json};
    use umbel_sdk::{
        CallContext, ClockServices, CollectionMeta, ConfigServices, ContentServices,
        ContentWriteServices, Cx, DeriveServices, DocumentServices, DocumentWriteServices,
        EventServices, GraphServices, GraphWriteServices, HostError, IndexServices,
        IndexWriteServices, LogServices, MaintenanceServices, MemoryServices, MemoryWriteServices,
        PackServices, Plugin, RandomServices, ReaderServices, RecordServices, RecordWriteServices,
    };
    use umbel_store::conformance::samples;
    use umbel_store::memory::{DAY_MS, MemoryList, MemoryPage};
    use umbel_store::{
        AsOf, Authority, DocMeta, Document, DocumentStore, Expect, ListQuery, MemoryRecord,
        MemoryStore, Page, ReadFlags, ReaderFilter, Record, StoreError,
    };
    use umbel_store_embedded::{SqliteMemoryStore, SqliteStore, StoreOptions};

    fn map_err(err: StoreError) -> HostError {
        match err {
            StoreError::Invalid(m) => HostError::Invalid(m),
            StoreError::Busy => HostError::Busy("busy".to_owned()),
            StoreError::Corrupt(m) => HostError::Corrupt(m),
            StoreError::NotProvisioned => HostError::NotProvisioned,
            StoreError::Io(m) => HostError::Io(m),
            StoreError::NotFound => HostError::NotFound("not found".to_owned()),
            StoreError::TooLarge(m) => HostError::TooLarge(m),
            StoreError::Conflict { current } => HostError::Conflict { current },
            other => HostError::Io(other.to_string()),
        }
    }

    #[derive(Default)]
    struct Counts {
        candidates: AtomicUsize,
        gets: AtomicUsize,
        metas: Mutex<Vec<String>>,
        doc_get_calls: AtomicUsize,
        doc_exists_calls: AtomicUsize,
        doc_exists_batches: Mutex<Vec<Vec<String>>>,
    }

    #[derive(Clone)]
    struct CountingHost {
        docs: Arc<SqliteStore>,
        memory: Arc<SqliteMemoryStore>,
        reader: ReaderFilter,
        now_ms: i64,
        counts: Arc<Counts>,
        changed: bool,
        unreadable: Option<String>,
    }

    impl ConfigServices for CountingHost {
        fn config(&self) -> Result<Value, HostError> {
            Ok(json!({
                "spaces": {
                    "main": {
                        "collection": "handbook",
                        "prefix": "learned"
                    }
                }
            }))
        }
    }
    impl LogServices for CountingHost {}
    impl EventServices for CountingHost {}
    impl ClockServices for CountingHost {
        fn now_ms(&self) -> Result<i64, HostError> {
            Ok(self.now_ms)
        }
    }
    impl RandomServices for CountingHost {}
    impl ContentServices for CountingHost {}
    impl ContentWriteServices for CountingHost {}
    impl DocumentWriteServices for CountingHost {}
    impl IndexServices for CountingHost {}
    impl IndexWriteServices for CountingHost {}
    impl GraphServices for CountingHost {}
    impl GraphWriteServices for CountingHost {}
    impl DeriveServices for CountingHost {}
    impl MaintenanceServices for CountingHost {}
    impl ReaderServices for CountingHost {}
    impl RecordWriteServices for CountingHost {
        fn record_put(
            &self,
            _: &str,
            kind: &str,
            id: &str,
            body: Value,
            envelope: umbel_store::Envelope,
            expect: Expect,
        ) -> Result<umbel_store::RecordMeta, HostError> {
            self.docs
                .put_record("curator", kind, id, body, envelope, expect)
                .map_err(map_err)
        }
    }
    impl MemoryWriteServices for CountingHost {}

    impl PackServices for CountingHost {
        fn pack_list(&self, pack: &str) -> Result<Vec<String>, HostError> {
            if pack == "settle" {
                Ok(vec!["data/settle.toml".to_owned()])
            } else {
                Err(HostError::NotFound(format!("unknown pack `{pack}`")))
            }
        }

        fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
            if pack == "settle" && path == "data/settle.toml" {
                Ok(include_bytes!("../packs/settle/data/settle.toml").to_vec())
            } else {
                Err(HostError::NotFound(format!("unknown `{pack}/{path}`")))
            }
        }
    }

    impl DocumentServices for CountingHost {
        fn doc_get(&self, _space: &str, id: &str) -> Result<Option<Document>, HostError> {
            self.counts.doc_get_calls.fetch_add(1, Ordering::Relaxed);
            let mut doc = self.docs.get_document(id, &self.reader).map_err(map_err)?;
            if self.changed
                && let Some(doc) = &mut doc
            {
                doc.write.superseded_by = Some("handbook/doc-1".into());
            }
            Ok(doc)
        }

        fn doc_metas(
            &self,
            _: &str,
            ids: &[String],
        ) -> Result<BTreeMap<String, DocMeta>, HostError> {
            self.counts
                .metas
                .lock()
                .expect("lock")
                .extend_from_slice(ids);
            self.docs.documents_meta(ids, &self.reader).map_err(map_err)
        }

        fn doc_exists(
            &self,
            _space: &str,
            ids: &[String],
        ) -> Result<std::collections::BTreeSet<String>, HostError> {
            self.counts.doc_exists_calls.fetch_add(1, Ordering::Relaxed);
            self.counts
                .doc_exists_batches
                .lock()
                .expect("lock")
                .push(ids.to_vec());
            self.docs
                .documents_exist(ids, &self.reader)
                .map_err(map_err)
        }

        fn doc_list(&self, _space: &str, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
            self.docs
                .list_documents(query, &self.reader)
                .map_err(map_err)
        }

        fn readable_collections(&self, _space: &str) -> Result<Vec<CollectionMeta>, HostError> {
            Ok(vec![CollectionMeta {
                id: "handbook".to_owned(),
                kind: "markdown".to_owned(),
                access: vec!["space".to_owned()],
                sensitivity: "internal".to_owned(),
            }])
        }
    }

    impl RecordServices for CountingHost {
        fn record_get(&self, _: &str, kind: &str, id: &str) -> Result<Option<Record>, HostError> {
            self.docs
                .get_record("curator", kind, id, &self.reader)
                .map_err(map_err)
        }

        fn record_list(
            &self,
            _space: &str,
            kind: &str,
            after: Option<&str>,
            limit: u32,
        ) -> Result<Page<Record>, HostError> {
            if kind == "candidate" {
                self.counts.candidates.fetch_add(1, Ordering::Relaxed);
            }
            self.docs
                .list_records("curator", kind, after, limit, &self.reader)
                .map_err(map_err)
        }
    }

    impl MemoryServices for CountingHost {
        fn memory_changes(
            &self,
            _: &str,
            after: u64,
            limit: u32,
            trace: Option<&str>,
        ) -> Result<Vec<umbel_store::memory::MemoryChange>, HostError> {
            self.memory
                .changes(after, limit, &self.reader, trace)
                .map_err(map_err)
        }

        fn memory_list(&self, _space: &str, query: &MemoryList) -> Result<MemoryPage, HostError> {
            // Force more than one page for the applied-source test.
            let mut query = query.clone();
            query.limit = query.limit.min(50);
            let mut page = self.memory.list(&query, &self.reader).map_err(map_err)?;
            if let Some(id) = &self.unreadable
                && let Some(pos) = page.items.iter().position(|m| &m.id == id)
            {
                page.items.remove(pos);
                page.unreadable += 1;
            }
            Ok(page)
        }

        fn memory_get(
            &self,
            _space: &str,
            id: &str,
            as_of: AsOf,
            flags: ReadFlags,
        ) -> Result<Option<MemoryRecord>, HostError> {
            self.counts.gets.fetch_add(1, Ordering::Relaxed);
            if self.unreadable.as_deref() == Some(id) {
                return Err(HostError::SealInvalid { id: id.to_owned() });
            }
            self.memory
                .get(id, as_of, flags, &self.reader)
                .map_err(map_err)
        }
    }

    fn write_fact(memory: &SqliteMemoryStore, n: u64, subject: &str, text: &str, session: &str) {
        let mut entry = samples::memory_entry(n, "human:ada", &["space"], subject, text);
        entry.scope.session = Some(session.to_owned());
        samples::set_authority(&mut entry, Authority::Person);
        samples::agree(&mut entry);
        memory
            .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
            .expect("write memory");
    }

    fn fixture() -> (tempfile::TempDir, CountingHost, CallContext) {
        let dir = tempfile::tempdir().expect("tempdir");
        let docs = Arc::new(
            SqliteStore::open(
                &dir.path().join("space.sqlite3"),
                "main",
                StoreOptions::default(),
            )
            .expect("open sqlite"),
        );
        let memory = Arc::new(
            SqliteMemoryStore::open(
                &dir.path().join("memory.sqlite3"),
                "main",
                StoreOptions::default(),
            )
            .expect("open memory"),
        );

        let now = samples::MEMORY_AT + 10 * DAY_MS;

        let host = CountingHost {
            docs,
            memory,
            reader: ReaderFilter::tokens(["space", "principal:human:ada"]).expect("reader"),
            now_ms: now,
            counts: Arc::default(),
            changed: false,
            unreadable: None,
        };
        let call = CallContext {
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            pipeline: Some(umbel_sdk::PipelineAttestation {
                plugin: "curator".into(),
                instance: "curator".into(),
                pipeline: "curator-run".into(),
                run: "test".into(),
            }),
            ..CallContext::default()
        };
        (dir, host, call)
    }

    fn seed_docs(host: &CountingHost, total: usize, due: usize) {
        for n in 0..total {
            let mut doc =
                samples::document(&format!("handbook/doc-{n}"), &["space"], "# Note", "t");
            if n < due {
                doc.stale_after = Some(umbel_store::memory::format_instant(host.now_ms));
            }
            doc.frontmatter.insert(
                "sources".into(),
                json!([{"resource":"doc-299","contentHash":doc.content_hash}]),
            );
            host.docs
                .put_document(doc, Expect::Absent)
                .expect("put note");
        }
    }

    fn seed_applied(host: &CountingHost, total: u64) {
        for n in 1..=total {
            // Agent sources are live but outside the settle pack's authority filter.
            let owner = if n == 2 { "human:lin" } else { "human:ada" };
            let entry =
                samples::memory_entry(n, owner, &["space"], &format!("Fact {n}"), "Example");
            host.memory
                .write(samples::memory_batch(samples::MEMORY_AT, vec![entry]))
                .expect("write source");
            let id = format!("c-{n:020x}");
            let body = json!({
                "version":1, "kind":"candidate", "space":"main", "principal":"human:ada",
                "id":id, "class":"semantic", "status":"applied", "drafts":1,
                "access":["space"], "sensitivity":"internal", "promotedTo":"handbook/note",
                "sources":[{"id":samples::memory_id(n),"recordVersion":1}]
            });
            host.docs
                .put_record(
                    "curator",
                    "candidate",
                    &id,
                    body,
                    samples::envelope(&["space"], "test", "2026-11-02T10:00:00.000Z"),
                    Expect::Absent,
                )
                .expect("put applied candidate");
        }
    }

    #[test]
    fn plan_opens_only_due_documents() {
        let (_dir, host, call) = fixture();
        seed_docs(&host, 305, 5);
        let counts = host.counts.clone();
        let out = crate::plugin()
            .handle("curator-plan", json!({}), &mut Cx::new(call, host))
            .into_value();
        assert_eq!(out["success"], true, "{out}");
        assert_eq!(
            out["data"]["submit"].as_array().expect("submissions").len(),
            5
        );
        assert_eq!(counts.doc_get_calls.load(Ordering::Relaxed), 5);
        assert_eq!(*counts.metas.lock().expect("lock"), ["handbook/doc-299"]);
    }

    #[test]
    fn plan_uses_a_successor_added_between_listing_and_opening() {
        let (_dir, mut host, call) = fixture();
        seed_docs(&host, 2, 1);
        host.changed = true;
        let out = crate::plugin()
            .handle("curator-plan", json!({}), &mut Cx::new(call, host))
            .into_value();
        assert_eq!(
            out["data"]["submit"][0]["change"]["op"], "deprecate",
            "{out}"
        );
    }

    #[test]
    fn status_lists_candidates_once_and_looks_up_applied_sources_together() {
        let (_dir, host, call) = fixture();
        seed_applied(&host, 100);
        host.memory
            .invalidate(
                umbel_store::memory::Invalidate {
                    id: samples::memory_id(1),
                    at: host.now_ms,
                    valid_until: host.now_ms,
                    by: "human:ada".into(),
                    reason: umbel_store::memory::InvalidationReason::Outdated,
                    note: None,
                    expect_version: None,
                    trace_id: None,
                },
                &host.reader,
            )
            .expect("invalidate first source");
        let counts = host.counts.clone();
        let out = crate::plugin()
            .handle("curator-status", json!({}), &mut Cx::new(call, host))
            .into_value();
        assert_eq!(out["success"], true, "{out}");
        let expected: Vec<_> = (3..=100).map(|n| json!({
            "memory": samples::memory_id(n), "candidate": format!("c-{n:020x}"), "doc":"handbook/note"
        })).collect();
        assert_eq!(out["data"]["invalidatable"], json!(expected));
        assert_eq!(
            (
                counts.candidates.load(Ordering::Relaxed),
                counts.gets.load(Ordering::Relaxed)
            ),
            (1, 0)
        );
    }

    #[test]
    fn status_reports_an_unreadable_applied_source() {
        let (_dir, mut host, call) = fixture();
        seed_applied(&host, 1);
        host.unreadable = Some(samples::memory_id(1));
        let out = crate::plugin()
            .handle("curator-status", json!({}), &mut Cx::new(call, host))
            .into_value();
        assert_eq!(out["success"], false, "{out}");
        assert!(
            out["error"]["message"]
                .as_str()
                .expect("message")
                .contains("MEMORY_SEAL_INVALID")
        );
    }

    #[test]
    fn curator_candidates_checks_targets_with_doc_exists_without_doc_get() {
        let (_dir, host, call) = fixture();
        let counts = host.counts.clone();
        let docs = &host.docs;
        let memory = host.memory.as_ref();
        // Candidate 1 (existing readable target -> skipped: target-exists).
        write_fact(memory, 1, "Alpha", "Alpha fact.", "s1");
        write_fact(memory, 2, "Alpha", "Alpha fact.", "s2");
        // Candidate 2 (existing restricted target -> invisible to outsider -> ready).
        write_fact(memory, 3, "Beta", "Beta fact.", "s1");
        write_fact(memory, 4, "Beta", "Beta fact.", "s2");
        // Candidates 3 & 4 share one subject ("Gamma") with different texts -> same conflict_set
        // -> same target doc id (absent -> both ready, target id deduplicated in doc_exists).
        write_fact(memory, 5, "Gamma", "Gamma option one.", "s1");
        write_fact(memory, 6, "Gamma", "Gamma option one.", "s2");
        write_fact(memory, 7, "Gamma", "Gamma option two.", "s1");
        write_fact(memory, 8, "Gamma", "Gamma option two.", "s2");

        let cid_alpha = umbel_okf::draft::candidate_id("main", "human:ada", &samples::memory_id(1));
        let cid_beta = umbel_okf::draft::candidate_id("main", "human:ada", &samples::memory_id(3));
        let doc_alpha = format!("handbook/learned/{cid_alpha}");
        let doc_beta = format!("handbook/learned/{cid_beta}");

        docs.put_document(
            samples::document(&doc_alpha, &["space"], "# Existing Alpha\n", "t1"),
            Expect::Absent,
        )
        .expect("put alpha target");
        docs.put_document(
            samples::document(&doc_beta, &["group:platform"], "# Secret Beta\n", "t1"),
            Expect::Absent,
        )
        .expect("put beta restricted target");

        let mut cx = Cx::new(call, host);
        let out = crate::plugin()
            .handle("curator-candidates", json!({}), &mut cx)
            .into_value();
        assert_eq!(out["success"], json!(true), "{out}");

        assert_eq!(
            counts.doc_get_calls.load(Ordering::Relaxed),
            0,
            "curator-candidates must never call doc_get to check target existence"
        );
        assert_eq!(
            counts.doc_exists_calls.load(Ordering::Relaxed),
            1,
            "all ready targets must be checked in one doc_exists batch"
        );
        assert_eq!(
            counts.doc_exists_batches.lock().expect("lock")[0].len(),
            3,
            "4 ready candidates with 1 shared conflict-set target must deduplicate to 3 target ids"
        );

        let by_id: BTreeMap<String, (String, Option<String>)> = out["data"]["candidates"]
            .as_array()
            .expect("candidates array")
            .iter()
            .map(|c| {
                (
                    c["candidate"].as_str().expect("id").to_owned(),
                    (
                        c["status"].as_str().expect("status").to_owned(),
                        c["reason"].as_str().map(str::to_owned),
                    ),
                )
            })
            .collect();
        assert_eq!(
            by_id.get(&cid_alpha),
            Some(&("skipped".to_owned(), Some("target-exists".to_owned())))
        );
        assert_eq!(by_id.get(&cid_beta), Some(&("ready".to_owned(), None)));
        assert_eq!(out["data"]["counts"]["ready"], json!(3));
        assert_eq!(out["data"]["counts"]["skipped"], json!(1));
    }

    #[test]
    fn docs_exist_chunks_above_max_doc_exists_lookup() {
        let (_dir, host, call) = fixture();
        let counts = host.counts.clone();
        host.docs
            .put_document(
                samples::document("handbook/d-1004", &["space"], "# Last\n", "t1"),
                Expect::Absent,
            )
            .expect("put last");
        let cx = Cx::new(call, host);
        let ids: Vec<String> = (0..1005).map(|i| format!("handbook/d-{i:04}")).collect();
        let found = super::docs_exist(&cx, "main", &ids).expect("docs_exist chunked");
        assert_eq!(
            found,
            std::collections::BTreeSet::from(["handbook/d-1004".to_owned()])
        );
        let sizes: Vec<usize> = counts
            .doc_exists_batches
            .lock()
            .expect("lock")
            .iter()
            .map(Vec::len)
            .collect();
        assert_eq!(sizes, vec![1000, 5]);

        // The store refuses oversized batches. Repeated hits and misses cost no more reads.
        let mut refs = crate::review::References::default();
        refs.load(&cx, "main", ids.iter())
            .expect("chunked metadata");
        refs.load(&cx, "main", ids.iter()).expect("cached metadata");
        assert!(refs.get("handbook/d-1004").is_some());
        assert!(refs.get("handbook/d-1003").is_none());
        assert_eq!(*counts.metas.lock().expect("lock"), ids);
    }
}
