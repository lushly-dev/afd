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
    CursorActor, CursorRecord, Readable, StateError, TaskCreateOutcome, TaskLease, TaskLimits,
    TaskRecord, TaskStatus, TaskStore, TaskUpdate, UsageQuery,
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
    (
        "row_7_an_eviction_tie_goes_to_the_least_task_id",
        eviction_tie,
    ),
    (
        "row_10_a_usage_record_whose_id_is_stored_is_skipped",
        usage_duplicate_skipped,
    ),
    (
        "row_12_a_cursor_read_checks_every_legacy_key_first",
        cursor_keys_checked_first,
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

/// Row 7. At a limit the oldest finished task goes, and among tasks that finished in the same
/// millisecond the one with the least task id. Embedded's answer; PostgreSQL broke the tie by its
/// keyed lookup value, which matches the least id by chance one time in ten for ten tied tasks,
/// so six owners make that chance one in a million. A last round ties at the total limit too, two
/// owners holding as many finished tasks, where the least owner digest is the largest holder.
fn eviction_tie(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    let t0 = wall_ms();
    let setup = || t0;
    let finish = |n: u8, owner: &str| -> Result<(), String> {
        let record = task(n, owner, t0, 3_600_000);
        made(t, &record, "create a task")?;
        ensure(
            t.update(&record.id, owner, &completed(t0), &setup)
                .sctx("finish it")?,
            "the task finished",
        )
    };
    let alive = |n: u8, owner: &str| -> Result<bool, String> {
        Ok(t.space_of(&task(n, owner, t0, 3_600_000).id, owner)
            .sctx("space_of")?
            .is_some())
    };
    // Task ids are unique across owners: round `r` ties `t1r0` to `t1r9`, created out of id order
    // so neither creation nor insertion order is the answer, and the least is `t1r0`.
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
                &task(200 + round, &owner, t0 + 1, 3_600_000),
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

    // The total limit: two owners with three finished tasks each, all tied, and the store full.
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    // owner-a holds t31 to t33 and owner-b t41 to t43, all finished in one millisecond.
    let ids = |owner: &str| {
        if owner == "owner-a" {
            [33, 31, 32]
        } else {
            [43, 41, 42]
        }
    };
    for owner in ["owner-b", "owner-a"] {
        for n in ids(owner) {
            let record = task(n, owner, t0, 3_600_000);
            made(t, &record, "create a task")?;
            ensure(
                t.update(&record.id, owner, &completed(t0), &setup)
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
        t.create(&task(90, "owner-c", t0 + 1, 3_600_000), limits, &|| t0 + 1)
            .sctx("the create at the total limit")?,
        TaskCreateOutcome::Created,
        "the create makes room",
    )?;
    for owner in ["owner-a", "owner-b"] {
        for n in ids(owner) {
            ensure_eq(
                t.space_of(&task(n, owner, t0, 3_600_000).id, owner)
                    .sctx("space_of")?
                    .is_some(),
                !(owner == "owner-a" && n == 31),
                &format!("only owner-a's t31 is evicted ({owner}'s t{n})"),
            )?;
        }
    }
    pass()
}

/// Row 10. A usage record whose id is already stored is skipped, and the rest of its batch is
/// appended. PostgreSQL's answer; embedded failed the whole batch on its `UNIQUE` column.
fn usage_duplicate_skipped(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let u = &*s.usage;
    let t0 = wall_ms();
    let record = |id: &str, at: i64| {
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
    u.append(&[record("u-1", t0)], 0, t0, 0)
        .sctx("append u-1")?;
    u.append(
        &[
            record("u-1", t0 + 1),
            record("u-2", t0 + 1),
            record("u-2", t0 + 2),
        ],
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

/// Row 12. A cursor read checks its key and every legacy key before it reads any, so a legacy key
/// that is not one is refused even when the caller's own key holds a record. PostgreSQL's answer;
/// embedded checked each key only when it reached it.
fn cursor_keys_checked_first(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let c = &*s.cursors;
    let key = "a".repeat(64);
    c.write(
        "main",
        &key,
        &CursorRecord {
            version: 0,
            actor: CursorActor {
                kind: "human".to_owned(),
                id: "ada".to_owned(),
            },
            consumer: "suite".to_owned(),
            cursor: "v0:main:3".to_owned(),
            updated_at: "2026-11-29T10:00:00.000Z".to_owned(),
        },
    )
    .sctx("write")?;
    match c.read("main", &key, &["NOT-A-KEY".to_owned()]) {
        Err(StateError::Invalid(_)) => pass(),
        other => Err(format!(
            "a read with a legacy key that is not one answered {other:?}, not Invalid"
        )),
    }
}
