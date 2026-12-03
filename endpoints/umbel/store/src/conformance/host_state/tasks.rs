//! Group `state_tasks` (phase 6 sections 3.1 and 5.3): a task is found by its id and its
//! owner's digest only, on every handle; its lease is renewed only by its runner and only in its
//! last stretch; a lease that ran out finishes the task once as `TASK_LOST`; a finished task is
//! never changed again; retention ends, and the limits evict only finished tasks.

use serde_json::json;

use super::{StateCtx, StateEnv};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{
    StateError, TaskCreateOutcome, TaskLease, TaskLimits, TaskRecord, TaskRenewal, TaskStatus,
    TaskUpdate, task_lost_result,
};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("a_task_is_found_by_its_owner_only", owners),
    (
        "a_lease_is_renewed_by_its_runner_in_its_last_stretch",
        renewal,
    ),
    ("a_lease_that_ran_out_finishes_the_task_once", lost),
    ("a_finished_task_is_never_changed", finished),
    (
        "retention_ends_and_limits_evict_only_finished_tasks",
        retention,
    ),
];

const T0: i64 = 1_795_946_400_000;
const LEASE: i64 = 30_000;
const LIMITS: TaskLimits = TaskLimits {
    max_per_owner: 100,
    max_total: 1000,
};

fn record(id: &str, owner: &str, mutation: bool, created_ms: i64) -> TaskRecord {
    TaskRecord {
        id: id.to_owned(),
        owner_digest: owner.to_owned(),
        owner: json!({ "effectivePrincipal": owner }),
        command: "sources-sync".to_owned(),
        space: "main".to_owned(),
        readers: vec!["reader:space".to_owned(), "reader:group".to_owned()],
        mutation,
        status: TaskStatus::Working,
        status_message: None,
        created_ms,
        updated_ms: created_ms,
        ttl_ms: 3_600_000,
        expires_ms: created_ms + 3_600_000,
        poll_interval_ms: 1_000,
        cancel_requested: false,
        lease: Some(TaskLease {
            process: "runner-1".to_owned(),
            until_ms: created_ms + LEASE,
        }),
        result: None,
        error: None,
        input: crate::state::TaskInput::default(),
    }
}

fn id(n: u8) -> String {
    format!("{:a<26}", format!("t{n}"))
}

fn completed(at: i64) -> TaskUpdate {
    TaskUpdate::Completed {
        result: json!({ "content": [], "isError": false, "kept": "result" }),
        mutation_result: json!({ "content": [], "isError": false, "kept": "mutation" }),
        unstarted_result: json!({ "content": [], "isError": false, "kept": "unstarted" }),
        approval_refusal: false,
        updated_ms: at,
        ttl_ms: None,
    }
}

fn owners(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let now = || T0 + 1;
    ensure_eq(
        t.create(&record(&id(1), "owner-a", false, T0), LIMITS, &now)
            .sctx("create")?,
        TaskCreateOutcome::Created,
        "created",
    )?;
    ensure(
        matches!(
            t.create(&record(&id(1), "owner-b", false, T0), LIMITS, &now),
            Err(StateError::Conflict(_))
        ),
        "an id in use is refused",
    )?;
    let other = env.open(dir.path())?;
    let found = other
        .tasks
        .get(&id(1), "owner-a", &now, None)
        .sctx("get")?
        .ok_or("another handle lost it")?;
    ensure_eq(found.status, TaskStatus::Working, "working")?;
    ensure_eq(found.space.as_str(), "main", "its space")?;
    ensure_eq(
        found.readers,
        vec!["reader:space".to_owned(), "reader:group".to_owned()],
        "its readers",
    )?;
    ensure_eq(
        other.tasks.space_of(&id(1), "owner-a").sctx("space_of")?,
        Some("main".to_owned()),
        "space_of",
    )?;
    ensure(
        t.get(&id(1), "owner-b", &now, None).sctx("get")?.is_none(),
        "another owner's is unknown",
    )?;
    ensure_eq(
        t.space_of(&id(1), "owner-b").sctx("space_of")?,
        None,
        "nor its space",
    )?;
    ensure(
        !t.update(&id(1), "owner-b", &TaskUpdate::CancelRequested, &now)
            .sctx("update")?,
        "nor can it be changed",
    )?;
    ensure(
        t.get(
            &id(1),
            "owner-a",
            &now,
            Some(&|space: &str, _: &[String]| space != "main"),
        )
        .sctx("get")?
        .is_none(),
        "a space the caller may not read hides it",
    )?;
    ensure(
        t.get(
            &id(1),
            "owner-a",
            &now,
            Some(&|space: &str, readers: &[String]| {
                space == "main" && readers.iter().all(|r| r == "reader:space")
            }),
        )
        .sctx("get")?
        .is_none(),
        "a missing reader digest hides it",
    )?;
    ensure(
        t.get(
            &id(1),
            "owner-a",
            &now,
            Some(&|space: &str, readers: &[String]| {
                space == "main"
                    && readers
                        .iter()
                        .all(|r| r == "reader:space" || r == "reader:group")
            }),
        )
        .sctx("get")?
        .is_some(),
        "holding every recorded reader digest shows it",
    )?;
    pass()
}

fn renewal(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    t.create(&record(&id(2), "owner-a", false, T0), LIMITS, &|| T0)
        .sctx("create")?;
    let renew = TaskRenewal {
        lease_ms: LEASE,
        below_ms: 10_000,
    };
    ensure(
        !t.heartbeat(&id(2), "owner-a", "runner-1", T0 + 5_000, renew)
            .sctx("heartbeat")?,
        "not yet in its last stretch",
    )?;
    ensure(
        !t.heartbeat(&id(2), "owner-a", "runner-2", T0 + 25_000, renew)
            .sctx("heartbeat")?,
        "another runner's lease is not renewed",
    )?;
    ensure(
        t.heartbeat(&id(2), "owner-a", "runner-1", T0 + 25_000, renew)
            .sctx("heartbeat")?,
        "renewed in its last stretch",
    )?;
    let lease = t
        .get(&id(2), "owner-a", &|| T0 + 25_001, None)
        .sctx("get")?
        .and_then(|r| r.lease)
        .ok_or("no lease")?;
    ensure_eq(
        lease.until_ms,
        T0 + 25_000 + LEASE,
        "until a lease from the heartbeat",
    )?;
    ensure(
        !t.heartbeat(&id(2), "owner-a", "runner-1", T0 + 25_000 + LEASE, renew)
            .sctx("heartbeat")?,
        "an expired lease is not renewed",
    )?;
    pass()
}

fn lost(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let t = &*s.tasks;
    t.create(&record(&id(3), "owner-a", true, T0), LIMITS, &|| T0)
        .sctx("create")?;
    t.create(&record(&id(4), "owner-a", false, T0), LIMITS, &|| T0)
        .sctx("create")?;
    let after = || T0 + LEASE + 1;
    let other = env.open(dir.path())?;
    let lost_task = other
        .tasks
        .get(&id(3), "owner-a", &after, None)
        .sctx("get")?
        .ok_or("gone")?;
    ensure_eq(lost_task.status, TaskStatus::Completed, "finished")?;
    ensure_eq(
        lost_task.result,
        Some(task_lost_result(true)),
        "as TASK_LOST, not retryable for a mutation",
    )?;
    ensure(lost_task.lease.is_none(), "with no lease")?;
    ensure(
        lost_task.expires_ms <= T0 + LEASE + 1 + crate::state::DEFAULT_TASK_RETENTION_MS,
        "its retention tightened",
    )?;
    let again = t
        .get(&id(3), "owner-a", &|| T0 + LEASE + 500, None)
        .sctx("get")?
        .ok_or("gone")?;
    ensure_eq(again.updated_ms, lost_task.updated_ms, "finished once")?;
    let read_only = t
        .get(&id(4), "owner-a", &after, None)
        .sctx("get")?
        .ok_or("gone")?;
    ensure_eq(
        read_only.result,
        Some(task_lost_result(false)),
        "retryable for a read",
    )?;
    ensure(
        !t.update(&id(3), "owner-a", &completed(T0 + LEASE + 2), &after)
            .sctx("update")?,
        "a late completion does not land",
    )?;
    pass()
}

fn finished(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let now = || T0 + 10;
    t.create(&record(&id(5), "owner-a", true, T0), LIMITS, &|| T0)
        .sctx("create")?;
    t.create(&record(&id(6), "owner-a", false, T0), LIMITS, &|| T0)
        .sctx("create")?;
    ensure(
        t.update(&id(5), "owner-a", &TaskUpdate::CancelRequested, &now)
            .sctx("cancel")?,
        "a cancel request",
    )?;
    let working = t
        .get(&id(5), "owner-a", &now, None)
        .sctx("get")?
        .ok_or("gone")?;
    ensure(
        working.cancel_requested && working.status == TaskStatus::Working,
        "requested, still working",
    )?;
    ensure(
        t.update(&id(5), "owner-a", &completed(T0 + 11), &now)
            .sctx("complete")?,
        "completed",
    )?;
    ensure(
        t.update(&id(6), "owner-a", &completed(T0 + 11), &now)
            .sctx("complete")?,
        "completed",
    )?;
    let done = t
        .get(&id(5), "owner-a", &now, None)
        .sctx("get")?
        .ok_or("gone")?;
    ensure_eq(done.status, TaskStatus::Completed, "completed")?;
    ensure_eq(
        done.result.as_ref().map(|r| r["kept"].clone()),
        Some(json!("mutation")),
        "a mutation keeps its result",
    )?;
    let read = t
        .get(&id(6), "owner-a", &now, None)
        .sctx("get")?
        .ok_or("gone")?;
    ensure_eq(
        read.result.as_ref().map(|r| r["kept"].clone()),
        Some(json!("result")),
        "a read keeps its own",
    )?;
    for change in [
        TaskUpdate::CancelRequested,
        TaskUpdate::Cancelled {
            updated_ms: T0 + 12,
            ttl_ms: None,
        },
        TaskUpdate::Failed {
            error: json!({ "code": -1 }),
            updated_ms: T0 + 12,
            ttl_ms: None,
        },
        TaskUpdate::Progress {
            message: Some("later".to_owned()),
            names: None,
            updated_ms: T0 + 12,
        },
    ] {
        ensure(
            !t.update(&id(5), "owner-a", &change, &now).sctx("update")?,
            &format!("{change:?} on a finished task"),
        )?;
    }
    ensure_eq(
        t.get(&id(5), "owner-a", &now, None).sctx("get")?,
        Some(done),
        "unchanged",
    )?;
    pass()
}

fn retention(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let tight = TaskLimits {
        max_per_owner: 2,
        max_total: 10,
    };
    t.create(&record(&id(7), "owner-a", false, T0), tight, &|| T0)
        .sctx("create")?;
    t.create(&record(&id(8), "owner-a", false, T0 + 1), tight, &|| T0 + 1)
        .sctx("create")?;
    ensure_eq(
        t.create(&record(&id(9), "owner-a", false, T0 + 2), tight, &|| T0 + 2)
            .sctx("create")?,
        TaskCreateOutcome::OwnerLimitReached,
        "two working tasks hold the owner's slots",
    )?;
    ensure_eq(
        t.create(&record(&id(10), "owner-b", false, T0 + 2), tight, &|| {
            T0 + 2
        })
        .sctx("create")?,
        TaskCreateOutcome::Created,
        "another owner's own",
    )?;
    t.update(&id(7), "owner-a", &completed(T0 + 3), &|| T0 + 3)
        .sctx("complete")?;
    ensure_eq(
        t.create(&record(&id(9), "owner-a", false, T0 + 4), tight, &|| T0 + 4)
            .sctx("create")?,
        TaskCreateOutcome::Created,
        "a finished task is evicted for it",
    )?;
    ensure(
        t.get(&id(7), "owner-a", &|| T0 + 5, None)
            .sctx("get")?
            .is_none(),
        "the evicted one",
    )?;
    ensure(
        t.get(&id(8), "owner-a", &|| T0 + 5, None)
            .sctx("get")?
            .is_some(),
        "the working one stays",
    )?;
    let end = T0 + 1 + 3_600_000;
    ensure(
        t.get(&id(8), "owner-a", &|| end, None)
            .sctx("get")?
            .is_none(),
        "retention ended",
    )?;
    let purged = t.purge_expired(T0 + 10 * 3_600_000).sctx("purge")?;
    ensure(purged >= 1, "a purge removes what has gone")?;
    ensure(
        t.get(&id(10), "owner-b", &|| T0 + 10 * 3_600_000, None)
            .sctx("get")?
            .is_none(),
        "purged",
    )?;
    pass()
}
