//! Shared acceptance and refusal fixture for archived `standing` and document `own` marks
//! across both `umbel-store-embedded` and `umbel-store-postgres` (#4540, D245).
//!
//! Both backends call the single pure rule in `umbel_store::archive` (`ArchivedStanding`,
//! `ArchivedOwn`, `ArchivedKindDecls`, `StandingImportPlan`). Every acceptance case checks that
//! both backends accept the archive, reach the same lane status, and re-export identical
//! `standing` and `own` JSON. Every refusal case checks that both backends refuse with
//! `StoreError::Invalid`, return the exact same message, and roll back completely.

use serde_json::{Value, json};
use umbel_store::admin::StoreAdmin;
use umbel_store::archive::{ArchiveItem, base64url_encode};
use umbel_store::conformance::samples;
use umbel_store::lane::{
    Decision, Evidence as LaneEvidence, LaneState, LaneWrite, OwnMark, Pointer, RecordDecision,
    RecordDecl, StandingView, extract,
};
use umbel_store::{Assurance, Backend, DocumentStore, Evidence, Expect, ReaderFilter, StoreError};
use umbel_store_embedded::{EmbeddedBackend, StoreOptions};
use umbel_store_postgres::{PgDocumentStore, PgSpaceAdmin};

use crate::pair::PgTestEnv;

fn claim_decl() -> RecordDecl {
    RecordDecl {
        kind: "claim".to_owned(),
        standing: true,
        text: vec![Pointer::parse("/statement").expect("pointer")],
        keys: Vec::new(),
        matched: Some(0),
    }
}

fn declared_assurance(with_evidence: bool) -> Assurance {
    if with_evidence {
        Assurance::declared(
            "work",
            "2026-12-02T08:00:00.000Z",
            "c1",
            Evidence {
                rule: "entra-passkey".to_owned(),
                acr_claim: "acrs".to_owned(),
                amr: vec!["fido".to_owned()],
            },
        )
    } else {
        Assurance::terminal()
    }
}

fn declared_assurance_json(with_evidence: bool) -> Value {
    let mut value = serde_json::to_value(declared_assurance(true)).expect("assurance json");
    if !with_evidence {
        value
            .as_object_mut()
            .expect("assurance object")
            .remove("evidence");
    }
    value
}

fn space_reader() -> ReaderFilter {
    ReaderFilter::tokens(["space"]).expect("reader")
}

/// Write one document (held + owned with declared assurance) and one declared record (with
/// evidence, vector, and an affirm decision), then export the canonical archive.
fn build_base_archive() -> Vec<ArchiveItem> {
    let dir = tempfile::tempdir().unwrap();
    let space = EmbeddedBackend::new(dir.path(), StoreOptions::default())
        .open_space("main")
        .expect("source space");
    let reader = space_reader();
    let decl = claim_decl();

    let doc = samples::document("notes/a", &["space"], "Tea is better than coffee", "t1");
    let doc_meta = space
        .documents
        .put_document_held(doc, Expect::Absent)
        .expect("put_document_held");
    space
        .documents
        .mark_document_own(
            OwnMark {
                doc: "notes/a".to_owned(),
                doc_hash: doc_meta.content_hash.clone(),
                speaker: Some("ada".to_owned()),
                by: "human:ada".to_owned(),
                at: "2026-12-02T08:00:00.000Z".to_owned(),
                assurance: declared_assurance(true),
                trace_id: Some("tr-own-1".to_owned()),
            },
            &reader,
        )
        .expect("mark_document_own");

    let body = json!({ "statement": "Tea is better than coffee" });
    let extracted = extract(&decl, &body).expect("extract");
    let digest = extracted.match_digest.expect("match digest");

    space
        .documents
        .put_declared_record(
            "notes",
            &decl,
            "c1",
            body,
            samples::envelope(&["space"], "t2", "2026-12-02T08:00:00.000Z"),
            Expect::Absent,
            LaneWrite {
                evidence: Some(LaneEvidence {
                    doc: "notes/a".to_owned(),
                    doc_hash: doc_meta.content_hash,
                    units: vec![1, 2],
                    rule: "sentences/1".to_owned(),
                    speaker: Some("ada".to_owned()),
                    verbatim: true,
                }),
                ..LaneWrite::default()
            },
            &reader,
        )
        .expect("put_declared_record");

    space
        .documents
        .put_record_vector(
            "notes",
            &decl,
            "c1",
            &digest,
            &umbel_store::ModelId::parse("embed-test@0123456789abcdef").expect("model"),
            vec![1.0, 0.0, 0.0],
        )
        .expect("put_record_vector");

    let view = StandingView {
        own: Vec::new(),
        command_writable: Vec::new(),
        person: vec!["human:ada".to_owned()],
        admit: Vec::new(),
        levels: Vec::new(),
    };

    space
        .documents
        .decide_record(
            "notes",
            &decl,
            "c1",
            RecordDecision {
                decision: Decision::Affirm,
                by: "human:ada".to_owned(),
                at: "2026-12-02T08:01:00.000Z".to_owned(),
                assurance: declared_assurance(true),
                trace_id: Some("tr-dec-1".to_owned()),
            },
            &view,
            &reader,
        )
        .expect("decide_record");

    let mut items = Vec::new();
    space
        .admin
        .export(&mut |item| {
            items.push(item);
            Ok(())
        })
        .expect("export");
    items
}

fn find_record_mut<'a>(
    items: &'a mut [ArchiveItem],
    target_id: &str,
) -> (&'a mut Value, &'a mut Option<Value>) {
    for item in items {
        if let ArchiveItem::Record {
            id, body, standing, ..
        } = item
            && id == target_id
        {
            return (body, standing);
        }
    }
    panic!("record `{target_id}` not found in base archive");
}

fn find_standing_mut(items: &mut [ArchiveItem]) -> &mut serde_json::Map<String, Value> {
    let (_, standing) = find_record_mut(items, "c1");
    standing
        .as_mut()
        .expect("base record carries standing")
        .as_object_mut()
        .expect("standing is an object")
}

fn find_own_mut(items: &mut [ArchiveItem]) -> &mut serde_json::Map<String, Value> {
    for item in items {
        if let ArchiveItem::Document {
            id, own: Some(own), ..
        } = item
            && id == "notes/a"
        {
            return own.as_object_mut().expect("own is an object");
        }
    }
    panic!("document `notes/a` own mark not found in base archive");
}

/// Update `c1`'s body in both the record item and its matching change-log entry so `ChangeLogCheck`
/// stays satisfied when an acceptance case alters the body (e.g. making it unindexable).
fn set_record_body(items: &mut [ArchiveItem], new_body: Value) {
    let new_hash = umbel_store::ContentHash::of(umbel_store::canonical_json(&new_body).as_bytes())
        .as_str()
        .to_owned();
    let mut rec_rev = 0;
    for item in items.iter_mut() {
        if let ArchiveItem::Record { id, rev, body, .. } = item
            && id == "c1"
        {
            *body = new_body.clone();
            rec_rev = *rev;
        }
    }
    let rec_target = umbel_store::record_target("notes", "claim", "c1");
    for item in items.iter_mut() {
        if let ArchiveItem::Change {
            rev,
            target,
            content_hash,
            ..
        } = item
            && *rev == rec_rev
            && *target == rec_target
        {
            *content_hash = Some(new_hash.clone());
        }
    }
}

/// Append a second record `c2` (plus its change log entry) with `standing_c2` so multi-record
/// standing checks (like conflicting kind declarations) satisfy `ArchiveOrder` and `ChangeLogCheck`.
fn add_second_record(items: &mut Vec<ArchiveItem>, standing_c2: Value) {
    let body = json!({ "statement": "Second claim" });
    let hash = umbel_store::ContentHash::of(umbel_store::canonical_json(&body).as_bytes())
        .as_str()
        .to_owned();
    let next_rev = items
        .iter()
        .filter_map(|item| match item {
            ArchiveItem::Change { rev, .. } => Some(*rev),
            _ => None,
        })
        .max()
        .unwrap_or(0)
        + 1;
    let envelope = serde_json::to_value(samples::envelope(
        &["space"],
        "t-c2",
        "2026-12-02T08:02:00.000Z",
    ))
    .expect("envelope json");
    items.push(ArchiveItem::Record {
        ns: "notes".to_owned(),
        record_kind: "claim".to_owned(),
        id: "c2".to_owned(),
        rev: next_rev,
        body,
        envelope,
        standing: Some(standing_c2),
    });
    items.push(ArchiveItem::Change {
        rev: next_rev,
        change: "record".to_owned(),
        target: umbel_store::record_target("notes", "claim", "c2"),
        content_hash: Some(hash),
        trace_id: Some("t-c2".to_owned()),
        at: "2026-12-02T08:02:00.000Z".to_owned(),
        access: Some(vec!["space".to_owned()]),
        principal: None,
    });
    items.sort_by_key(ArchiveItem::sort_key);
}

#[derive(Debug, PartialEq, Eq)]
struct ImportedSummary {
    state: LaneState,
    records: u64,
    unindexed: u64,
    standing: Option<Value>,
    own: Option<Value>,
}

fn run_on_embedded(
    root: &std::path::Path,
    items: Vec<ArchiveItem>,
) -> (Result<(), StoreError>, Option<ImportedSummary>, bool) {
    let space = EmbeddedBackend::new(root, StoreOptions::default())
        .open_space("main")
        .expect("embedded target");
    let result = space.admin.import(&mut items.into_iter().map(Ok));
    let reader = space_reader();
    let any_doc = space
        .documents
        .get_document("notes/a", &reader)
        .expect("get_document")
        .is_some();
    let any_rec = space
        .documents
        .get_record("notes", "claim", "c1", &reader)
        .expect("get_record")
        .is_some();
    // A proxy for "nothing written": each importer runs in one transaction, so a refusal that
    // left these two rows out left every lane row out too.
    let written = any_doc || any_rec;
    let summary = if result.is_ok() {
        let status = space
            .documents
            .lane_status("notes", &claim_decl())
            .expect("lane_status");
        let mut standing = None;
        let mut own = None;
        space
            .admin
            .export(&mut |item| {
                match item {
                    ArchiveItem::Record {
                        id, standing: st, ..
                    } if id == "c1" => standing = st,
                    ArchiveItem::Document { id, own: ow, .. } if id == "notes/a" => own = ow,
                    _ => {}
                }
                Ok(())
            })
            .expect("re-export");
        Some(ImportedSummary {
            state: status.state,
            records: status.records,
            unindexed: status.unindexed,
            standing,
            own,
        })
    } else {
        None
    };
    (result, summary, written)
}

fn run_on_postgres_ctx(
    ctx: umbel_store_postgres::PgSpaceContext,
    items: Vec<ArchiveItem>,
) -> (Result<(), StoreError>, Option<ImportedSummary>, bool) {
    let docs = PgDocumentStore::new(ctx.clone());
    let admin = PgSpaceAdmin::new(ctx);
    let result = admin.import(&mut items.into_iter().map(Ok));
    let reader = space_reader();
    let any_doc = docs
        .get_document("notes/a", &reader)
        .expect("get_document")
        .is_some();
    let any_rec = docs
        .get_record("notes", "claim", "c1", &reader)
        .expect("get_record")
        .is_some();
    // A proxy for "nothing written": each importer runs in one transaction, so a refusal that
    // left these two rows out left every lane row out too.
    let written = any_doc || any_rec;
    let summary = if result.is_ok() {
        let status = docs
            .lane_status("notes", &claim_decl())
            .expect("lane_status");
        let mut standing = None;
        let mut own = None;
        admin
            .export(&mut |item| {
                match item {
                    ArchiveItem::Record {
                        id, standing: st, ..
                    } if id == "c1" => standing = st,
                    ArchiveItem::Document { id, own: ow, .. } if id == "notes/a" => own = ow,
                    _ => {}
                }
                Ok(())
            })
            .expect("re-export");
        Some(ImportedSummary {
            state: status.state,
            records: status.records,
            unindexed: status.unindexed,
            standing,
            own,
        })
    } else {
        None
    };
    (result, summary, written)
}

fn run_on_postgres(
    pg: &PgTestEnv,
    tag: &str,
    cache: &std::path::Path,
    items: Vec<ArchiveItem>,
) -> (Result<(), StoreError>, Option<ImportedSummary>, bool) {
    let ctx = pg.provision_space_as("main", tag, cache);
    run_on_postgres_ctx(ctx, items)
}

struct AcceptanceCase {
    name: &'static str,
    mutate: fn(&mut Vec<ArchiveItem>),
    expected_state: LaneState,
    expected_records: u64,
    expected_unindexed: u64,
    expect_evidence: bool,
    expect_vectors: bool,
    expect_affirmed: bool,
}

struct RefusalCase {
    name: &'static str,
    mutate: fn(&mut Vec<ArchiveItem>),
    expected_substring: &'static str,
}

#[test]
fn archived_standing_and_own_acceptance_and_refusal_parity() {
    let base = build_base_archive();
    let pg = PgTestEnv::start();
    let targets = tempfile::tempdir().unwrap();
    let cache = tempfile::tempdir().unwrap();

    let acceptance_cases: &[AcceptanceCase] = &[
        AcceptanceCase {
            name: "valid_indexed_ready",
            mutate: |_| {},
            expected_state: LaneState::Ready,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: true,
            expect_vectors: true,
            expect_affirmed: true,
        },
        AcceptanceCase {
            name: "valid_unsorted_duplicate_flags_normalized",
            mutate: |items| {
                find_standing_mut(items).insert(
                    "flags".to_owned(),
                    json!(["instruction-like", "hidden-text", "instruction-like"]),
                );
            },
            expected_state: LaneState::Ready,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: true,
            expect_vectors: true,
            expect_affirmed: true,
        },
        AcceptanceCase {
            name: "valid_stale_explicit_bindings_preserved",
            mutate: |items| {
                find_standing_mut(items).insert("kindStale".to_owned(), json!(true));
            },
            expected_state: LaneState::Stale,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: true,
            expect_vectors: true,
            expect_affirmed: true,
        },
        AcceptanceCase {
            name: "valid_stale_unbound_clears_dependents",
            mutate: |items| {
                let st = find_standing_mut(items);
                st.remove("laneWordingHash");
                st.remove("laneMatchDigest");
                st.insert("affirmedSeq".to_owned(), Value::Null);
            },
            expected_state: LaneState::Stale,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: false,
            expect_vectors: false,
            expect_affirmed: false,
        },
        AcceptanceCase {
            name: "valid_stale_affirmed_wording_proves_bindings",
            mutate: |items| {
                let st = find_standing_mut(items);
                st.insert("kindStale".to_owned(), json!(true));
                st.remove("laneWordingHash");
                st.remove("laneMatchDigest");
            },
            expected_state: LaneState::Stale,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: true,
            expect_vectors: true,
            expect_affirmed: true,
        },
        AcceptanceCase {
            name: "valid_stale_unindexable_body_keeps_explicit_overrides",
            mutate: |items| {
                // Put a non-string at `/statement` so extraction fails; explicit bindings survive stale import.
                set_record_body(items, json!({ "statement": 123 }));
            },
            expected_state: LaneState::Stale,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: true,
            expect_vectors: true,
            expect_affirmed: true,
        },
        AcceptanceCase {
            name: "valid_unindexed_unindexable_stays_ready",
            mutate: |items| {
                set_record_body(items, json!({ "statement": 123 }));
                let st = find_standing_mut(items);
                st.insert("unindexed".to_owned(), json!(true));
                st.insert("kindStale".to_owned(), json!(false));
                st.insert("createdRev".to_owned(), json!(0));
                st.insert("createdAt".to_owned(), json!("1970-01-01T00:00:00.000Z"));
                st.insert("flags".to_owned(), json!([]));
                st.insert("affirmedSeq".to_owned(), Value::Null);
                st.insert("evidence".to_owned(), Value::Null);
                st.insert("vectors".to_owned(), json!([]));
                st.remove("laneWordingHash");
                st.remove("laneMatchDigest");
            },
            expected_state: LaneState::Ready,
            expected_records: 1,
            expected_unindexed: 1,
            expect_evidence: false,
            expect_vectors: false,
            expect_affirmed: false,
        },
        AcceptanceCase {
            name: "valid_unindexed_indexable_promotes_stale",
            mutate: |items| {
                let st = find_standing_mut(items);
                st.insert("unindexed".to_owned(), json!(true));
                st.insert("kindStale".to_owned(), json!(false));
                st.insert("createdRev".to_owned(), json!(0));
                st.insert("createdAt".to_owned(), json!("1970-01-01T00:00:00.000Z"));
                st.insert("flags".to_owned(), json!([]));
                st.insert("affirmedSeq".to_owned(), Value::Null);
                st.insert("evidence".to_owned(), Value::Null);
                st.insert("vectors".to_owned(), json!([]));
                st.remove("laneWordingHash");
                st.remove("laneMatchDigest");
            },
            expected_state: LaneState::Stale,
            expected_records: 1,
            expected_unindexed: 1,
            expect_evidence: false,
            expect_vectors: false,
            expect_affirmed: false,
        },
        AcceptanceCase {
            name: "valid_own_null_optional_members",
            mutate: |items| {
                let own = find_own_mut(items);
                own.insert("speaker".to_owned(), Value::Null);
                own.insert("traceId".to_owned(), Value::Null);
            },
            expected_state: LaneState::Ready,
            expected_records: 1,
            expected_unindexed: 0,
            expect_evidence: true,
            expect_vectors: true,
            expect_affirmed: true,
        },
    ];

    let mut failures = Vec::new();
    for (idx, case) in acceptance_cases.iter().enumerate() {
        let mut items = base.clone();
        (case.mutate)(&mut items);
        let source_own = Value::Object(find_own_mut(&mut items).clone());
        let source_decisions = find_standing_mut(&mut items)["decisions"].clone();

        let (e_res, e_sum, _) =
            run_on_embedded(&targets.path().join(format!("acc-e-{idx}")), items.clone());
        let (p_res, p_sum, _) = run_on_postgres(&pg, &format!("st-acc-{idx}"), cache.path(), items);

        if e_res.is_err() || p_res.is_err() {
            failures.push(format!(
                "acceptance `{}`: embedded={e_res:?}, postgres={p_res:?}",
                case.name
            ));
            continue;
        }
        let e_sum = e_sum.expect("embedded summary");
        let p_sum = p_sum.expect("postgres summary");
        if e_sum != p_sum {
            failures.push(format!(
                "acceptance `{}`: embedded and postgres diverged:\n  embedded: {e_sum:?}\n  postgres: {p_sum:?}",
                case.name
            ));
            continue;
        }
        if e_sum.state != case.expected_state
            || e_sum.records != case.expected_records
            || e_sum.unindexed != case.expected_unindexed
        {
            failures.push(format!(
                "acceptance `{}`: expected ({:?}, {}, {}), got ({:?}, {}, {})",
                case.name,
                case.expected_state,
                case.expected_records,
                case.expected_unindexed,
                e_sum.state,
                e_sum.records,
                e_sum.unindexed
            ));
        }
        // Both importers losing the same mark or history would still agree with each other.
        if e_sum.own.as_ref() != Some(&source_own) {
            failures.push(format!(
                "acceptance `{}`: re-exported own differs from the archive: {:?}",
                case.name, e_sum.own
            ));
        }
        let st = e_sum.standing.expect("re-exported standing");
        if st["decisions"] != source_decisions {
            failures.push(format!(
                "acceptance `{}`: re-exported decisions differ from the archive: {}",
                case.name, st["decisions"]
            ));
        }
        if (!st["evidence"].is_null()) != case.expect_evidence
            || (!st["vectors"].as_array().unwrap().is_empty()) != case.expect_vectors
            || (!st["affirmedSeq"].is_null()) != case.expect_affirmed
        {
            failures.push(format!(
                "acceptance `{}`: unexpected dependents in re-exported standing: {st}",
                case.name
            ));
        }
        if case.name == "valid_unsorted_duplicate_flags_normalized"
            && st["flags"] != json!(["hidden-text", "instruction-like"])
        {
            failures.push(format!(
                "acceptance `{}`: flags not normalized: {}",
                case.name, st["flags"]
            ));
        }
    }

    let refusal_cases: &[RefusalCase] = &[
        RefusalCase {
            name: "standing_missing_decl",
            mutate: |items| {
                find_standing_mut(items).remove("decl");
            },
            expected_substring: "archived standing has no `decl`",
        },
        RefusalCase {
            name: "standing_wrong_kind",
            mutate: |items| {
                let mut other = claim_decl();
                other.kind = "other".to_owned();
                find_standing_mut(items).insert("decl".to_owned(), other.to_json());
            },
            expected_substring: "archived standing declares another kind than its record's",
        },
        RefusalCase {
            name: "standing_missing_created_rev",
            mutate: |items| {
                find_standing_mut(items).remove("createdRev");
            },
            expected_substring: "archived standing has no `createdRev`",
        },
        RefusalCase {
            name: "standing_non_int_created_rev",
            mutate: |items| {
                find_standing_mut(items).insert("createdRev".to_owned(), json!("1"));
            },
            expected_substring: "archived standing `createdRev` is not an integer",
        },
        RefusalCase {
            name: "standing_negative_created_rev",
            mutate: |items| {
                find_standing_mut(items).insert("createdRev".to_owned(), json!(-1));
            },
            expected_substring: "archived standing `createdRev` is negative",
        },
        RefusalCase {
            name: "standing_unindexed_negative_created_rev",
            mutate: |items| {
                let st = find_standing_mut(items);
                st.insert("unindexed".to_owned(), json!(true));
                st.insert("createdRev".to_owned(), json!(-1));
            },
            expected_substring: "archived standing `createdRev` is negative",
        },
        RefusalCase {
            name: "standing_missing_created_at",
            mutate: |items| {
                find_standing_mut(items).remove("createdAt");
            },
            expected_substring: "archived standing has no `createdAt`",
        },
        RefusalCase {
            name: "standing_bad_created_at",
            mutate: |items| {
                find_standing_mut(items).insert("createdAt".to_owned(), json!("yesterday"));
            },
            expected_substring: "archived standing `createdAt` is not an RFC 3339 timestamp",
        },
        RefusalCase {
            name: "standing_unindexed_bad_created_at",
            mutate: |items| {
                let st = find_standing_mut(items);
                st.insert("unindexed".to_owned(), json!(true));
                st.insert("createdAt".to_owned(), json!("yesterday"));
            },
            expected_substring: "archived standing `createdAt` is not an RFC 3339 timestamp",
        },
        RefusalCase {
            name: "standing_unknown_flag",
            mutate: |items| {
                find_standing_mut(items).insert("flags".to_owned(), json!(["no-such-finding"]));
            },
            expected_substring: "archived standing `flags`",
        },
        RefusalCase {
            name: "standing_flags_not_array",
            mutate: |items| {
                find_standing_mut(items).insert("flags".to_owned(), json!("hidden-text"));
            },
            expected_substring: "archived standing `flags`",
        },
        RefusalCase {
            name: "standing_missing_kind_stale",
            mutate: |items| {
                find_standing_mut(items).remove("kindStale");
            },
            expected_substring: "archived standing has no `kindStale`",
        },
        RefusalCase {
            name: "standing_non_bool_kind_stale",
            mutate: |items| {
                find_standing_mut(items).insert("kindStale".to_owned(), json!("yes"));
            },
            expected_substring: "archived standing `kindStale`",
        },
        RefusalCase {
            name: "standing_non_bool_unindexed",
            mutate: |items| {
                find_standing_mut(items).insert("unindexed".to_owned(), json!("yes"));
            },
            expected_substring: "archived standing `unindexed`",
        },
        RefusalCase {
            name: "standing_non_int_affirmed_seq",
            mutate: |items| {
                find_standing_mut(items).insert("affirmedSeq".to_owned(), json!("1"));
            },
            expected_substring: "archived standing `affirmedSeq`",
        },
        RefusalCase {
            name: "standing_evidence_missing_doc",
            mutate: |items| {
                find_standing_mut(items)["evidence"]
                    .as_object_mut()
                    .unwrap()
                    .remove("doc");
            },
            expected_substring: "`doc`",
        },
        RefusalCase {
            name: "standing_evidence_units_not_numbers",
            mutate: |items| {
                find_standing_mut(items)["evidence"]["units"] = json!(["one"]);
            },
            expected_substring: "archived evidence `units`",
        },
        RefusalCase {
            name: "standing_evidence_non_string_speaker",
            mutate: |items| {
                find_standing_mut(items)["evidence"]["speaker"] = json!(42);
            },
            expected_substring: "archived evidence `speaker`",
        },
        RefusalCase {
            name: "standing_evidence_non_bool_verbatim",
            mutate: |items| {
                find_standing_mut(items)["evidence"]["verbatim"] = json!("yes");
            },
            expected_substring: "archived evidence `verbatim`",
        },
        RefusalCase {
            name: "standing_vectors_not_array",
            mutate: |items| {
                find_standing_mut(items).insert("vectors".to_owned(), json!({}));
            },
            expected_substring: "archived standing `vectors` is not an array",
        },
        RefusalCase {
            name: "standing_vector_bad_base64",
            mutate: |items| {
                find_standing_mut(items).insert(
                    "vectors".to_owned(),
                    json!([{ "model": "embed-test@0123456789abcdef", "vector": "!!!not-base64!!!" }]),
                );
            },
            expected_substring: "base64url",
        },
        RefusalCase {
            name: "standing_vector_partial_f32_bytes",
            mutate: |items| {
                find_standing_mut(items).insert(
                    "vectors".to_owned(),
                    json!([{ "model": "embed-test@0123456789abcdef", "vector": base64url_encode(&[0x01]) }]),
                );
            },
            expected_substring: "archived vector `vector` must be non-empty little-endian f32 bytes",
        },
        RefusalCase {
            name: "standing_vector_empty_bytes",
            mutate: |items| {
                find_standing_mut(items).insert(
                    "vectors".to_owned(),
                    json!([{ "model": "embed-test@0123456789abcdef", "vector": base64url_encode(&[]) }]),
                );
            },
            expected_substring: "archived vector `vector` must be non-empty little-endian f32 bytes",
        },
        RefusalCase {
            name: "standing_vector_duplicate_model",
            mutate: |items| {
                let one = base64url_encode(&1.0_f32.to_le_bytes());
                let two = base64url_encode(&2.0_f32.to_le_bytes());
                find_standing_mut(items).insert(
                    "vectors".to_owned(),
                    json!([
                        { "model": "embed-test@0123456789abcdef", "vector": one },
                        { "model": "embed-test@0123456789abcdef", "vector": two },
                    ]),
                );
            },
            expected_substring: "archived standing `vectors` repeats model",
        },
        RefusalCase {
            name: "standing_decisions_not_array",
            mutate: |items| {
                find_standing_mut(items).insert("decisions".to_owned(), json!({}));
            },
            expected_substring: "archived standing `decisions` is not an array",
        },
        RefusalCase {
            name: "standing_decision_bad_choice",
            mutate: |items| {
                find_standing_mut(items)["decisions"][0]["decision"] = json!("approve");
            },
            expected_substring: "an archived decision is affirm or withdraw",
        },
        RefusalCase {
            name: "standing_decision_declared_without_evidence",
            mutate: |items| {
                find_standing_mut(items)["decisions"][0]["assurance"] =
                    declared_assurance_json(false);
            },
            expected_substring: "archived decision `assurance`",
        },
        RefusalCase {
            name: "standing_decision_negative_seq",
            mutate: |items| {
                find_standing_mut(items)["decisions"][0]["seq"] = json!(-1);
            },
            expected_substring: "archived decision `seq` is negative",
        },
        RefusalCase {
            name: "standing_decision_bad_at",
            mutate: |items| {
                find_standing_mut(items)["decisions"][0]["at"] = json!("yesterday");
            },
            expected_substring: "archived decision `at` is not an RFC 3339 timestamp",
        },
        RefusalCase {
            name: "standing_decision_duplicate_seq_same_record",
            mutate: |items| {
                let decs = find_standing_mut(items)["decisions"]
                    .as_array_mut()
                    .expect("decisions array");
                let dup = decs[0].clone();
                decs.push(dup);
            },
            expected_substring: "archive repeats decision `seq`",
        },
        RefusalCase {
            name: "standing_decision_duplicate_seq_across_records",
            mutate: |items| {
                let mut st2 = Value::Object(find_standing_mut(items).clone());
                st2["affirmedSeq"] = Value::Null;
                st2["evidence"] = Value::Null;
                st2["vectors"] = json!([]);
                st2.as_object_mut().unwrap().remove("laneWordingHash");
                st2.as_object_mut().unwrap().remove("laneMatchDigest");
                add_second_record(items, st2);
            },
            expected_substring: "archive repeats decision `seq`",
        },
        RefusalCase {
            // Refused by `plan_import`, after the record row is written: only the import's
            // single transaction keeps it from committing.
            name: "standing_stale_affirmed_wording_not_a_content_hash",
            mutate: |items| {
                let st = find_standing_mut(items);
                st.insert("kindStale".to_owned(), json!(true));
                st.remove("laneWordingHash");
                st["decisions"][0]["wordingHash"] = json!("w");
            },
            expected_substring: "archived standing `laneWordingHash`",
        },
        RefusalCase {
            name: "standing_decision_non_string_trace_id",
            mutate: |items| {
                find_standing_mut(items)["decisions"][0]["traceId"] = json!(99);
            },
            expected_substring: "archived decision `traceId`",
        },
        RefusalCase {
            name: "standing_bad_wording_hash_type",
            mutate: |items| {
                find_standing_mut(items).insert("laneWordingHash".to_owned(), json!(123));
            },
            expected_substring: "archived standing `laneWordingHash` must be a string or null",
        },
        RefusalCase {
            name: "standing_bad_wording_hash_value",
            mutate: |items| {
                find_standing_mut(items).insert("laneWordingHash".to_owned(), json!("not-a-hash"));
            },
            expected_substring: "archived standing `laneWordingHash`",
        },
        RefusalCase {
            name: "standing_bad_match_digest_type",
            mutate: |items| {
                find_standing_mut(items).insert("laneMatchDigest".to_owned(), json!(123));
            },
            expected_substring: "archived standing `laneMatchDigest` must be a string or null",
        },
        RefusalCase {
            name: "standing_bad_match_digest_length",
            mutate: |items| {
                find_standing_mut(items).insert(
                    "laneMatchDigest".to_owned(),
                    json!(base64url_encode(&[1, 2, 3])),
                );
            },
            expected_substring: "archived standing `laneMatchDigest` must decode to 32 bytes",
        },
        RefusalCase {
            name: "standing_conflicting_kind_decl",
            mutate: |items| {
                let mut other_decl = claim_decl();
                other_decl.standing = false;
                let mut st2 = Value::Object(find_standing_mut(items).clone());
                st2["decl"] = other_decl.to_json();
                st2["decisions"] = json!([]);
                st2["affirmedSeq"] = Value::Null;
                add_second_record(items, st2);
            },
            expected_substring: "archive contains conflicting declarations for record kind `notes/claim`",
        },
        RefusalCase {
            name: "own_missing_doc_hash",
            mutate: |items| {
                find_own_mut(items).remove("docHash");
            },
            expected_substring: "`docHash`",
        },
        RefusalCase {
            name: "own_non_int_rev",
            mutate: |items| {
                find_own_mut(items).insert("rev".to_owned(), json!("1"));
            },
            expected_substring: "`rev`",
        },
        RefusalCase {
            name: "own_negative_rev",
            mutate: |items| {
                find_own_mut(items).insert("rev".to_owned(), json!(-1));
            },
            expected_substring: "archived own `rev` is negative",
        },
        RefusalCase {
            name: "own_declared_without_evidence",
            mutate: |items| {
                find_own_mut(items).insert("assurance".to_owned(), declared_assurance_json(false));
            },
            expected_substring: "archived own `assurance`",
        },
        RefusalCase {
            name: "own_non_string_speaker",
            mutate: |items| {
                find_own_mut(items).insert("speaker".to_owned(), json!(123));
            },
            expected_substring: "archived own `speaker`",
        },
        RefusalCase {
            name: "own_non_string_trace_id",
            mutate: |items| {
                find_own_mut(items).insert("traceId".to_owned(), json!(true));
            },
            expected_substring: "archived own `traceId`",
        },
        RefusalCase {
            name: "own_missing_speaker",
            mutate: |items| {
                find_own_mut(items).remove("speaker");
            },
            expected_substring: "archived own has no `speaker`",
        },
        RefusalCase {
            name: "own_missing_trace_id",
            mutate: |items| {
                find_own_mut(items).remove("traceId");
            },
            expected_substring: "archived own has no `traceId`",
        },
        RefusalCase {
            name: "own_unknown_member",
            mutate: |items| {
                find_own_mut(items).insert("extra".to_owned(), json!(true));
            },
            expected_substring: "archived own has unknown member `extra`",
        },
        RefusalCase {
            name: "own_bad_at",
            mutate: |items| {
                find_own_mut(items).insert("at".to_owned(), json!("yesterday"));
            },
            expected_substring: "archived own `at` is not an RFC 3339 timestamp",
        },
    ];

    // Reuse one empty PostgreSQL schema across refusal cases (every refused import rolls back
    // completely); provision a fresh schema only if a case unexpectedly writes anything.
    let mut refusal_pg_ctx = pg.provision_space_as("main", "st-ref-shared", cache.path());
    for (idx, case) in refusal_cases.iter().enumerate() {
        let mut items = base.clone();
        (case.mutate)(&mut items);

        let (e_res, _, e_written) =
            run_on_embedded(&targets.path().join(format!("ref-e-{idx}")), items.clone());
        let (p_res, _, p_written) = run_on_postgres_ctx(refusal_pg_ctx.clone(), items);
        if p_written || p_res.is_ok() {
            refusal_pg_ctx = pg.provision_space_as("main", &format!("st-ref-{idx}"), cache.path());
        }

        if e_written || p_written {
            failures.push(format!(
                "refusal `{}`: wrote rows despite refusal (embedded={e_written}, postgres={p_written})",
                case.name
            ));
        }
        match (e_res, p_res) {
            (Err(e_err), Err(p_err)) => {
                if !matches!(e_err, StoreError::Invalid(_))
                    || !matches!(p_err, StoreError::Invalid(_))
                {
                    failures.push(format!(
                        "refusal `{}`: non-Invalid error: embedded={e_err:?}, postgres={p_err:?}",
                        case.name
                    ));
                } else if e_err.to_string() != p_err.to_string() {
                    failures.push(format!(
                        "refusal `{}`: error messages diverged:\n  embedded: {e_err}\n  postgres: {p_err}",
                        case.name
                    ));
                } else if !e_err.to_string().contains(case.expected_substring) {
                    failures.push(format!(
                        "refusal `{}`: expected {:?} in {:?}",
                        case.name,
                        case.expected_substring,
                        e_err.to_string()
                    ));
                }
            }
            (e_res, p_res) => {
                failures.push(format!(
                    "refusal `{}`: expected both Err, got embedded={e_res:?}, postgres={p_res:?}",
                    case.name
                ));
            }
        }
    }

    assert!(
        failures.is_empty(),
        "{} parity failure(s):\n{}",
        failures.len(),
        failures.join("\n")
    );
}
