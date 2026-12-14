//! Suite version 5 cases for `TaskStore::keeps_input` (STATUS.md follow-up of 2026-12-03, #4543,
//! AFD's `tasks` profile 1.1, D231).
//!
//! When a backend returns `true` from [`TaskStore::keeps_input`], these cases verify the full
//! input contract: input fields across two handles, one of two concurrent answers, the handler
//! barrier ordered against cancel, and an answer refused once the store's clock under the write
//! lock passes its deadline. When a backend returns `false` (a `tasks` 1.0 store), each case runs
//! [`claims_no_input`] to verify it claims nothing it lacks.

use std::sync::Barrier;

use serde_json::{Value, json};

use super::{StateCtx, StateEnv, wall_ms};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{
    StateError, TaskAnswer, TaskCreateOutcome, TaskInput, TaskLease, TaskLimits, TaskQuestion,
    TaskRecord, TaskStatus, TaskStore, TaskUpdate, task_lost_result,
};

const ROOM: TaskLimits = TaskLimits {
    max_per_owner: 100,
    max_total: 1000,
};
const LEASE: i64 = 30_000;

fn base_task(id: &str, owner: &str, created_ms: i64, mutation: bool) -> TaskRecord {
    TaskRecord {
        id: id.to_owned(),
        owner_digest: owner.to_owned(),
        owner: json!({ "effectivePrincipal": owner }),
        command: "sources-sync".to_owned(),
        space: "main".to_owned(),
        readers: vec!["reader:space".to_owned()],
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
        input: TaskInput::default(),
    }
}

fn asking_task(
    id: &str,
    owner: &str,
    created_ms: i64,
    mutation: bool,
    snapshot: Option<Value>,
) -> TaskRecord {
    let mut rec = base_task(id, owner, created_ms, mutation);
    rec.input = TaskInput {
        handler_started: Some(false),
        snapshot,
        ..TaskInput::default()
    };
    rec
}

fn task_id(prefix: &str, n: usize) -> String {
    format!("{:a<26}", format!("{prefix}{n}"))
}

fn question_update(key: &str, expires_ms: i64, names: &str, updated_ms: i64) -> TaskUpdate {
    TaskUpdate::InputRequested {
        question: TaskQuestion {
            key: key.to_owned(),
            expires_ms,
            answered: true, // store must reset to false on InputRequested
            body: json!({
                "request": { "method": "elicitation/create", "params": { "message": "Approve?" } },
                "privateState": { "gate": "confirm" },
            }),
        },
        status_message: Some(format!("Waiting for confirmation of '{names}'")),
        names: Some(names.to_owned()),
        updated_ms,
    }
}

fn answer_update(key: &str, at_ms: i64, confirm: bool) -> TaskUpdate {
    TaskUpdate::InputAnswered {
        answer: TaskAnswer {
            key: key.to_owned(),
            at_ms,
            response: json!({
                "action": "accept",
                "content": { "confirm": confirm },
            }),
        },
    }
}

fn completed_update(at: i64, approval_refusal: bool) -> TaskUpdate {
    TaskUpdate::Completed {
        result: json!({ "content": [], "isError": false, "kept": "result" }),
        mutation_result: json!({ "content": [], "isError": false, "kept": "mutation" }),
        unstarted_result: json!({ "content": [], "isError": true, "kept": "unstarted" }),
        approval_refusal,
        updated_ms: at,
        ttl_ms: Some(60_000),
    }
}

/// For a backend whose `TaskStore::keeps_input` is `false` (a `tasks` 1.0 store): verify it claims
/// nothing it lacks — it refuses creating a task with input, refuses all input-only updates
/// without changing the stored row, keeps `TaskInput::default()`, and still enforces `own_message`
/// on `Progress`.
fn claims_no_input(t: &dyn TaskStore) -> CaseResult {
    let t0 = wall_ms();
    let now = || t0;
    let asking = asking_task(
        &task_id("noin", 1),
        "owner-a",
        t0,
        true,
        Some(json!({ "space": "main" })),
    );
    ensure(
        matches!(t.create(&asking, ROOM, &now), Err(StateError::Invalid(_))),
        "a tasks 1.0 store refuses a new task that carries input",
    )?;
    let id = task_id("noin", 2);
    ensure_eq(
        t.create(&base_task(&id, "owner-a", t0, false), ROOM, &now)
            .sctx("create plain task")?,
        TaskCreateOutcome::Created,
        "plain task created",
    )?;
    let before = t
        .get(&id, "owner-a", &|| t0 + 100, None)
        .sctx("get")?
        .ok_or("plain task missing")?;
    ensure_eq(
        &before.input,
        &TaskInput::default(),
        "plain task has default input",
    )?;
    for change in [
        question_update("confirm-k1", t0 + 20_000, "sources-sync", t0 + 100),
        answer_update("confirm-k1", t0 + 100, true),
        TaskUpdate::Working {
            updated_ms: t0 + 100,
        },
        TaskUpdate::HandlerStarted {
            updated_ms: t0 + 100,
        },
    ] {
        ensure(
            !t.update(&id, "owner-a", &change, &|| t0 + 100)
                .sctx("refused 1.1 update")?,
            &format!("tasks 1.0 store must refuse {change:?}"),
        )?;
    }
    ensure_eq(
        t.get(&id, "owner-a", &|| t0 + 100, None).sctx("get")?,
        Some(before),
        "refused 1.1 updates leave the task unchanged",
    )?;
    ensure(
        t.update(
            &id,
            "owner-a",
            &TaskUpdate::Progress {
                message: Some("Waiting for 'other-cmd'".to_owned()),
                names: Some("other-cmd".to_owned()),
                updated_ms: t0 + 200,
            },
            &|| t0 + 200,
        )
        .sctx("progress naming another command")?,
        "progress applies",
    )?;
    let after_other = t
        .get(&id, "owner-a", &|| t0 + 200, None)
        .sctx("get")?
        .ok_or("missing")?;
    ensure_eq(
        after_other.status_message,
        None,
        "a message naming another command is dropped",
    )?;
    ensure_eq(
        after_other.input,
        TaskInput::default(),
        "input stays default",
    )?;
    ensure(
        t.update(
            &id,
            "owner-a",
            &TaskUpdate::Progress {
                message: Some("Waiting for 'sources-sync'".to_owned()),
                names: Some("sources-sync".to_owned()),
                updated_ms: t0 + 250,
            },
            &|| t0 + 250,
        )
        .sctx("progress naming own command")?,
        "progress naming own command applies",
    )?;
    let after_own = t
        .get(&id, "owner-a", &|| t0 + 250, None)
        .sctx("get")?
        .ok_or("missing")?;
    ensure_eq(
        after_own.status_message.as_deref(),
        Some("Waiting for 'sources-sync'"),
        "a message naming the task's own command is kept",
    )?;
    pass()
}

pub(super) fn input_across_handles(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let t = &*s.tasks;
    if !t.keeps_input() {
        return claims_no_input(t);
    }
    let other = env.open(dir.path())?;
    let t0 = wall_ms();
    let snap = json!({ "space": "main", "target": "input-canary" });

    // A new task must not carry a pre-populated question, answer or approval_refusal.
    let mut bad_q = asking_task(&task_id("badq", 1), "owner-a", t0, true, None);
    bad_q.input.question = Some(TaskQuestion {
        key: "confirm-k".to_owned(),
        expires_ms: t0 + 10_000,
        answered: false,
        body: json!({}),
    });
    ensure(
        matches!(t.create(&bad_q, ROOM, &|| t0), Err(StateError::Invalid(_))),
        "a new task with a question is refused",
    )?;
    let mut bad_refusal = asking_task(&task_id("badr", 1), "owner-a", t0, true, None);
    bad_refusal.input.approval_refusal = true;
    ensure(
        matches!(
            t.create(&bad_refusal, ROOM, &|| t0),
            Err(StateError::Invalid(_))
        ),
        "a new task with approval_refusal is refused",
    )?;

    // Create gated task on handle 1, read input fields on handle 2.
    let id1 = task_id("inp", 1);
    ensure_eq(
        t.create(
            &asking_task(&id1, "owner-a", t0, true, Some(snap.clone())),
            ROOM,
            &|| t0,
        )
        .sctx("create gated task")?,
        TaskCreateOutcome::Created,
        "created",
    )?;
    let seen = other
        .tasks
        .get(&id1, "owner-a", &|| t0 + 10, None)
        .sctx("get on handle 2")?
        .ok_or("handle 2 lost the gated task")?;
    ensure_eq(
        seen.input.handler_started,
        Some(false),
        "handler_started across handles",
    )?;
    ensure_eq(
        seen.input.snapshot,
        Some(snap.clone()),
        "snapshot across handles",
    )?;

    // InputRequested with another command's name drops status_message.
    ensure(
        t.update(
            &id1,
            "owner-a",
            &question_update("confirm-other", t0 + 20_000, "other-cmd", t0 + 20),
            &|| t0 + 20,
        )
        .sctx("input requested with other command name")?,
        "input requested applied",
    )?;
    let asked_other = other
        .tasks
        .get(&id1, "owner-a", &|| t0 + 25, None)
        .sctx("get asked")?
        .ok_or("missing")?;
    ensure_eq(
        asked_other.status,
        TaskStatus::InputRequired,
        "input_required",
    )?;
    ensure_eq(
        asked_other.status_message,
        None,
        "status_message naming another command is dropped",
    )?;
    ensure(
        asked_other
            .input
            .question
            .as_ref()
            .is_some_and(|q| q.key == "confirm-other" && !q.answered),
        "question kept with answered reset to false",
    )?;

    // InputRequested with own command's name, answered on handle 2, read back on handle 1.
    ensure(
        t.update(
            &id1,
            "owner-a",
            &question_update("confirm-1", t0 + 20_000, "sources-sync", t0 + 30),
            &|| t0 + 30,
        )
        .sctx("input requested")?,
        "second question applied",
    )?;
    let asked = other
        .tasks
        .get(&id1, "owner-a", &|| t0 + 35, None)
        .sctx("get asked on handle 2")?
        .ok_or("missing")?;
    ensure_eq(
        asked.status_message.as_deref(),
        Some("Waiting for confirmation of 'sources-sync'"),
        "own command status_message kept",
    )?;
    let TaskUpdate::InputRequested { question, .. } =
        question_update("confirm-1", t0 + 20_000, "sources-sync", t0 + 30)
    else {
        return Err("question_update builds an InputRequested".to_owned());
    };
    ensure_eq(
        asked.input.question.as_ref(),
        Some(&TaskQuestion {
            answered: false,
            ..question
        }),
        "the whole question (key, expiry, body and its private state) across handles",
    )?;
    ensure(
        other
            .tasks
            .update(
                &id1,
                "owner-a",
                &answer_update("confirm-1", t0 + 40, true),
                &|| t0 + 40,
            )
            .sctx("answer on handle 2")?,
        "answer accepted on handle 2",
    )?;
    let answered = t
        .get(&id1, "owner-a", &|| t0 + 45, None)
        .sctx("get answered on handle 1")?
        .ok_or("missing")?;
    ensure(
        answered.input.question.as_ref().is_some_and(|q| q.answered),
        "question marked answered across handles",
    )?;
    let TaskUpdate::InputAnswered { answer } = answer_update("confirm-1", t0 + 40, true) else {
        return Err("answer_update builds an InputAnswered".to_owned());
    };
    ensure_eq(
        answered.input.answer.as_ref(),
        Some(&answer),
        "the whole answer (key, time and response) visible on handle 1",
    )?;

    // Working clears question, answer, and status_message while keeping snapshot.
    ensure(
        t.update(
            &id1,
            "owner-a",
            &TaskUpdate::Working {
                updated_ms: t0 + 50,
            },
            &|| t0 + 50,
        )
        .sctx("working")?,
        "working applied",
    )?;
    let resumed = other
        .tasks
        .get(&id1, "owner-a", &|| t0 + 55, None)
        .sctx("get resumed")?
        .ok_or("missing")?;
    ensure_eq(resumed.status, TaskStatus::Working, "back to working")?;
    ensure_eq(resumed.status_message, None, "status_message cleared")?;
    ensure_eq(resumed.input.question, None, "question cleared")?;
    ensure_eq(resumed.input.answer, None, "answer cleared")?;
    ensure_eq(resumed.input.snapshot, Some(snap.clone()), "snapshot kept")?;

    // Completed before HandlerStarted keeps unstarted_result, approval_refusal, and snapshot.
    ensure(
        t.update(&id1, "owner-a", &completed_update(t0 + 60, true), &|| {
            t0 + 60
        })
        .sctx("complete unstarted")?,
        "completed",
    )?;
    let done1 = other
        .tasks
        .get(&id1, "owner-a", &|| t0 + 65, None)
        .sctx("get done1")?
        .ok_or("missing")?;
    ensure_eq(done1.status, TaskStatus::Completed, "completed")?;
    ensure_eq(
        done1.result.as_ref().map(|r| r["kept"].clone()),
        Some(json!("unstarted")),
        "unstarted_result kept when handler never started",
    )?;
    ensure(done1.input.approval_refusal, "approval_refusal kept")?;
    ensure_eq(
        done1.input.snapshot,
        Some(snap.clone()),
        "snapshot kept until retention",
    )?;

    // Task 2: after HandlerStarted, Completed keeps mutation_result.
    let id2 = task_id("inp", 2);
    t.create(
        &asking_task(&id2, "owner-a", t0, true, Some(snap.clone())),
        ROOM,
        &|| t0,
    )
    .sctx("create id2")?;
    ensure(
        t.update(
            &id2,
            "owner-a",
            &TaskUpdate::HandlerStarted {
                updated_ms: t0 + 10,
            },
            &|| t0 + 10,
        )
        .sctx("handler started")?,
        "handler started",
    )?;
    ensure(
        t.update(&id2, "owner-a", &completed_update(t0 + 20, false), &|| {
            t0 + 20
        })
        .sctx("complete started")?,
        "completed",
    )?;
    let done2 = other
        .tasks
        .get(&id2, "owner-a", &|| t0 + 25, None)
        .sctx("get done2")?
        .ok_or("missing")?;
    ensure_eq(
        done2.input.handler_started,
        Some(true),
        "handler_started true",
    )?;
    ensure_eq(
        done2.result.as_ref().map(|r| r["kept"].clone()),
        Some(json!("mutation")),
        "mutation_result kept once handler started",
    )?;

    // Task 3: CancelRequested while handler_started == Some(false) turns Completed into Cancelled.
    let id3 = task_id("inp", 3);
    t.create(
        &asking_task(&id3, "owner-a", t0, true, Some(snap.clone())),
        ROOM,
        &|| t0,
    )
    .sctx("create id3")?;
    ensure(
        t.update(&id3, "owner-a", &TaskUpdate::CancelRequested, &|| t0 + 10)
            .sctx("cancel requested")?,
        "cancel requested",
    )?;
    ensure(
        t.update(&id3, "owner-a", &completed_update(t0 + 20, false), &|| {
            t0 + 20
        })
        .sctx("complete cancelled unstarted")?,
        "applied",
    )?;
    let done3 = other
        .tasks
        .get(&id3, "owner-a", &|| t0 + 25, None)
        .sctx("get done3")?
        .ok_or("missing")?;
    ensure_eq(
        done3.status,
        TaskStatus::Cancelled,
        "cancel before handler started finishes as Cancelled",
    )?;
    ensure_eq(done3.result, None, "cancelled has no result")?;

    // Task 4: an InputRequired task whose lease expires settles as TASK_LOST, clearing question
    // and answer while keeping its snapshot until retention ends.
    let id4 = task_id("inp", 4);
    t.create(
        &asking_task(&id4, "owner-a", t0, true, Some(snap.clone())),
        ROOM,
        &|| t0,
    )
    .sctx("create id4")?;
    ensure(
        t.update(
            &id4,
            "owner-a",
            &question_update("confirm-lost", t0 + 60_000, "sources-sync", t0 + 10),
            &|| t0 + 10,
        )
        .sctx("ask on id4")?,
        "asked",
    )?;
    let lost = other
        .tasks
        .get(&id4, "owner-a", &|| t0 + LEASE + 1, None)
        .sctx("get lost id4")?
        .ok_or("lost task missing")?;
    ensure_eq(lost.status, TaskStatus::Completed, "lost settles Completed")?;
    ensure_eq(
        lost.result,
        Some(task_lost_result(true)),
        "lost result is TASK_LOST",
    )?;
    ensure_eq(lost.input.question, None, "lost clears question")?;
    ensure_eq(lost.input.answer, None, "lost clears answer")?;
    ensure_eq(lost.input.snapshot, Some(snap), "lost keeps snapshot")?;
    pass()
}

pub(super) fn one_of_two_answers(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let t = &*s.tasks;
    if !t.keeps_input() {
        return claims_no_input(t);
    }
    let t0 = wall_ms();

    // Sequential refusals: no question, wrong key, cancel withdraws question.
    let seq_id = task_id("ansseq", 1);
    t.create(
        &asking_task(&seq_id, "owner-a", t0, true, None),
        ROOM,
        &|| t0,
    )
    .sctx("create seq")?;
    ensure(
        !t.update(
            &seq_id,
            "owner-a",
            &answer_update("confirm-k", t0 + 5, true),
            &|| t0 + 5,
        )
        .sctx("answer with no question")?,
        "answer without a question is refused",
    )?;
    ensure(
        t.update(
            &seq_id,
            "owner-a",
            &question_update("confirm-k", t0 + 20_000, "sources-sync", t0 + 10),
            &|| t0 + 10,
        )
        .sctx("ask")?,
        "asked",
    )?;
    ensure(
        !t.update(
            &seq_id,
            "owner-a",
            &answer_update("confirm-wrong", t0 + 15, true),
            &|| t0 + 15,
        )
        .sctx("wrong key")?,
        "wrong question key is refused",
    )?;
    ensure(
        t.update(&seq_id, "owner-a", &TaskUpdate::CancelRequested, &|| {
            t0 + 20
        })
        .sctx("cancel")?,
        "cancel requested",
    )?;
    let withdrawn = t
        .get(&seq_id, "owner-a", &|| t0 + 25, None)
        .sctx("get withdrawn")?
        .ok_or("missing")?;
    ensure_eq(
        withdrawn.status,
        TaskStatus::Working,
        "cancel returns InputRequired to Working",
    )?;
    ensure_eq(withdrawn.input.question, None, "cancel withdraws question")?;
    ensure(
        !t.update(
            &seq_id,
            "owner-a",
            &answer_update("confirm-k", t0 + 30, true),
            &|| t0 + 30,
        )
        .sctx("answer after cancel")?,
        "answer after cancel is refused",
    )?;

    // Concurrent race across two handles: exactly one of two answers is recorded.
    let h1 = env.open(dir.path())?;
    let h2 = env.open(dir.path())?;
    for round in 0..16 {
        let id = task_id("ansr", round);
        t.create(&asking_task(&id, "owner-a", t0, true, None), ROOM, &|| t0)
            .sctx("create race task")?;
        ensure(
            t.update(
                &id,
                "owner-a",
                &question_update("confirm-race", t0 + 20_000, "sources-sync", t0 + 10),
                &|| t0 + 10,
            )
            .sctx("ask race")?,
            "race question asked",
        )?;
        let barrier = Barrier::new(2);
        let (first, second) = std::thread::scope(|scope| -> Result<(bool, bool), String> {
            let a = scope.spawn(|| {
                barrier.wait();
                h1.tasks
                    .update(
                        &id,
                        "owner-a",
                        &answer_update("confirm-race", t0 + 20, true),
                        &|| t0 + 20,
                    )
                    .sctx("answer 1")
            });
            let b = scope.spawn(|| {
                barrier.wait();
                h2.tasks
                    .update(
                        &id,
                        "owner-a",
                        &answer_update("confirm-race", t0 + 20, false),
                        &|| t0 + 20,
                    )
                    .sctx("answer 2")
            });
            let first = a
                .join()
                .map_err(|_| "answer thread 1 panicked".to_owned())??;
            let second = b
                .join()
                .map_err(|_| "answer thread 2 panicked".to_owned())??;
            Ok((first, second))
        })?;
        ensure(
            first ^ second,
            &format!("round {round}: exactly one of two answers must win ({first}, {second})"),
        )?;
        let kept = t
            .get(&id, "owner-a", &|| t0 + 30, None)
            .sctx("get winner")?
            .ok_or("race task missing")?
            .input
            .answer
            .ok_or("winning answer missing")?;
        ensure_eq(
            &kept.response["content"]["confirm"],
            &json!(first),
            &format!("round {round}: stored answer matches the winning call"),
        )?;
    }
    pass()
}

pub(super) fn barrier_against_cancel(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let t = &*s.tasks;
    if !t.keeps_input() {
        return claims_no_input(t);
    }
    let t0 = wall_ms();

    // Sequential checks: HandlerStarted passes once; CancelRequested blocks HandlerStarted,
    // InputRequested and Working.
    let id_once = task_id("bar1", 1);
    t.create(
        &asking_task(&id_once, "owner-a", t0, true, None),
        ROOM,
        &|| t0,
    )
    .sctx("create id_once")?;
    ensure(
        t.update(
            &id_once,
            "owner-a",
            &TaskUpdate::HandlerStarted {
                updated_ms: t0 + 10,
            },
            &|| t0 + 10,
        )
        .sctx("first handler started")?,
        "HandlerStarted succeeds once",
    )?;
    ensure(
        !t.update(
            &id_once,
            "owner-a",
            &TaskUpdate::HandlerStarted {
                updated_ms: t0 + 15,
            },
            &|| t0 + 15,
        )
        .sctx("second handler started")?,
        "second HandlerStarted is refused",
    )?;

    let id_can = task_id("bar2", 1);
    t.create(
        &asking_task(&id_can, "owner-a", t0, true, None),
        ROOM,
        &|| t0,
    )
    .sctx("create id_can")?;
    ensure(
        t.update(&id_can, "owner-a", &TaskUpdate::CancelRequested, &|| {
            t0 + 10
        })
        .sctx("cancel")?,
        "cancel requested",
    )?;
    for blocked in [
        TaskUpdate::HandlerStarted {
            updated_ms: t0 + 20,
        },
        question_update("confirm-late", t0 + 20_000, "sources-sync", t0 + 20),
        TaskUpdate::Working {
            updated_ms: t0 + 20,
        },
    ] {
        ensure(
            !t.update(&id_can, "owner-a", &blocked, &|| t0 + 20)
                .sctx("blocked after cancel")?,
            &format!("{blocked:?} must be refused after CancelRequested"),
        )?;
    }

    // Concurrent race across two handles: HandlerStarted and CancelRequested are strictly ordered.
    let h1 = env.open(dir.path())?;
    let h2 = env.open(dir.path())?;
    for round in 0..16 {
        let id = task_id("barr", round);
        t.create(&asking_task(&id, "owner-a", t0, true, None), ROOM, &|| t0)
            .sctx("create barrier race task")?;
        let barrier = Barrier::new(2);
        let (started, cancelled) = std::thread::scope(|scope| -> Result<(bool, bool), String> {
            let a = scope.spawn(|| {
                barrier.wait();
                h1.tasks
                    .update(
                        &id,
                        "owner-a",
                        &TaskUpdate::HandlerStarted {
                            updated_ms: t0 + 20,
                        },
                        &|| t0 + 20,
                    )
                    .sctx("handler started")
            });
            let b = scope.spawn(|| {
                barrier.wait();
                h2.tasks
                    .update(&id, "owner-a", &TaskUpdate::CancelRequested, &|| t0 + 20)
                    .sctx("cancel requested")
            });
            let started = a
                .join()
                .map_err(|_| "handler thread panicked".to_owned())??;
            let cancelled = b
                .join()
                .map_err(|_| "cancel thread panicked".to_owned())??;
            Ok((started, cancelled))
        })?;
        ensure(
            cancelled,
            &format!("round {round}: CancelRequested on unfinished task must always succeed"),
        )?;
        let row = t
            .get(&id, "owner-a", &|| t0 + 30, None)
            .sctx("get barrier row")?
            .ok_or("barrier task missing")?;
        ensure(row.cancel_requested, "cancel_requested is recorded")?;
        ensure_eq(
            row.input.handler_started,
            Some(started),
            &format!("round {round}: handler_started matches whether the barrier beat cancel"),
        )?;
    }
    pass()
}

pub(super) fn answer_deadline_under_lock(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let t = &*s.tasks;
    if !t.keeps_input() {
        return claims_no_input(t);
    }
    let t0 = wall_ms();
    let deadline = t0 + 10_000;
    let id = task_id("dead", 1);
    t.create(&asking_task(&id, "owner-a", t0, true, None), ROOM, &|| t0)
        .sctx("create deadline task")?;
    ensure(
        t.update(
            &id,
            "owner-a",
            &question_update("confirm-dl", deadline, "sources-sync", t0 + 100),
            &|| t0 + 100,
        )
        .sctx("ask")?,
        "asked",
    )?;

    // Answer stamped at the deadline is refused even when the store's clock is early.
    ensure(
        !t.update(
            &id,
            "owner-a",
            &answer_update("confirm-dl", deadline, true),
            &|| t0 + 5_000,
        )
        .sctx("answer stamped at deadline")?,
        "answer stamped at or after deadline is refused",
    )?;

    // Answer stamped early is still refused once the store's clock under the lock reaches or
    // passes the deadline.
    for store_now in [deadline, deadline + 1] {
        ensure(
            !t.update(
                &id,
                "owner-a",
                &answer_update("confirm-dl", t0 + 5_000, true),
                &|| store_now,
            )
            .sctx("answer past store clock deadline")?,
            &format!("early-stamped answer must be refused when store clock is {store_now}"),
        )?;
    }
    let still_open = t
        .get(&id, "owner-a", &|| t0 + 5_000, None)
        .sctx("get still open")?
        .ok_or("deadline task missing")?;
    ensure(
        still_open
            .input
            .question
            .as_ref()
            .is_some_and(|q| !q.answered)
            && still_open.input.answer.is_none(),
        "refused late answers leave the question unanswered",
    )?;

    // One millisecond before the deadline on both clocks: accepted.
    ensure(
        t.update(
            &id,
            "owner-a",
            &answer_update("confirm-dl", deadline - 1, true),
            &|| deadline - 1,
        )
        .sctx("answer before deadline")?,
        "answer 1 ms before deadline is accepted",
    )?;
    let recorded = t
        .get(&id, "owner-a", &|| deadline - 1, None)
        .sctx("get recorded")?
        .ok_or("missing")?;
    ensure(
        recorded.input.question.as_ref().is_some_and(|q| q.answered)
            && recorded.input.answer.is_some(),
        "timely answer is recorded",
    )?;
    pass()
}
