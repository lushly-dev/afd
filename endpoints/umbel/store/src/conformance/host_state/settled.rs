//! Host-state rows of the store backends review's section 4
//! (`docs/review-store-backends-2026-12-06.md`) where the backends answered differently, each
//! settled on one answer (#4539) and pinned here on both. These are not one of [`super::GROUPS`]
//! and not in [`crate::conformance::GROUP_NAMES`], so no certification report goes stale: each
//! backend runs them as an ordinary test through [`super::run_settled`] until suite version 5
//! (#4543) decides where they belong.

use serde_json::json;

use super::{StateCtx, StateEnv, wall_ms};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{
    TaskCreateOutcome, TaskLease, TaskLimits, TaskRecord, TaskStatus, TaskStore, TaskUpdate,
};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    (
        "row_6_a_refused_task_create_commits_nothing",
        refused_create,
    ),
    (
        "row_6_a_refused_task_create_settles_no_lease",
        refused_create_settles,
    ),
    (
        "row_8_an_update_to_a_finished_task_still_purges",
        finished_update_purges,
    ),
];

const ROOM: TaskLimits = TaskLimits {
    max_per_owner: 100,
    max_total: 1000,
};

fn task(n: u8, owner: &str, created_ms: i64, ttl_ms: u64) -> TaskRecord {
    TaskRecord {
        id: format!("{:s<26}", format!("t{n}")),
        owner_digest: owner.to_owned(),
        owner: json!({ "effectivePrincipal": owner }),
        command: "sources-sync".to_owned(),
        space: "main".to_owned(),
        readers: vec!["reader:space".to_owned()],
        mutation: false,
        status: TaskStatus::Working,
        status_message: None,
        created_ms,
        updated_ms: created_ms,
        ttl_ms,
        expires_ms: created_ms + i64::try_from(ttl_ms).unwrap_or(i64::MAX),
        poll_interval_ms: 1_000,
        cancel_requested: false,
        lease: Some(TaskLease {
            process: "runner-1".to_owned(),
            until_ms: created_ms + 600_000,
        }),
        result: None,
        error: None,
        input: crate::state::TaskInput::default(),
    }
}

/// Create `record` at its own `created_ms` with room to spare, and fail unless it was created.
fn made(t: &dyn TaskStore, record: &TaskRecord, what: &str) -> CaseResult {
    let at = record.created_ms;
    ensure_eq(
        t.create(record, ROOM, &|| at).sctx(what)?,
        TaskCreateOutcome::Created,
        what,
    )?;
    pass()
}

fn completed(at: i64) -> TaskUpdate {
    TaskUpdate::Completed {
        result: json!({ "content": [], "isError": false }),
        mutation_result: json!({ "content": [], "isError": false }),
        unstarted_result: json!({ "content": [], "isError": false }),
        approval_refusal: false,
        updated_ms: at,
        ttl_ms: None,
    }
}

/// Row 6. A create refused at a limit commits nothing: not its purge, and not the finished task
/// it evicted for the owner's limit before the total limit refused it. Embedded's answer; the
/// trait's `create` says what a create does to make room, and a refusal makes none.
fn refused_create(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    let finished = task(1, "owner-a", t0, 3_600_000);
    made(t, &finished, "create the finished task")?;
    ensure(
        t.update(&finished.id, "owner-a", &completed(t0), &setup)
            .sctx("finish it")?,
        "the task finished",
    )?;
    for n in [2, 3] {
        made(
            t,
            &task(n, "owner-b", t0, 3_600_000),
            "create a working task",
        )?;
    }
    // Its retention ends before the refused create's `created_ms`, so that create purges it first.
    let ending = task(4, "owner-c", t0, 1);
    made(t, &ending, "create the ending task")?;

    // The owner's limit evicts owner-a's finished task; the total is then still at its limit,
    // with no finished task left to evict, so the create is refused.
    let tight = TaskLimits {
        max_per_owner: 1,
        max_total: 2,
    };
    let refused = task(5, "owner-a", t0 + 2, 3_600_000);
    ensure_eq(
        t.create(&refused, tight, &|| t0 + 2)
            .sctx("the refused create")?,
        TaskCreateOutcome::TotalLimitReached,
        "the total limit refuses it",
    )?;
    // `space_of` neither purges nor settles, so it shows what the refusal left.
    ensure_eq(
        t.space_of(&ending.id, "owner-c").sctx("space_of")?,
        Some("main".to_owned()),
        "the refused create's purge is not committed",
    )?;
    ensure_eq(
        t.space_of(&refused.id, "owner-a").sctx("space_of")?,
        None,
        "nothing is created",
    )?;
    let kept = t
        .get(&finished.id, "owner-a", &|| t0 + 2, None)
        .sctx("get")?
        .ok_or("the finished task the refused create evicted is gone")?;
    ensure_eq(
        kept.status,
        TaskStatus::Completed,
        "the finished task is kept",
    )?;
    pass()
}

/// Row 6, the leases. A create at a limit first finishes working tasks whose lease ran out as
/// `TASK_LOST`; when it is then refused, those settlements roll back with it.
fn refused_create_settles(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    made(
        t,
        &task(1, "owner-a", t0, 3_600_000),
        "create the working task",
    )?;
    let mut lapsing = task(2, "owner-b", t0, 3_600_000);
    if let Some(lease) = lapsing.lease.as_mut() {
        lease.until_ms = t0 + 1;
    }
    made(t, &lapsing, "create the lapsing task")?;

    // owner-a is at its limit with no finished task of its own to evict, so after settling the
    // lapsed lease the create is refused.
    let tight = TaskLimits {
        max_per_owner: 1,
        max_total: 1000,
    };
    ensure_eq(
        t.create(&task(3, "owner-a", t0 + 2, 3_600_000), tight, &|| t0 + 2)
            .sctx("the refused create")?,
        TaskCreateOutcome::OwnerLimitReached,
        "the owner's limit refuses it",
    )?;
    // Read on a clock before the lease ran out, so the read itself settles nothing: the task is
    // still working only if the refusal's settlement rolled back.
    let read = t
        .get(&lapsing.id, "owner-b", &setup, None)
        .sctx("get")?
        .ok_or("the lapsing task is gone")?;
    ensure_eq(
        read.status,
        TaskStatus::Working,
        "the refused create's TASK_LOST settlement is not committed",
    )?;
    pass()
}

/// Row 8. An update to a task that has finished changes nothing and answers `false`, and still
/// purges what has gone by `clock`. Embedded's answer, and what the trait's `update` now says: a
/// found task's update purges even when the change is refused because the task has finished.
fn finished_update_purges(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    let finished = task(1, "owner-a", t0, 3_600_000);
    made(t, &finished, "create")?;
    ensure(
        t.update(&finished.id, "owner-a", &completed(t0), &setup)
            .sctx("finish it")?,
        "the task finished",
    )?;
    let ending = task(2, "owner-b", t0, 1);
    made(t, &ending, "create the ending task")?;

    ensure(
        !t.update(
            &finished.id,
            "owner-a",
            &TaskUpdate::CancelRequested,
            &|| t0 + 2,
        )
        .sctx("update the finished task")?,
        "a finished task is not changed",
    )?;
    ensure_eq(
        t.space_of(&ending.id, "owner-b").sctx("space_of")?,
        None,
        "the update purged the task whose retention ended by its clock",
    )?;
    pass()
}
