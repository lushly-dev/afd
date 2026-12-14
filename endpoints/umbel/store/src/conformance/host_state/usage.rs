//! Group `state_usage` (phase 6 sections 3.1 and 5.3): records are appended with the drop count
//! in one unit and listed newest first, page by page; a caller reads only its own principals'
//! records; a task's creation is found by its principal and actor only; retention purges.

use serde_json::{Value, json};

use super::{StateCtx, StateEnv};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{Readable, UsageQuery};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("records_list_newest_first_page_by_page", pages),
    ("a_caller_reads_only_its_own_records", own_only),
    ("a_creation_is_found_by_its_principal_and_actor", creation),
    ("retention_purges_records_and_drops", retention),
    (
        "a_usage_record_whose_id_is_stored_is_skipped",
        duplicate_skipped,
    ),
];

const T0: i64 = 1_795_946_400_000;

fn record(n: u64, principal: &str, at_ms: i64) -> Value {
    json!({
        "id": format!("u-{n}"),
        "at": crate::memory::format_instant(at_ms),
        "principal": principal,
        "actor": principal,
        "method": "tools/call",
        "task": format!("task-{n}"),
        "command": "sources-sync",
        "space": "main",
    })
}

fn query(readable: Readable) -> UsageQuery {
    UsageQuery {
        readable,
        principal: None,
        since_ms: None,
        until_ms: None,
        before: None,
        limit: 3,
        keep_from_ms: 0,
    }
}

fn ids(rows: &[(i64, Value)]) -> Vec<String> {
    rows.iter()
        .map(|(_, v)| v["id"].as_str().unwrap_or_default().to_owned())
        .collect()
}

fn pages(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let u = &*s.usage;
    ensure(
        u.list(&query(Readable::All)).sctx("list")?.rows.is_empty(),
        "empty before a write",
    )?;
    for n in 0..7 {
        u.append(
            &[record(n, "human:ada", T0 + n as i64)],
            0,
            T0 + n as i64,
            0,
        )
        .sctx("append")?;
    }
    let other = env.open(dir.path())?;
    let mut q = query(Readable::All);
    let mut all = Vec::new();
    loop {
        let page = other.usage.list(&q).sctx("list")?;
        ensure(page.rows.len() <= 3, "a page within its limit")?;
        all.extend(ids(&page.rows));
        match (page.more, page.rows.last()) {
            (true, Some((position, _))) => q.before = Some(*position),
            _ => break,
        }
    }
    ensure_eq(
        all,
        (0..7).rev().map(|n| format!("u-{n}")).collect::<Vec<_>>(),
        "every record, newest first, on another handle",
    )?;
    pass()
}

fn own_only(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let u = &*s.usage;
    u.append(
        &[
            record(1, "human:ada", T0),
            record(2, "human:bo", T0 + 1),
            record(3, "human:legacy-ada", T0 + 2),
        ],
        0,
        T0 + 2,
        0,
    )
    .sctx("append")?;
    let mut q = query(Readable::Own(vec![
        "human:ada".to_owned(),
        "human:legacy-ada".to_owned(),
    ]));
    q.limit = 10;
    ensure_eq(
        ids(&u.list(&q).sctx("list")?.rows),
        vec!["u-3".to_owned(), "u-1".to_owned()],
        "ada's own",
    )?;
    q.principal = Some("human:bo".to_owned());
    ensure(
        u.list(&q).sctx("list")?.rows.is_empty(),
        "naming another principal reads nothing",
    )?;
    let mut all = query(Readable::All);
    all.limit = 10;
    all.principal = Some("human:bo".to_owned());
    ensure_eq(
        ids(&u.list(&all).sctx("list")?.rows),
        vec!["u-2".to_owned()],
        "an operator's filter",
    )?;
    all.principal = None;
    all.since_ms = Some(T0 + 1);
    all.until_ms = Some(T0 + 2);
    ensure_eq(
        ids(&u.list(&all).sctx("list")?.rows),
        vec!["u-2".to_owned()],
        "a time range",
    )?;
    pass()
}

fn creation(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let u = &*s.usage;
    u.append(&[record(1, "human:ada", T0)], 0, T0, 0)
        .sctx("append")?;
    ensure_eq(
        u.creation("task-1", "human:ada", "human:ada")
            .sctx("creation")?,
        Some((Some("sources-sync".to_owned()), Some("main".to_owned()))),
        "its command and space",
    )?;
    ensure_eq(
        u.creation("task-1", "human:bo", "human:bo")
            .sctx("creation")?,
        None,
        "another principal's",
    )?;
    ensure_eq(
        u.creation("task-9", "human:ada", "human:ada")
            .sctx("creation")?,
        None,
        "an unknown task",
    )?;
    pass()
}

fn retention(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let u = &*s.usage;
    u.append(&[record(1, "human:ada", T0)], 2, T0, 0)
        .sctx("append")?;
    u.append(&[record(2, "human:ada", T0 + 120_000)], 3, T0 + 120_000, 0)
        .sctx("append")?;
    ensure_eq(
        u.dropped(0).sctx("dropped")?,
        5,
        "drops counted with their appends",
    )?;
    ensure_eq(
        u.dropped(T0 + 60_000).sctx("dropped")?,
        3,
        "drops since a time",
    )?;
    let mut q = query(Readable::All);
    q.keep_from_ms = T0 + 60_000;
    ensure_eq(
        ids(&u.list(&q).sctx("list")?.rows),
        vec!["u-2".to_owned()],
        "nothing older is listed",
    )?;
    let purged = u.purge(T0 + 60_000).sctx("purge")?;
    ensure(purged >= 1, "a purge removes the older record")?;
    ensure_eq(
        ids(&u.list(&query(Readable::All)).sctx("list")?.rows),
        vec!["u-2".to_owned()],
        "purged",
    )?;
    pass()
}

/// Review section 4 row 10 (#4539): a usage record whose id is already stored is skipped, and the
/// rest of its batch is appended with its drop count.
fn duplicate_skipped(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let u = &*s.usage;
    let t0 = super::wall_ms();
    let rec = |id: &str, at: i64| {
        json!({
            "id": id,
            "at": crate::memory::format_instant(at),
            "principal": "human:ada",
            "actor": "human:ada",
            "method": "tools/call",
            "task": "task-1",
            "command": "sources-sync",
            "space": "main",
        })
    };
    u.append(&[rec("u-1", t0)], 0, t0, 0).sctx("append u-1")?;
    u.append(
        &[rec("u-1", t0 + 1), rec("u-2", t0 + 1), rec("u-2", t0 + 2)],
        3,
        t0 + 1,
        0,
    )
    .sctx("append u-1 again, and u-2 twice, with 3 dropped")?;
    ensure_eq(
        u.dropped(0).sctx("dropped")?,
        3,
        "the batch's drop count is kept",
    )?;
    let page = u
        .list(&UsageQuery {
            readable: Readable::All,
            principal: None,
            since_ms: None,
            until_ms: None,
            before: None,
            limit: 10,
            keep_from_ms: 0,
        })
        .sctx("list")?;
    let listed: Vec<(String, String)> = page
        .rows
        .iter()
        .map(|(_, v)| {
            (
                v["id"].as_str().unwrap_or_default().to_owned(),
                v["at"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    ensure_eq(
        listed,
        vec![
            ("u-2".to_owned(), crate::memory::format_instant(t0 + 1)),
            ("u-1".to_owned(), crate::memory::format_instant(t0)),
        ],
        "each id once, the first u-1 and the first u-2 kept, beside the skipped records",
    )?;
    pass()
}
