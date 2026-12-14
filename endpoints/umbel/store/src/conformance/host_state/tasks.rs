//! Group `state_tasks` (phase 6 sections 3.1 and 5.3): a task is found by its id and its
//! owner's digest only, on every handle; its lease is renewed only by its runner and only in its
//! last stretch; a lease that ran out finishes the task once as `TASK_LOST`; a finished task is
//! never changed again; retention ends, and the limits evict only finished tasks.

use serde_json::json;

use super::{StateCtx, StateEnv, wall_ms};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{
    StateError, TaskCreateOutcome, TaskLease, TaskLimits, TaskRecord, TaskRenewal, TaskStatus,
    TaskStore, TaskUpdate, task_lost_result,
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
    ("a_refused_task_create_commits_nothing", refused_create),
    (
        "a_refused_task_create_settles_no_lease",
        refused_create_settles,
    ),
    ("an_eviction_tie_goes_to_the_least_task_id", eviction_tie),
    (
        "an_update_to_a_finished_task_still_purges",
        finished_update_purges,
    ),
    (
        "input_fields_survive_across_two_handles",
        super::tasks_input::input_across_handles,
    ),
    (
        "two_answers_to_one_question_record_one",
        super::tasks_input::one_of_two_answers,
    ),
    (
        "the_handler_barrier_and_a_cancel_are_ordered",
        super::tasks_input::barrier_against_cancel,
    ),
    (
        "an_answer_past_its_deadline_on_the_stores_clock_is_refused",
        super::tasks_input::answer_deadline_under_lock,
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

fn settled_task(n: u8, owner: &str, created_ms: i64, ttl_ms: u64) -> TaskRecord {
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

fn made(t: &dyn TaskStore, rec: &TaskRecord, what: &str) -> CaseResult {
    let at = rec.created_ms;
    ensure_eq(
        t.create(rec, LIMITS, &|| at).sctx(what)?,
        TaskCreateOutcome::Created,
        what,
    )?;
    pass()
}

/// Review section 4 row 6 (#4539): a create refused at a limit commits nothing — not its purge
/// and not an owner-limit eviction made before the total limit refused it.
fn refused_create(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    let fin = settled_task(1, "owner-a", t0, 3_600_000);
    made(t, &fin, "create the finished task")?;
    ensure(
        t.update(&fin.id, "owner-a", &completed(t0), &setup)
            .sctx("finish it")?,
        "the task finished",
    )?;
    for n in [2, 3] {
        made(
            t,
            &settled_task(n, "owner-b", t0, 3_600_000),
            "create a working task",
        )?;
    }
    let ending = settled_task(4, "owner-c", t0, 1);
    made(t, &ending, "create the ending task")?;

    let tight = TaskLimits {
        max_per_owner: 1,
        max_total: 2,
    };
    let refused = settled_task(5, "owner-a", t0 + 2, 3_600_000);
    ensure_eq(
        t.create(&refused, tight, &|| t0 + 2)
            .sctx("the refused create")?,
        TaskCreateOutcome::TotalLimitReached,
        "the total limit refuses it",
    )?;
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
        .get(&fin.id, "owner-a", &|| t0 + 2, None)
        .sctx("get")?
        .ok_or("the finished task the refused create evicted is gone")?;
    ensure_eq(
        kept.status,
        TaskStatus::Completed,
        "the finished task is kept",
    )?;
    pass()
}

/// Review section 4 row 6 (#4539, leases): a create refused at a limit rolls back any `TASK_LOST`
/// lease settlement it performed while trying to make room.
fn refused_create_settles(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    made(
        t,
        &settled_task(1, "owner-a", t0, 3_600_000),
        "create the working task",
    )?;
    let mut lapsing = settled_task(2, "owner-b", t0, 3_600_000);
    if let Some(lease) = lapsing.lease.as_mut() {
        lease.until_ms = t0 + 1;
    }
    made(t, &lapsing, "create the lapsing task")?;

    let tight = TaskLimits {
        max_per_owner: 1,
        max_total: 1000,
    };
    ensure_eq(
        t.create(
            &settled_task(3, "owner-a", t0 + 2, 3_600_000),
            tight,
            &|| t0 + 2,
        )
        .sctx("the refused create")?,
        TaskCreateOutcome::OwnerLimitReached,
        "the owner's limit refuses it",
    )?;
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

/// Review section 4 row 8 (#4539): an update to a finished task changes nothing and answers
/// `false`, and still purges what has expired by `clock`.
fn finished_update_purges(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    let fin = settled_task(1, "owner-a", t0, 3_600_000);
    made(t, &fin, "create")?;
    ensure(
        t.update(&fin.id, "owner-a", &completed(t0), &setup)
            .sctx("finish it")?,
        "the task finished",
    )?;
    let ending = settled_task(2, "owner-b", t0, 1);
    made(t, &ending, "create the ending task")?;

    ensure(
        !t.update(&fin.id, "owner-a", &TaskUpdate::CancelRequested, &|| t0 + 2)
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

/// Review section 4 row 7 (#4539): at a limit the oldest finished task goes, and among tasks that
/// finished in the same millisecond the one with the least task id; among owners tied at the total
/// limit, the least owner digest is the largest holder.
fn eviction_tie(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    let finish = |n: u8, owner: &str| -> Result<(), String> {
        let rec = settled_task(n, owner, t0, 3_600_000);
        made(t, &rec, "create a task")?;
        ensure(
            t.update(&rec.id, owner, &completed(t0), &setup)
                .sctx("finish it")?,
            "the task finished",
        )
    };
    let alive = |n: u8, owner: &str| -> Result<bool, String> {
        Ok(t.space_of(&settled_task(n, owner, t0, 3_600_000).id, owner)
            .sctx("space_of")?
            .is_some())
    };
    const TIED: [u8; 10] = [1, 5, 2, 9, 3, 8, 4, 7, 6, 0];
    for round in 0..6u8 {
        let owner = format!("owner-{round}");
        let base = 100 + round * 10;
        for n in TIED {
            finish(base + n, &owner)?;
        }
        let limits = TaskLimits {
            max_per_owner: 10,
            max_total: 1000,
        };
        ensure_eq(
            t.create(
                &settled_task(200 + round, &owner, t0 + 1, 3_600_000),
                limits,
                &|| t0 + 1,
            )
            .sctx("the create at the owner's limit")?,
            TaskCreateOutcome::Created,
            "the create makes room",
        )?;
        for n in TIED {
            ensure_eq(
                alive(base + n, &owner)?,
                n != 0,
                &format!(
                    "only t{base} of {owner}'s tied tasks is evicted (t{})",
                    base + n
                ),
            )?;
        }
    }

    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let ids = |owner: &str| {
        if owner == "owner-a" {
            [33, 31, 32]
        } else {
            [43, 41, 42]
        }
    };
    for owner in ["owner-b", "owner-a"] {
        for n in ids(owner) {
            let rec = settled_task(n, owner, t0, 3_600_000);
            made(t, &rec, "create a task")?;
            ensure(
                t.update(&rec.id, owner, &completed(t0), &setup)
                    .sctx("finish it")?,
                "the task finished",
            )?;
        }
    }
    let limits = TaskLimits {
        max_per_owner: 100,
        max_total: 6,
    };
    ensure_eq(
        t.create(
            &settled_task(90, "owner-c", t0 + 1, 3_600_000),
            limits,
            &|| t0 + 1,
        )
        .sctx("the create at the total limit")?,
        TaskCreateOutcome::Created,
        "the create makes room",
    )?;
    for owner in ["owner-a", "owner-b"] {
        for n in ids(owner) {
            ensure_eq(
                t.space_of(&settled_task(n, owner, t0, 3_600_000).id, owner)
                    .sctx("space_of")?
                    .is_some(),
                !(owner == "owner-a" && n == 31),
                &format!("only owner-a's t31 is evicted ({owner}'s t{n})"),
            )?;
        }
    }
    pass()
}
