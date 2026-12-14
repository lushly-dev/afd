//! Group `admin` (phase 6 section 3.3): `check` finds each seeded fault and passes a clean store;
//! `digest` is stable across reopen and differs after any write; `freeze` refuses every write,
//! a forget and an erase included, with `Frozen` and keeps reads; `retire` leaves nothing
//! readable; a second process holding an open handle answers `Retired` to its next read and its
//! next write; and a retire stopped after its mark is finished by the next open.

use std::sync::Arc;

use super::super::memory::{ADA, P_ADA};
use super::super::{
    CaseResult, Ctx, Env, Fresh, SPACE, Stores, ensure, ensure_eq, everyone, expect_err, frozen,
    pass, retired, samples, skip,
};
use super::corpus::{self, Reads};
use super::{
    CRASH_RETIRE_MARK, ENV_CRASH_AT, KIND_HOLD, KIND_RETIRE, OPEN_LINE, Running, SeededFault,
    outcome, say,
};
use crate::admin::{CheckSeverity, FreezeMark, RetiredMark, StoreAdmin};
use crate::memory::{Erase, Forget, ForgetSelector, erase_plan};
use crate::{DocGraph, Expect, GraphBatch, Node, StoreError};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    ("check_passes_a_clean_store", clean_check),
    ("check_finds_each_seeded_fault", seeded_faults),
    ("digest_is_stable_and_moves_with_every_write", digests),
    ("freeze_refuses_every_write_and_keeps_reads", freeze),
    ("retire_leaves_nothing_readable", retire),
    (
        "a_second_process_holding_a_handle_answers_retired",
        held_handle,
    ),
    (
        "a_retire_stopped_after_its_mark_is_finished_on_open",
        retire_rolls_forward,
    ),
    (
        "a_mark_time_that_is_not_an_instant_is_refused",
        mark_time_refused,
    ),
    (
        "memory_change_traces_pages_and_handles_lifecycle",
        memory_change_traces,
    ),
];

/// A move's marks.
pub(super) fn freeze_mark() -> FreezeMark {
    FreezeMark {
        move_id: "mv-suite".to_owned(),
        target_backend: "suite-target".to_owned(),
        frozen_at: "2026-11-29T12:00:00.000Z".to_owned(),
    }
}

pub(super) fn retired_mark() -> RetiredMark {
    RetiredMark {
        move_id: "mv-suite".to_owned(),
        target_backend: "suite-target".to_owned(),
        retired_at: "2026-11-29T13:00:00.000Z".to_owned(),
        completed: false,
    }
}

/// The stores' admin, or a skip.
pub(super) fn admin_of(stores: &Stores) -> Option<Arc<dyn StoreAdmin>> {
    stores.admin.clone()
}

/// A fresh store holding the corpus, with an admin; `None` when the backend has no admin.
/// A store and its admin.
type WithAdmin = (Fresh, Arc<dyn StoreAdmin>);

fn corpus_store(env: &Env<'_>) -> Result<Option<WithAdmin>, String> {
    let f = env.fresh()?;
    let Some(admin) = admin_of(&f.stores) else {
        return Ok(None);
    };
    corpus::write(&f.stores)?;
    Ok(Some((f, admin)))
}

fn failing(report: &crate::admin::CheckReport) -> Vec<String> {
    report
        .findings
        .iter()
        .filter(|f| f.severity == CheckSeverity::Fail)
        .map(|f| format!("{}: {}", f.id, f.message))
        .collect()
}

fn clean_check(env: &Env<'_>) -> CaseResult {
    // An empty store, then one holding the corpus, then after an overwrite and a delete.
    let f = env.fresh()?;
    let Some(admin) = admin_of(&f.stores) else {
        return skip("the backend's stores carry no admin");
    };
    let report = admin.check().ctx("check of an empty store")?;
    ensure_eq(failing(&report), Vec::new(), "an empty store's failures")?;
    corpus::write(&f.stores)?;
    let d = &*f.stores.documents;
    let id = corpus::DOCUMENTS[0].0;
    d.put_document(
        samples::document(id, &["space"], "rewritten", "t"),
        Expect::Any,
    )
    .ctx("overwrite")?;
    d.delete_document(
        corpus::DOCUMENTS[1].0,
        Expect::Any,
        samples::envelope(&["group:eng"], "t", "2026-11-02T10:00:00.000Z"),
    )
    .ctx("delete")?;
    let report = admin.check().ctx("check")?;
    ensure_eq(failing(&report), Vec::new(), "a clean store's failures")?;
    ensure(report.healthy(), "a clean store is healthy")?;
    pass()
}

fn seeded_faults(env: &Env<'_>) -> CaseResult {
    let probe = env.fresh()?;
    if probe.stores.admin.is_none() {
        return skip("the backend's stores carry no admin");
    }
    let Some(damage) = probe.stores.hooks.damage else {
        return skip("the backend supplied no damage hook");
    };
    drop(probe);
    for fault in SeededFault::ALL {
        let f = env.fresh()?;
        corpus::write(&f.stores)?;
        let dir = f.dir.path().to_owned();
        let Fresh { dir: guard, stores } = f;
        drop(stores);
        damage(&dir, SPACE, fault).map_err(|e| format!("seeding {fault:?}: {e}"))?;
        let stores = env.reopen(&dir)?;
        let admin = stores
            .admin
            .clone()
            .ok_or("the reopened stores carry no admin")?;
        let report = admin.check().ctx("check")?;
        ensure(
            !report.healthy(),
            &format!("check passed a store with {fault:?}: {:?}", report.findings),
        )?;
        drop(guard);
    }
    pass()
}

fn digests(env: &Env<'_>) -> CaseResult {
    let Some((f, admin)) = corpus_store(env)? else {
        return skip("the backend's stores carry no admin");
    };
    let first = admin.digest().ctx("digest")?;
    ensure_eq(admin.digest().ctx("digest again")?, first.clone(), "twice")?;
    let dir = f.dir.path().to_owned();
    let Fresh { dir: guard, stores } = f;
    drop((stores, admin));
    let stores = env.reopen(&dir)?;
    let admin = stores
        .admin
        .clone()
        .ok_or("the reopened stores carry no admin")?;
    ensure_eq(
        admin.digest().ctx("digest")?,
        first.clone(),
        "across reopen",
    )?;
    let mut last = first;
    let mut moved = |what: &str| -> Result<(), String> {
        let now = admin.digest().ctx("digest")?;
        ensure(
            now.archive != last.archive,
            &format!("{what}: the archive digest"),
        )?;
        ensure(
            now.content != last.content,
            &format!("{what}: the content digest"),
        )?;
        last = now;
        Ok(())
    };
    let d = &*stores.documents;
    d.put_document(
        samples::document("corpus/new", &["space"], "a new document", "t"),
        Expect::Absent,
    )
    .ctx("put_document")?;
    moved("a document written")?;
    d.put_record(
        corpus::RECORD_NS,
        corpus::RECORD_KIND,
        "corpus/new",
        serde_json::json!({ "about": "new" }),
        samples::envelope(&["space"], "t", "2026-11-02T10:00:00.000Z"),
        Expect::Absent,
    )
    .ctx("put_record")?;
    moved("a record written")?;
    let head = d.head().ctx("head")?;
    stores
        .graph
        .apply(
            GraphBatch {
                entries: vec![(
                    "corpus/new".to_owned(),
                    Some(corpus::graph_of("corpus/new")),
                )],
            },
            head,
        )
        .ctx("graph apply")?;
    moved("the graph applied")?;
    if let Some(memory) = &stores.memory {
        memory
            .write(samples::memory_batch(
                samples::MEMORY_AT,
                vec![samples::memory_entry(
                    9,
                    ADA,
                    &[P_ADA],
                    "New",
                    "a new memory",
                )],
            ))
            .ctx("memory write")?;
        moved("a memory written")?;
        forget(&**memory, 9)?;
        moved("a memory forgotten")?;
    }
    d.delete_document(
        "corpus/new",
        Expect::Any,
        samples::envelope(&["space"], "t", "2026-11-02T10:00:00.000Z"),
    )
    .ctx("delete")?;
    moved("a document deleted")?;
    drop(guard);
    pass()
}

fn forget(memory: &dyn crate::MemoryStore, n: u64) -> Result<(), String> {
    memory
        .forget(Forget {
            owner: ADA.to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(n)]),
            at: samples::MEMORY_AT + 5,
            trace_id: Some("t-forget".to_owned()),
        })
        .ctx("forget")
        .map(drop)
}

fn freeze(env: &Env<'_>) -> CaseResult {
    let Some((f, admin)) = corpus_store(env)? else {
        return skip("the backend's stores carry no admin");
    };
    let reads = Reads {
        index: true,
        memory: true,
    };
    let before = corpus::views(&f.stores, reads)?;
    admin.freeze(freeze_mark()).ctx("freeze")?;
    expect_err(admin.freeze(freeze_mark()), "a second freeze", frozen)?;
    let d = &*f.stores.documents;
    let refused = |result: Result<(), StoreError>, what: &str| expect_err(result, what, frozen);
    refused(
        d.put_document(
            samples::document("corpus/late", &["space"], "late", "t"),
            Expect::Absent,
        )
        .map(drop),
        "a document write",
    )?;
    refused(
        d.delete_document(
            corpus::DOCUMENTS[0].0,
            Expect::Any,
            samples::envelope(&["space"], "t", "2026-11-02T10:00:00.000Z"),
        )
        .map(drop),
        "a delete",
    )?;
    refused(
        d.put_record(
            corpus::RECORD_NS,
            corpus::RECORD_KIND,
            "corpus/late",
            serde_json::json!({}),
            samples::envelope(&["space"], "t", "2026-11-02T10:00:00.000Z"),
            Expect::Absent,
        )
        .map(drop),
        "a record write",
    )?;
    let head = d.head().ctx("head")?;
    refused(
        f.stores.graph.apply(
            GraphBatch {
                entries: vec![(
                    "corpus/late".to_owned(),
                    Some(DocGraph {
                        nodes: vec![Node {
                            id: "doc:late".to_owned(),
                            kind: "document".to_owned(),
                            label: "late".to_owned(),
                        }],
                        edges: vec![],
                    }),
                )],
            },
            head,
        ),
        "a graph apply",
    )?;
    if let Some(index) = &f.stores.index {
        // Taking the writer or committing with it: either refuses.
        let commit = index.writer().and_then(|mut writer| {
            writer.replace(
                &"corpus/late".to_owned(),
                vec![samples::chunk("corpus/late", 0, "Late", "late", &["space"])],
            )?;
            writer.commit(head)
        });
        refused(commit, "an index commit")?;
    }
    if let Some(memory) = &f.stores.memory {
        refused(
            memory
                .write(samples::memory_batch(
                    samples::MEMORY_AT,
                    vec![samples::memory_entry(
                        9,
                        ADA,
                        &[P_ADA],
                        "Late",
                        "a late memory",
                    )],
                ))
                .map(drop),
            "a memory write",
        )?;
        refused(
            memory
                .forget(Forget {
                    owner: ADA.to_owned(),
                    equivalents: Vec::new(),
                    selector: ForgetSelector::Ids(vec![samples::memory_id(1)]),
                    at: samples::MEMORY_AT + 5,
                    trace_id: None,
                })
                .map(drop),
            "a forget",
        )?;
        let owners = vec![ADA.to_owned()];
        let targets = memory.erase_targets(&owners, None).ctx("erase_targets")?;
        refused(
            memory
                .erase(Erase {
                    owners,
                    ids: None,
                    plan: erase_plan(&targets),
                    request: None,
                    at: samples::MEMORY_AT + 6,
                    trace_id: None,
                })
                .map(drop),
            "an erase",
        )?;
    }
    ensure_eq(
        corpus::views(&f.stores, reads)?,
        before.clone(),
        "reads while frozen",
    )?;
    ensure(
        admin.show(&everyone(), false).ctx("show")?.frozen.is_some(),
        "show names the freeze",
    )?;
    // The freeze is durable: another handle is frozen too.
    let other = env.reopen(f.dir.path())?;
    expect_err(
        other
            .documents
            .put_document(
                samples::document("corpus/late", &["space"], "late", "t"),
                Expect::Absent,
            )
            .map(drop),
        "a write on another handle",
        frozen,
    )?;
    admin.thaw().ctx("thaw")?;
    admin.thaw().ctx("a second thaw")?;
    d.put_document(
        samples::document("corpus/late", &["space"], "late", "t"),
        Expect::Absent,
    )
    .ctx("a write after the thaw")?;
    pass()
}

fn retire(env: &Env<'_>) -> CaseResult {
    let Some((f, admin)) = corpus_store(env)? else {
        return skip("the backend's stores carry no admin");
    };
    admin.retire(retired_mark()).ctx("retire")?;
    let d = &*f.stores.documents;
    let id = corpus::DOCUMENTS[0].0;
    expect_err(
        d.get_document(id, &everyone()),
        "a read on the open handle",
        retired,
    )?;
    expect_err(
        d.put_document(
            samples::document("corpus/late", &["space"], "x", "t"),
            Expect::Any,
        ),
        "a write on the open handle",
        retired,
    )?;
    expect_err(
        f.stores.graph.subgraph(&everyone()),
        "a graph read",
        retired,
    )?;
    if let Some(memory) = &f.stores.memory {
        expect_err(
            memory.get(
                &samples::memory_id(3),
                crate::memory::AsOf::at(samples::MEMORY_AT + 1),
                crate::memory::ReadFlags::at(samples::MEMORY_AT + 1),
                &everyone(),
            ),
            "a memory read",
            retired,
        )?;
    }
    if let Some(index) = &f.stores.index {
        expect_err(index.applied(), "an index read", retired)?;
    }
    expect_err(admin.digest(), "a digest", retired)?;
    match env.open(f.dir.path()) {
        Err(StoreError::Retired { .. }) => pass(),
        Err(other) => Err(format!("reopening a retired space failed oddly: {other}")),
        Ok(stores) => {
            expect_err(
                stores.documents.get_document(id, &everyone()),
                "a read on a new handle",
                retired,
            )?;
            pass()
        }
    }
}

/// The `hold` child: open the stores, read once, say so; after the start line, read and write
/// once each and say how each went.
pub(crate) fn hold_child(stores: &Stores) -> Result<(), String> {
    let id = corpus::DOCUMENTS[0].0;
    stores
        .documents
        .get_document(id, &everyone())
        .ctx("the first read")?;
    say(OPEN_LINE)?;
    super::super::wait_for_start()?;
    let read = stores.documents.get_document(id, &everyone());
    say(&format!("UMBEL-READ {}", outcome(&read)))?;
    let write = stores.documents.put_document(
        samples::document("corpus/held", &["space"], "x", "t"),
        Expect::Any,
    );
    say(&format!("UMBEL-WRITE {}", outcome(&write)))
}

/// The `retire` child: retire the space (its backend stops at [`ENV_CRASH_AT`] when set).
pub(crate) fn retire_child(stores: &Stores) -> Result<(), String> {
    let admin = stores.admin.clone().ok_or("the stores carry no admin")?;
    say(super::STARTED_LINE)?;
    let result = admin.retire(retired_mark());
    say(&format!("UMBEL-RETIRED {}", outcome(&result)))
}

fn held_handle(env: &Env<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    let Some((f, admin)) = corpus_store(env)? else {
        return skip("the backend's stores carry no admin");
    };
    let mut child = Running::spawn(spawn, f.dir.path(), KIND_HOLD, &[])?;
    child.expect(OPEN_LINE)?;
    admin.retire(retired_mark()).ctx("retire")?;
    child.send("go")?;
    let read = child.expect("UMBEL-READ")?;
    let write = child.expect("UMBEL-WRITE")?;
    let (ok, _, stderr) = child.finish()?;
    ensure(ok, &format!("the holding child failed: {stderr}"))?;
    ensure_eq(read.as_str(), "UMBEL-READ retired", "its next read")?;
    ensure_eq(write.as_str(), "UMBEL-WRITE retired", "its next write")?;
    pass()
}

fn retire_rolls_forward(env: &Env<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    let Some((f, admin)) = corpus_store(env)? else {
        return skip("the backend's stores carry no admin");
    };
    let dir = f.dir.path().to_owned();
    // `admin` stays open: a handle from before the retire, to ask after the next open whether
    // anything was left to finish.
    let mut child = Running::spawn(
        spawn,
        &dir,
        KIND_RETIRE,
        &[(ENV_CRASH_AT, CRASH_RETIRE_MARK)],
    )?;
    child.send("go")?;
    let (stopped, how) = child.stopped(CRASH_RETIRE_MARK)?;
    ensure(
        stopped,
        &format!("the retire did not stop at `{CRASH_RETIRE_MARK}`: {how}"),
    )?;
    // The next open finishes it: retired, nothing readable, and nothing left for a handle from
    // before the retire to roll forward, already after that first open.
    for attempt in ["the first open", "the second open"] {
        match env.open(&dir) {
            Err(StoreError::Retired { .. }) => {}
            Err(other) => return Err(format!("{attempt} failed oddly: {other}")),
            Ok(stores) => {
                expect_err(
                    stores
                        .documents
                        .get_document(corpus::DOCUMENTS[0].0, &everyone()),
                    attempt,
                    retired,
                )?;
                ensure(
                    !matches!(corpus::anything_readable(&stores), Ok(true)),
                    &format!("{attempt}: something is still readable"),
                )?;
            }
        }
        ensure_eq(
            admin
                .retire_resume()
                .ctx("retire_resume on a handle from before")?,
            false,
            &format!("{attempt}: the next open finished the retire"),
        )?;
    }
    drop(f);
    pass()
}

/// Review section 4 row 23 (#4539, D245): a freeze or retired mark with a non-instant time (an
/// invalid date, a numeric offset instead of `Z`, or an empty field) is refused on every backend
/// with the exact error from `FreezeMark::check` / `RetiredMark::check`, leaving the space
/// unchanged.
fn mark_time_refused(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(admin) = admin_of(&f.stores) else {
        return skip("the backend's stores carry no admin");
    };
    for mark in [
        FreezeMark {
            move_id: "mv-settled".to_owned(),
            target_backend: "pg1".to_owned(),
            frozen_at: "2026-13-45T10:00:00.000Z".to_owned(),
        },
        FreezeMark {
            move_id: "mv-settled".to_owned(),
            target_backend: "pg1".to_owned(),
            frozen_at: "2026-12-08T10:00:00.000+00:00".to_owned(),
        },
        FreezeMark {
            move_id: String::new(),
            target_backend: "pg1".to_owned(),
            frozen_at: "2026-12-08T10:00:00.000Z".to_owned(),
        },
    ] {
        let want = mark
            .check()
            .err()
            .ok_or("the freeze mark must fail check")?
            .to_string();
        ensure_eq(
            admin.freeze(mark.clone()).map_err(|e| e.to_string()),
            Err(want),
            &format!("freeze refusal for {:?}", mark.frozen_at),
        )?;
    }
    ensure(
        admin.show(&everyone(), false).ctx("show")?.frozen.is_none(),
        "refused freezes leave the space unfrozen",
    )?;
    for mark in [
        RetiredMark {
            move_id: "mv-settled".to_owned(),
            target_backend: "pg1".to_owned(),
            retired_at: "2026-12-08T10:00:00.000+00:00".to_owned(),
            completed: false,
        },
        RetiredMark {
            move_id: "mv-settled".to_owned(),
            target_backend: String::new(),
            retired_at: "2026-12-08T10:00:00.000Z".to_owned(),
            completed: false,
        },
    ] {
        let want = mark
            .check()
            .err()
            .ok_or("the retired mark must fail check")?
            .to_string();
        ensure_eq(
            admin.retire(mark.clone()).map_err(|e| e.to_string()),
            Err(want),
            &format!("retire refusal for {:?}", mark.retired_at),
        )?;
    }
    ensure(
        admin
            .show(&everyone(), false)
            .ctx("show")?
            .retired
            .is_none(),
        "refused retires leave the space unretired",
    )?;
    pass()
}

/// Suite v5 (#4543, #4548 review): contract of the optional `StoreAdmin::memory_change_traces`
/// capability. A backend that answers `Unsupported` must keep answering `Unsupported` after
/// memory writes (claiming nothing it lacks); a backend that supports it must return
/// `NotProvisioned` before the first memory write, page strictly after `after` in ascending `rev`
/// order bounded by `limit`, return an empty page past the last revision (including cursors above
/// `i64::MAX`), and return `Retired` after retirement.
fn memory_change_traces(env: &Env<'_>) -> CaseResult {
    let f = env.fresh()?;
    let Some(admin) = admin_of(&f.stores) else {
        return skip("the backend's stores carry no admin");
    };
    let Some(memory) = f.stores.memory.clone() else {
        return skip("the backend's stores carry no memory store");
    };
    match admin.memory_change_traces(0, 10) {
        Err(StoreError::Unsupported(_)) => {
            // A backend that says no must still say Unsupported once memory is provisioned.
            memory
                .write(samples::memory_batch(
                    samples::MEMORY_AT,
                    vec![samples::memory_entry(1, ADA, &[P_ADA], "One", "one")],
                ))
                .ctx("memory write")?;
            expect_err(
                admin.memory_change_traces(0, 10),
                "memory_change_traces after memory write on unsupported backend",
                |e| matches!(e, StoreError::Unsupported(_)),
            )?;
            return pass();
        }
        Err(StoreError::NotProvisioned) => {}
        other => {
            return Err(format!(
                "memory_change_traces before first memory write answered {other:?}, not NotProvisioned or Unsupported"
            ));
        }
    }

    // Write 5 distinct changes: 4 writes (with mixed Some/None trace ids) and 1 forget.
    let mut expected_traces: Vec<(Option<String>, i64)> = Vec::new();
    for (n, trace, offset) in [
        (1u64, Some("tr-mem-1"), 0i64),
        (2, None, 10),
        (3, Some("tr-mem-3"), 20),
        (4, Some("tr-mem-4"), 30),
    ] {
        let mut entry =
            samples::memory_entry(n, ADA, &[P_ADA], &format!("Note {n}"), &format!("body {n}"));
        entry.envelope.trace_id = trace.map(str::to_owned);
        let batch = samples::memory_batch(samples::MEMORY_AT + offset, vec![entry]);
        memory.write(batch).ctx("memory write")?;
        expected_traces.push((trace.map(str::to_owned), samples::MEMORY_AT + offset));
    }
    forget(&*memory, 4)?;
    expected_traces.push((Some("t-forget".to_owned()), samples::MEMORY_AT + 5));

    let all = admin
        .memory_change_traces(0, 100)
        .ctx("memory_change_traces all")?;
    ensure_eq(
        all.len(),
        expected_traces.len(),
        "all 5 memory changes are returned",
    )?;
    ensure(
        all.windows(2).all(|w| w[0].rev < w[1].rev),
        "revisions are strictly ascending",
    )?;
    for (got, (want_trace, want_at)) in all.iter().zip(&expected_traces) {
        ensure_eq(
            &got.trace_id,
            want_trace,
            &format!("trace_id at rev {}", got.rev),
        )?;
        ensure_eq(
            got.at,
            *want_at,
            &format!("at timestamp at rev {}", got.rev),
        )?;
    }

    // `after` is strictly exclusive (`>`), so passing `all[0].rev` starts at `all[1].rev`.
    let after_first = admin
        .memory_change_traces(all[0].rev, 100)
        .ctx("after first rev")?;
    ensure_eq(
        after_first,
        all[1..].to_vec(),
        "after is strictly exclusive (not >=)",
    )?;

    // Paging with `limit = 2` reaches every change exactly once.
    let mut paged = Vec::new();
    let mut cursor = 0u64;
    for _ in 0..10 {
        let page = admin
            .memory_change_traces(cursor, 2)
            .ctx("paged memory_change_traces")?;
        ensure(page.len() <= 2, "limit bounds each page")?;
        if page.is_empty() {
            break;
        }
        ensure(
            page.windows(2).all(|w| w[0].rev < w[1].rev),
            "each page is strictly ascending",
        )?;
        ensure(
            page[0].rev > cursor,
            "each page starts strictly after cursor",
        )?;
        cursor = page.last().map_or(cursor, |t| t.rev);
        paged.extend(page);
    }
    ensure_eq(
        paged,
        all.clone(),
        "paging by last rev visits every change exactly once",
    )?;

    // Cursors past the last revision, including above `i64::MAX`, return an empty page.
    let last_rev = all.last().ok_or("non-empty traces")?.rev;
    let i64_max_u64 = i64::MAX.cast_unsigned();
    for past in [
        last_rev,
        last_rev + 100,
        i64_max_u64,
        i64_max_u64 + 1,
        u64::MAX,
    ] {
        ensure_eq(
            admin
                .memory_change_traces(past, 10)
                .ctx("cursor past last rev")?,
            Vec::new(),
            &format!("cursor {past} returns an empty page"),
        )?;
    }

    // A retired space returns `Retired`.
    admin.retire(retired_mark()).ctx("retire")?;
    expect_err(
        admin.memory_change_traces(0, 10),
        "memory_change_traces on a retired space",
        retired,
    )?;
    pass()
}
