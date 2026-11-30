//! The suite's `lane`, `standing`, `matching` and `quota` groups fail on a broken backend (records host
//! specification, section 15.1): the embedded store behind a wrapper that breaks one rule of
//! the lane, of standing or of matching at a time, as `index_suite_detects.rs` does for the
//! index. Unbroken, the wrapper passes all three groups.

// Integration-test helpers fail by panicking; clippy exempts only `#[test]` bodies themselves.
use std::cell::Cell;
use std::path::Path;
use std::sync::Arc;

use serde_json::Value;
use umbel_store::conformance::{Outcome, Stores, run_groups};
use umbel_store::lane::{
    Decided, Decision, DeclaredPut, FindOrder, FindPage, LaneLimits, LaneRecord, LaneStatus,
    LaneWrite, MAX_MATCH_K, Marked, MatchPage, MatchResult, MatchVectors, MeaningState, OwnInfo,
    OwnMark, RecordDecision, RecordDecl, RecordFind, RecordMatch, ReindexReport, Standing,
    StandingView,
};
use umbel_store::{
    AccessSet, Change, ContentHash, DocMeta, Document, DocumentStore, DocumentWrite, Embedder,
    Envelope, Expect, ListQuery, MemoryFlag, ModelId, Page, ReaderFilter, Record, RecordMeta, Rev,
    StoreError,
};
use umbel_store_embedded::{SqliteStore, StoreOptions};

/// What is broken.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fault {
    None,
    /// `read_record` returns a record whoever asks.
    ReadIgnoresReader,
    /// `find_records` returns and counts every record, whoever asks.
    FindIgnoresReader,
    /// A page holds the reader's records, and its total counts everyone's.
    TotalCountsUnreadable,
    /// A ranked page holds the reader's records, ordered by statistics over everyone's.
    RankingCountsUnreadable,
    /// A ranked page is in id order.
    RankIgnored,
    /// A page never has a cursor.
    CursorLost,
    /// `cut` is never set.
    CutNeverSet,
    /// An undeclared put is followed by nothing: a rebuild runs at once, so the mark is lost.
    StaleServed,
    /// A read forgets which collections a command can write files into, so a mark counts
    /// wherever it was made.
    MarksCountWhereCommandsWrite,
    /// A read admits every standing, whatever its view admits.
    AdmitIgnored,
    /// A decision reaches a record whoever decides.
    DecideIgnoresReader,
    /// A withdrawal writes nothing.
    WithdrawKept,
    /// A label shows its source to a reader who may not read the cited document.
    SourceShownToEveryone,
    /// A mark naming other content than the document's is made on the document's.
    MarkIgnoresContent,
    /// Every stored document counts as held to its file, whoever put it.
    EveryDocumentHeld,
    /// A read counts the decisions and marks of a person the space no longer has.
    FormerPersonCounts,
    /// `match_records` answers as a reader of every record, whoever asks.
    MatchIgnoresReader,
    /// A match's lists hold the reader's records, scored with statistics over everyone's.
    MatchCountsUnreadable,
    /// A match's identical records are everyone's.
    IdenticalIgnoresReader,
    /// An excluded record is left out of both lists and is still counted.
    ExcludedStillCounted,
    /// The bound is the reader's share: a reader of less than every record is not refused.
    BoundIsTheReaders,
    /// A match is never refused for its kind's size.
    MatchNeverRefused,
    /// A match is refused when a text names a word that a record its reader may not read
    /// holds: the oracle step B4's review found in the work cap.
    RefusedForAHiddenWord,
    /// Every find is refused when a match of its kind would be, not only a ranked one.
    FindRefusedPastTheBound,
    /// A ranked find is never refused for its kind's size.
    RankedFindNeverRefused,
    /// A match's nearest are in id order.
    MatchUnordered,
    /// A match answers its 20 nearest, whatever `k` asks.
    KIgnored,
    /// A match admits every standing, whatever its view admits; reads and finds are honest.
    MatchAdmitsEverything,
    /// A hit's label shows its source to a reader who may not read the cited document.
    MatchShowsSource,
    /// `put_record_vector` ignores the digest check and stores for whatever digest the record holds.
    VectorDigestIgnored,
    /// `match_records` checks missing vectors across every record, not only the reader's.
    IncompleteCountsUnreadable,
    /// `match_records` with vectors answers as a reader of every record.
    VectorsIgnoreReader,
    /// `match_records` ignores `vectors.weight` and always uses `0.0`.
    WeightIgnored,
    /// A declared put is never held to its writer's quota (D212).
    QuotaIgnored,
    /// A declared put is held to one record and one posting fewer than its quota.
    QuotaOffByOne,
    /// `lane_status` reports no principal's use.
    UseHidden,
}

thread_local! {
    /// The fault of the suite this thread runs: the suite's `LaneOpen` is a plain function.
    static FAULT: Cell<Fault> = const { Cell::new(Fault::None) };
}

struct Faulty {
    inner: SqliteStore,
    /// The same store under the specification's own bounds.
    unbounded: SqliteStore,
    fault: Fault,
}

/// A reader of every record the suite writes.
fn everything() -> ReaderFilter {
    ReaderFilter::tokens([
        "space",
        "group:growers",
        "group:other",
        "principal:human:local",
    ])
    .unwrap()
}

/// The view a faulty read runs under.
fn faulty_view(fault: Fault, view: &StandingView) -> StandingView {
    let mut view = view.clone();
    match fault {
        Fault::MarksCountWhereCommandsWrite => view.command_writable.clear(),
        Fault::AdmitIgnored => {
            view.admit = vec![Standing::Unverified, Standing::Attested, Standing::Affirmed];
        }
        // The suite's first person, whoever the view of the read names.
        Fault::FormerPersonCounts => view.person.push("human:local".to_owned()),
        _ => {}
    }
    view
}

fn readable(record: &LaneRecord, reader: &ReaderFilter) -> bool {
    AccessSet::new(record.record.envelope.access.iter().map(String::as_str))
        .is_ok_and(|access| reader.admits(&access))
}

impl DocumentStore for Faulty {
    fn put_document(&self, doc: DocumentWrite, expect: Expect) -> Result<DocMeta, StoreError> {
        if self.fault == Fault::EveryDocumentHeld {
            return self.inner.put_document_held(doc, expect);
        }
        self.inner.put_document(doc, expect)
    }
    fn put_document_held(&self, doc: DocumentWrite, expect: Expect) -> Result<DocMeta, StoreError> {
        self.inner.put_document_held(doc, expect)
    }
    fn hold_document(&self, doc: &str, hash: &ContentHash) -> Result<bool, StoreError> {
        self.inner.hold_document(doc, hash)
    }
    fn unheld_documents(&self, collection: &str) -> Result<u64, StoreError> {
        self.inner.unheld_documents(collection)
    }
    fn delete_document(
        &self,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev, StoreError> {
        self.inner.delete_document(id, expect, envelope)
    }
    fn get_document(
        &self,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Document>, StoreError> {
        self.inner.get_document(id, reader)
    }
    fn list_documents(
        &self,
        query: &ListQuery,
        reader: &ReaderFilter,
    ) -> Result<Page<DocMeta>, StoreError> {
        self.inner.list_documents(query, reader)
    }
    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, StoreError> {
        self.inner.changes(after, limit, reader, trace)
    }
    fn head(&self) -> Result<Rev, StoreError> {
        self.inner.head()
    }
    fn put_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, StoreError> {
        let meta = self
            .inner
            .put_record(ns, kind, id, body, envelope, expect)?;
        if self.fault == Fault::StaleServed {
            // Whatever declaration the store holds for the kind, serve it again at once.
            let stored = self
                .inner
                .lane_status(ns, &placeholder(kind))?
                .stored
                .and_then(|text| serde_json::from_str::<Value>(&text).ok());
            if let Some(decl) = stored.as_ref().and_then(declaration) {
                self.inner
                    .reindex_records(ns, &decl, &|_| Vec::new(), None, false)?;
            }
        }
        Ok(meta)
    }
    fn get_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Record>, StoreError> {
        self.inner.get_record(ns, kind, id, reader)
    }
    fn list_records(
        &self,
        ns: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Page<Record>, StoreError> {
        self.inner.list_records(ns, kind, after, limit, reader)
    }
    fn put_declared_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
        lane: LaneWrite,
        writer: &ReaderFilter,
    ) -> Result<DeclaredPut, StoreError> {
        let mut lane = lane;
        match self.fault {
            Fault::QuotaIgnored => lane.quota = None,
            Fault::QuotaOffByOne => {
                if let Some(quota) = lane.quota.as_mut() {
                    quota.records = quota.records.saturating_sub(1);
                    quota.postings = quota.postings.saturating_sub(1);
                }
            }
            _ => {}
        }
        self.inner
            .put_declared_record(ns, decl, id, body, envelope, expect, lane, writer)
    }
    fn put_record_vector(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        digest: &[u8; 32],
        model: &ModelId,
        vector: Vec<f32>,
    ) -> Result<bool, StoreError> {
        if self.fault == Fault::VectorDigestIgnored
            && let Some(record) = self.inner.get_record(ns, &decl.kind, id, &everything())?
            && let Some(actual) = decl
                .match_pointer()
                .and_then(|p| p.get(&record.body))
                .and_then(Value::as_str)
                .and_then(umbel_store::lane::match_digest)
        {
            return self
                .inner
                .put_record_vector(ns, decl, id, &actual, model, vector);
        }
        self.inner
            .put_record_vector(ns, decl, id, digest, model, vector)
    }
    fn read_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Option<LaneRecord>, StoreError> {
        if self.fault == Fault::ReadIgnoresReader && !reader.is_derivation() {
            return self.inner.read_record(ns, decl, id, view, &everything());
        }
        let view = &faulty_view(self.fault, view);
        let mut found = self.inner.read_record(ns, decl, id, view, reader)?;
        if self.fault == Fault::SourceShownToEveryone
            && let Some(record) = &mut found
        {
            // The label a reader of every document would be given.
            record.label = self
                .inner
                .read_record(ns, decl, id, view, &everything())?
                .and_then(|seen| seen.label);
        }
        Ok(found)
    }
    fn find_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordFind,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<FindPage, StoreError> {
        if self.fault == Fault::RankedFindNeverRefused
            && let Err(StoreError::LaneTooBroad { .. }) =
                self.inner.find_records(ns, decl, query, view, reader)
        {
            return self.unbounded.find_records(ns, decl, query, view, reader);
        }
        if self.fault == Fault::FindRefusedPastTheBound && decl.matched.is_some() {
            let probe = RecordMatch {
                kind: decl.kind.clone(),
                texts: vec!["mulch".to_owned()],
                k: 1,
                keys: Vec::new(),
                standings: Vec::new(),
                verified_only: false,
                exclude: Vec::new(),
            };
            if let Err(error @ StoreError::LaneTooBroad { .. }) = self
                .inner
                .match_records(ns, decl, &probe, None, view, reader)
            {
                return Err(error);
            }
        }
        let asked = view.admit.clone();
        let view = &faulty_view(self.fault, view);
        let honest = self
            .inner
            .find_records(ns, decl, query, view, reader)
            .map(|page| FindPage {
                admitted: asked,
                ..page
            });
        if reader.is_derivation() {
            return honest;
        }
        let ranked = query.order == FindOrder::Rank;
        match self.fault {
            Fault::FindIgnoresReader => {
                self.inner
                    .find_records(ns, decl, query, view, &everything())
            }
            Fault::TotalCountsUnreadable => {
                let mut page = honest?;
                page.total = self
                    .inner
                    .find_records(ns, decl, query, view, &everything())?
                    .total;
                Ok(page)
            }
            Fault::RankingCountsUnreadable if ranked => {
                honest?;
                let whole = RecordFind {
                    after: None,
                    limit: 200,
                    ..query.clone()
                };
                let mut page = self
                    .inner
                    .find_records(ns, decl, &whole, view, &everything())?;
                page.items.retain(|item| readable(item, reader));
                page.total = query.total.then_some(page.items.len() as u64);
                page.next = None;
                Ok(page)
            }
            Fault::RankIgnored if ranked => {
                let mut page = honest?;
                page.items.sort_by(|a, b| a.record.id.cmp(&b.record.id));
                Ok(page)
            }
            Fault::CursorLost => honest.map(|page| FindPage { next: None, ..page }),
            Fault::CutNeverSet => honest.map(|page| FindPage { cut: false, ..page }),
            _ => honest,
        }
    }
    fn match_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<MatchPage, StoreError> {
        let asked = view.admit.clone();
        let mut view = faulty_view(self.fault, view);
        if self.fault == Fault::MatchAdmitsEverything {
            view.admit = vec![Standing::Unverified, Standing::Attested, Standing::Affirmed];
        }
        let view = &view;
        let as_asked = |page: MatchPage| MatchPage {
            admitted: asked.clone(),
            ..page
        };
        let honest = self
            .inner
            .match_records(ns, decl, query, vectors, view, reader)
            .map(as_asked);
        if reader.is_derivation() {
            return honest;
        }
        let reads = |id: &str| {
            self.inner
                .read_record(ns, decl, id, view, reader)
                .is_ok_and(|found| found.is_some())
        };
        let everyones = || {
            self.inner
                .match_records(ns, decl, query, vectors, view, &everything())
        };
        match self.fault {
            Fault::MatchIgnoresReader => everyones(),
            Fault::MatchCountsUnreadable => {
                honest?;
                let mut page = everyones()?;
                for result in &mut page.results {
                    result.identical.retain(|hit| reads(&hit.id));
                    result.nearest.retain(|hit| reads(&hit.id));
                }
                Ok(page)
            }
            Fault::IdenticalIgnoresReader => {
                let mut page = honest?;
                for (result, whole) in page.results.iter_mut().zip(everyones()?.results) {
                    result.identical = whole.identical;
                }
                Ok(page)
            }
            Fault::ExcludedStillCounted => {
                honest?;
                let counted = RecordMatch {
                    exclude: Vec::new(),
                    ..query.clone()
                };
                let mut page = self
                    .inner
                    .match_records(ns, decl, &counted, vectors, view, reader)?;
                for result in &mut page.results {
                    result
                        .identical
                        .retain(|hit| !query.exclude.contains(&hit.id));
                    result
                        .nearest
                        .retain(|hit| !query.exclude.contains(&hit.id));
                }
                Ok(page)
            }
            Fault::RefusedForAHiddenWord => {
                let page = honest?;
                let whole =
                    self.unbounded
                        .match_records(ns, decl, query, vectors, view, &everything())?;
                let seen = |result: &MatchResult| result.identical.len() + result.nearest.len();
                let hidden = page
                    .results
                    .iter()
                    .zip(&whole.results)
                    .any(|(own, all)| seen(all) > seen(own));
                if hidden {
                    return Err(StoreError::LaneTooBroad { limit: 0 });
                }
                Ok(page)
            }
            Fault::BoundIsTheReaders | Fault::MatchNeverRefused => match honest {
                Err(StoreError::LaneTooBroad { .. })
                    if self.fault == Fault::MatchNeverRefused
                        || reader.token_list() != everything().token_list() =>
                {
                    self.unbounded
                        .match_records(ns, decl, query, vectors, view, reader)
                }
                other => other,
            },
            Fault::CutNeverSet => honest.map(|mut page| {
                for result in &mut page.results {
                    result.cut = false;
                }
                page
            }),
            Fault::MatchUnordered => honest.map(|mut page| {
                for result in &mut page.results {
                    result.nearest.sort_by(|a, b| a.id.cmp(&b.id));
                }
                page
            }),
            Fault::KIgnored => {
                honest?;
                let all = RecordMatch {
                    k: MAX_MATCH_K,
                    ..query.clone()
                };
                self.inner
                    .match_records(ns, decl, &all, vectors, view, reader)
            }
            Fault::MatchShowsSource => {
                let mut page = honest?;
                for result in &mut page.results {
                    for hit in result.identical.iter_mut().chain(&mut result.nearest) {
                        // The label a reader of every document would be given.
                        hit.label = self
                            .inner
                            .read_record(ns, decl, &hit.id, view, &everything())?
                            .and_then(|seen| seen.label);
                    }
                }
                Ok(page)
            }
            Fault::IncompleteCountsUnreadable if vectors.is_some() => {
                let page = honest?;
                if matches!(page.meaning, MeaningState::Served(_))
                    && matches!(everyones()?.meaning, MeaningState::Incomplete)
                {
                    let mut fallback = self
                        .inner
                        .match_records(ns, decl, query, None, view, reader)
                        .map(as_asked)?;
                    fallback.meaning = MeaningState::Incomplete;
                    return Ok(fallback);
                }
                Ok(page)
            }
            Fault::VectorsIgnoreReader if vectors.is_some() => everyones(),
            Fault::WeightIgnored => match vectors {
                Some(mv) => {
                    let zeroed = MatchVectors {
                        weight: 0.0,
                        ..mv.clone()
                    };
                    self.inner
                        .match_records(ns, decl, query, Some(&zeroed), view, reader)
                        .map(as_asked)
                }
                None => honest,
            },
            _ => honest,
        }
    }
    fn decide_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        decision: RecordDecision,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Decided, StoreError> {
        match self.fault {
            Fault::DecideIgnoresReader if !reader.is_derivation() => {
                self.inner
                    .decide_record(ns, decl, id, decision, view, &everything())
            }
            Fault::WithdrawKept if decision.decision == Decision::Withdraw => {
                // Answer as if it had been withdrawn, and write nothing.
                let mut answered = self.inner.decide_record(
                    ns,
                    decl,
                    id,
                    RecordDecision {
                        decision: Decision::Affirm,
                        ..decision
                    },
                    view,
                    reader,
                )?;
                answered.label.standing = Standing::Unverified;
                answered.label.affirmed = None;
                Ok(answered)
            }
            _ => self
                .inner
                .decide_record(ns, decl, id, decision, view, reader),
        }
    }
    fn mark_document_own(
        &self,
        mark: OwnMark,
        reader: &ReaderFilter,
    ) -> Result<Marked, StoreError> {
        match self.inner.mark_document_own(mark.clone(), reader) {
            Err(StoreError::Conflict {
                current: Some(current),
            }) if self.fault == Fault::MarkIgnoresContent => self.inner.mark_document_own(
                OwnMark {
                    doc_hash: ContentHash::parse(&current)?,
                    ..mark
                },
                reader,
            ),
            other => other,
        }
    }
    fn unmark_document_own(
        &self,
        doc: &str,
        at: &str,
        trace_id: Option<&str>,
        reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        self.inner.unmark_document_own(doc, at, trace_id, reader)
    }
    fn unmark_document_own_by(
        &self,
        doc: &str,
        at: &str,
        trace_id: Option<&str>,
        by: Option<&str>,
        reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        self.inner
            .unmark_document_own_by(doc, at, trace_id, by, reader)
    }
    fn document_own(
        &self,
        doc: &str,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Option<OwnInfo>, StoreError> {
        self.inner
            .document_own(doc, &faulty_view(self.fault, view), reader)
    }
    fn reindex_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        scan: &dyn Fn(&str) -> Vec<MemoryFlag>,
        embedder: Option<&dyn Embedder>,
        vectors_only: bool,
    ) -> Result<ReindexReport, StoreError> {
        self.inner
            .reindex_records(ns, decl, scan, embedder, vectors_only)
    }
    fn lane_status(&self, ns: &str, decl: &RecordDecl) -> Result<LaneStatus, StoreError> {
        let status = self.inner.lane_status(ns, decl)?;
        Ok(if self.fault == Fault::UseHidden {
            LaneStatus {
                most_records: 0,
                most_postings: 0,
                ..status
            }
        } else {
            status
        })
    }
    fn forget_record_history(&self, ns: &str, kind: &str, id: &str) -> Result<u64, StoreError> {
        self.inner.forget_record_history(ns, kind, id)
    }
    fn checkpoint(&self) -> Result<(), StoreError> {
        self.inner.checkpoint()
    }
}

/// Any declaration of `kind`: `lane_status` answers the stored one whatever it is asked under.
fn placeholder(kind: &str) -> RecordDecl {
    RecordDecl {
        kind: kind.to_owned(),
        standing: false,
        text: Vec::new(),
        keys: vec![umbel_store::lane::Pointer::parse("/k").unwrap()],
        matched: None,
    }
}

/// A stored declaration's JSON as the declaration.
fn declaration(stored: &Value) -> Option<RecordDecl> {
    let pointers = |member: &str| -> Option<Vec<umbel_store::lane::Pointer>> {
        stored[member]
            .as_array()?
            .iter()
            .map(|value| umbel_store::lane::Pointer::parse(value.as_str()?).ok())
            .collect()
    };
    let text = pointers("text")?;
    let matched = stored["match"]
        .as_str()
        .and_then(|name| text.iter().position(|pointer| pointer.as_str() == name));
    Some(RecordDecl {
        kind: stored["kind"].as_str()?.to_owned(),
        standing: stored["standing"].as_bool()?,
        text,
        keys: pointers("keys")?,
        matched,
    })
}

fn open_lane(
    dir: &Path,
    space: &str,
    limits: LaneLimits,
) -> Result<Arc<dyn DocumentStore>, StoreError> {
    let inner = SqliteStore::open(dir, space, StoreOptions::default())?.with_lane_limits(limits);
    Ok(Arc::new(Faulty {
        inner,
        unbounded: SqliteStore::open(dir, space, StoreOptions::default())?,
        fault: FAULT.get(),
    }))
}

fn factory(dir: &Path, space: &str) -> Result<Stores, StoreError> {
    let graph = Arc::new(SqliteStore::open(dir, space, StoreOptions::default())?);
    Ok(Stores {
        documents: open_lane(dir, space, LaneLimits::default())?,
        graph,
        index: None,
        memory: None,
        memory_restore: None,
        lane: Some(open_lane),
        admin: None,
        hooks: umbel_store::conformance::Hooks::default(),
    })
}

/// The `lane` cases that fail on a backend with `fault`.
fn failures(fault: Fault) -> Vec<&'static str> {
    failures_of("lane", fault)
}

/// The cases of `group` that fail on a backend with `fault`.
fn failures_of(group: &str, fault: Fault) -> Vec<&'static str> {
    FAULT.set(fault);
    let report = run_groups(&factory, None, &[group]);
    assert!(report.skipped().is_empty(), "{:?}", report.skipped());
    report
        .group(group)
        .expect("the group ran")
        .cases
        .iter()
        .filter(|case| matches!(case.outcome, Outcome::Failed(_)))
        .map(|case| case.name)
        .collect()
}

#[test]
fn an_unfaulted_wrapper_passes_the_lane_group() {
    assert_eq!(failures(Fault::None), Vec::<&str>::new());
}

#[test]
fn each_lane_fault_fails_where_it_should() {
    for (fault, case) in [
        (
            Fault::ReadIgnoresReader,
            "a_reader_never_sees_a_record_it_may_not_read",
        ),
        (
            Fault::ReadIgnoresReader,
            "records_a_reader_cannot_read_change_no_read_of_its_own",
        ),
        (
            Fault::FindIgnoresReader,
            "a_reader_never_sees_a_record_it_may_not_read",
        ),
        (
            Fault::FindIgnoresReader,
            "records_a_reader_cannot_read_change_no_read_of_its_own",
        ),
        (
            Fault::TotalCountsUnreadable,
            "a_reader_never_sees_a_record_it_may_not_read",
        ),
        (
            Fault::RankingCountsUnreadable,
            "a_ranking_counts_only_what_its_reader_may_read",
        ),
        (
            Fault::RankIgnored,
            "a_text_query_ranks_the_fixture_as_the_formulas_do",
        ),
        (
            Fault::CursorLost,
            "the_three_orders_page_by_page_to_the_end_with_their_totals",
        ),
        (
            Fault::CutNeverSet,
            "cut_only_when_the_rarest_terms_postings_pass_the_bound_after_every_clause",
        ),
        (
            Fault::StaleServed,
            "an_undeclared_put_on_a_declared_kind_makes_it_stale",
        ),
        (
            Fault::VectorDigestIgnored,
            "put_record_vector_stores_for_the_digest_embedded_and_reindex_manages_vectors",
        ),
    ] {
        let failed = failures(fault);
        assert!(
            failed.contains(&case),
            "{fault:?} is not caught by {case}: {failed:?}"
        );
    }
}

#[test]
fn an_unfaulted_wrapper_passes_the_standing_group() {
    assert_eq!(failures_of("standing", Fault::None), Vec::<&str>::new());
}

#[test]
fn each_standing_fault_fails_where_it_should() {
    for (fault, case) in [
        (
            Fault::MarksCountWhereCommandsWrite,
            "a_mark_does_not_count_where_the_view_names_the_collection_command_writable",
        ),
        (
            Fault::AdmitIgnored,
            "admit_narrows_reads_finds_matches_totals_and_statistics",
        ),
        (
            Fault::MatchAdmitsEverything,
            "admit_narrows_reads_finds_matches_totals_and_statistics",
        ),
        (
            Fault::MatchShowsSource,
            "a_reader_who_cannot_read_the_cited_document_sees_the_basis_alone",
        ),
        (
            Fault::DecideIgnoresReader,
            "a_decision_reaches_only_a_record_its_reader_may_read_whatever_a_read_admits",
        ),
        (
            Fault::WithdrawKept,
            "affirm_and_withdraw_each_write_once_with_a_change_row",
        ),
        (
            Fault::SourceShownToEveryone,
            "a_reader_who_cannot_read_the_cited_document_sees_the_basis_alone",
        ),
        (
            Fault::SourceShownToEveryone,
            "an_unreadable_cited_document_moves_only_that_records_standing",
        ),
        (
            Fault::MarkIgnoresContent,
            "a_mark_names_the_content_it_was_made_on_and_is_withdrawn_by_an_unmark",
        ),
        (
            Fault::MarkIgnoresContent,
            "a_changed_document_lapses_attestation_and_citing_it_again_restores_it",
        ),
        (
            Fault::EveryDocumentHeld,
            "a_document_of_an_own_collection_attests_only_once_the_host_held_it_to_its_file",
        ),
        (
            Fault::FormerPersonCounts,
            "a_former_persons_decisions_and_marks_are_set_aside",
        ),
    ] {
        let failed = failures_of("standing", fault);
        assert!(
            failed.contains(&case),
            "{fault:?} is not caught by {case}: {failed:?}"
        );
    }
}

#[test]
fn an_unfaulted_wrapper_passes_the_matching_group() {
    assert_eq!(failures_of("matching", Fault::None), Vec::<&str>::new());
}

const UNREADABLE: &str = "a_reader_never_sees_a_record_it_may_not_read_in_a_match";
const STATISTICS: &str = "a_matchs_statistics_count_only_what_its_reader_may_read";
const DIFFERENTIAL: &str = "records_a_reader_cannot_read_change_no_match_of_its_own";
const EXCLUDE: &str = "exclude_leaves_a_record_out_of_both_lists_and_out_of_the_statistics";
const FIXTURE: &str =
    "the_words_score_of_every_fixture_pair_holds_to_four_places_in_both_orders_of_put";
const BOUND: &str = "past_its_bound_every_match_and_ranked_find_of_a_kind_is_refused_alike";
const PROBE: &str = "a_refusal_says_nothing_of_which_records_hold_a_word";

/// Each fault fails every one of its cases of the `matching` group.
fn matching_faults_fail(faults: &[(Fault, &[&str])]) {
    for (fault, cases) in faults {
        let failed = failures_of("matching", *fault);
        for case in *cases {
            assert!(
                failed.contains(case),
                "{fault:?} is not caught by {case}: {failed:?}"
            );
        }
    }
}

#[test]
fn each_matching_fault_of_access_fails_where_it_should() {
    matching_faults_fail(&[
        (
            Fault::MatchIgnoresReader,
            &[UNREADABLE, STATISTICS, DIFFERENTIAL],
        ),
        (
            Fault::MatchCountsUnreadable,
            &[UNREADABLE, STATISTICS, DIFFERENTIAL],
        ),
        (
            Fault::IdenticalIgnoresReader,
            &[UNREADABLE, STATISTICS, DIFFERENTIAL],
        ),
        (Fault::BoundIsTheReaders, &[BOUND, PROBE]),
        (Fault::MatchNeverRefused, &[BOUND, PROBE]),
        (Fault::RefusedForAHiddenWord, &[PROBE]),
        (Fault::FindRefusedPastTheBound, &[BOUND]),
        (Fault::RankedFindNeverRefused, &[BOUND]),
        (
            Fault::IncompleteCountsUnreadable,
            &[
                "incomplete_when_a_readable_record_lacks_a_vector_and_served_when_only_an_unreadable_one_does",
                "records_a_reader_cannot_read_change_no_vector_match_of_its_own",
            ],
        ),
        (
            Fault::VectorsIgnoreReader,
            &["records_a_reader_cannot_read_change_no_vector_match_of_its_own"],
        ),
    ]);
}

#[test]
fn each_matching_fault_of_scoring_fails_where_it_should() {
    matching_faults_fail(&[
        (Fault::ExcludedStillCounted, &[EXCLUDE, FIXTURE]),
        (
            Fault::CutNeverSet,
            &["cut_only_when_the_rarest_terms_postings_pass_the_bound_after_every_clause"],
        ),
        (
            Fault::MatchUnordered,
            &["ties_are_broken_by_id_in_byte_order", FIXTURE],
        ),
        (
            Fault::KIgnored,
            &["the_pool_keeps_sixty_four_and_k_cuts_the_nearest"],
        ),
        (
            Fault::WeightIgnored,
            &["with_vectors_meaning_and_fused_hold_to_four_places_and_order_by_fused_then_id"],
        ),
    ]);
}

#[test]
fn an_unfaulted_wrapper_passes_the_quota_group() {
    assert_eq!(failures_of("quota", Fault::None), Vec::<&str>::new());
}

#[test]
fn each_quota_fault_fails_where_it_should() {
    for (fault, cases) in [
        (
            Fault::QuotaIgnored,
            &[
                "a_writer_past_its_record_limit_is_refused_and_another_writer_is_not",
                "a_writer_past_its_posting_limit_is_refused_and_may_still_shrink",
                "under_a_lowered_quota_a_put_that_keeps_or_shrinks_is_admitted",
                "a_rewrite_by_another_principal_moves_the_whole_charge",
                "a_rebuild_sets_every_charge_refusing_nothing_and_counting_nothing_twice",
                "puts_by_one_writer_at_once_never_pass_its_quota_together",
            ][..],
        ),
        (
            Fault::QuotaOffByOne,
            &[
                "a_writer_past_its_record_limit_is_refused_and_another_writer_is_not",
                "a_writer_past_its_posting_limit_is_refused_and_may_still_shrink",
                "a_rewrite_by_another_principal_moves_the_whole_charge",
                "a_rebuild_sets_every_charge_refusing_nothing_and_counting_nothing_twice",
                "a_record_a_rebuild_leaves_without_lane_rows_releases_its_charge",
                "puts_by_one_writer_at_once_never_pass_its_quota_together",
            ][..],
        ),
        (
            Fault::UseHidden,
            &[
                "a_writer_past_its_record_limit_is_refused_and_another_writer_is_not",
                "a_writer_past_its_posting_limit_is_refused_and_may_still_shrink",
                "under_a_lowered_quota_a_put_that_keeps_or_shrinks_is_admitted",
                "a_rewrite_by_another_principal_moves_the_whole_charge",
                "a_rebuild_sets_every_charge_refusing_nothing_and_counting_nothing_twice",
            ][..],
        ),
    ] {
        let failed = failures_of("quota", fault);
        for case in cases {
            assert!(
                failed.contains(case),
                "{fault:?} is not caught by {case}: {failed:?}"
            );
        }
    }
}
