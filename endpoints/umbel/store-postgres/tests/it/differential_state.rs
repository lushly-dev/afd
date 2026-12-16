//! The host-state differential (#4542): one seeded sequence of operations on rate limits, nonces,
//! usage, tasks and person decisions, run on the embedded backend's stores and on PostgreSQL's,
//! comparing every answer: the value, the error's kind and the order of what a listing returns.
//! Being seeded, it reaches ties, duplicates and limits nobody wrote a case for (the store
//! backends review of 2026-12-06, section 7). It needs both backends at once, so it stays outside
//! the conformance suite, which certifies one (D134).
//!
//! The default run is small; `UMBEL_DIFFERENTIAL_FULL_STATE=1` runs the long sequence, on the
//! schedule. A difference the review's section 4 already reports, until #4539 settles its row,
//! is excluded by [`KNOWN`], whose entries fail once their difference is no longer met.

use std::fmt::Debug;

use serde_json::{Map, Value, json};
use umbel_plugin_knowledge::eval::rng::Pcg32;
use umbel_store::ActorKind;
use umbel_store::memory::format_instant;
use umbel_store::state::{
    LimitStore, NewDecision, NonceStore, PageAction, PageChoice, PersonActorRef, PersonChainEntry,
    PersonDecisionFor, PersonStore, Readable, StateError, TaskAnswer, TaskInput, TaskLease,
    TaskLimits, TaskQuestion, TaskRecord, TaskRenewal, TaskStatus, TaskStore, TaskUpdate,
    UsageQuery, UsageStore,
};
use umbel_store_postgres::StateClockMode;

use crate::pair::{EmbeddedState, PgStateEnv};

const SEED: u64 = 20_261_207;
const DEFAULT_OPS: usize = 600;
const FULL_OPS: usize = 6_000;
const FULL_ENV: &str = "UMBEL_DIFFERENTIAL_FULL_STATE";
/// Prints every step whose operation's `Debug` form contains this variable's value, with both
/// answers, for reading a difference's history.
const TRACE_ENV: &str = "UMBEL_DIFFERENTIAL_TRACE";
const T0: i64 = 1_796_126_400_000;

/// A reported difference that #4539 has not settled yet: an operation with `tag` may answer
/// apart on the two backends until its row is settled, and then the entry must go. An entry whose
/// tag no operation carried, or whose operations all agreed, fails the run as stale.
pub(crate) struct Known {
    tag: &'static str,
    row: u32,
    issue: u32,
}

const KNOWN: &[Known] = &[];

/// The tag of [`eviction_probe`]'s operations. While [`KNOWN`] names it, the seeded sequence evicts
/// no task: ties are common there (finishing dead leases gives several tasks one `updated_ms`),
/// and the state a tie leaves behind differs for the rest of the run, so no single operation
/// could be excused for it. Removing the entry turns eviction on there.
const EVICTION_TIE: &str = "task-eviction-tie";

/// One backend's host-state stores.
pub(crate) struct Side<'a> {
    pub(crate) limits: &'a dyn LimitStore,
    pub(crate) nonces: &'a dyn NonceStore,
    pub(crate) usage: &'a dyn UsageStore,
    pub(crate) tasks: &'a dyn TaskStore,
    pub(crate) person: &'a dyn PersonStore,
}

/// One operation of the sequence, with everything it needs, so both backends get the same call.
#[derive(Debug, Clone)]
pub(crate) enum Op {
    Hit {
        key: String,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    },
    HitAll {
        hits: Vec<(String, i64)>,
        limit: u64,
        window_ms: i64,
    },
    BytesAdmit {
        key: String,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    },
    BytesAdd {
        key: String,
        bytes: u64,
        window_ms: i64,
        now_ms: i64,
    },
    Consume {
        key: String,
        expires_ms: i64,
        now_ms: i64,
    },
    ConsumeBefore {
        key: String,
        valid_until_ms: i64,
        keep_until_ms: i64,
        now_ms: i64,
    },
    UsageAppend {
        records: Vec<Value>,
        dropped: u64,
        now_ms: i64,
        keep_from_ms: i64,
        tags: Vec<&'static str>,
    },
    UsageList {
        query: UsageQueryArgs,
    },
    UsageCreation {
        task: String,
        principal: String,
        actor: String,
    },
    UsageDropped {
        keep_from_ms: i64,
    },
    UsagePurge {
        keep_from_ms: i64,
    },
    TaskCreate {
        record: Box<TaskRecord>,
        limits: (u64, u64),
        now_ms: i64,
    },
    TaskGet {
        id: String,
        owner: String,
        now_ms: i64,
    },
    TaskSpaceOf {
        id: String,
        owner: String,
    },
    TaskUpdate {
        id: String,
        owner: String,
        change: Box<TaskUpdate>,
        now_ms: i64,
    },
    TaskHeartbeat {
        id: String,
        owner: String,
        process: String,
        now_ms: i64,
        lease_ms: i64,
    },
    TaskPurge {
        now_ms: i64,
    },
    PersonCreate {
        decision: Box<NewDecision>,
        now_ms: i64,
    },
    PersonDecision {
        id: String,
    },
    PersonForCall {
        command: String,
        input_digest: String,
    },
    PersonPendingFor {
        subject: String,
        now_ms: i64,
    },
    PersonDecideLocal {
        id: String,
        action: PageAction,
        now_ms: i64,
    },
    /// An operation a [`Known`] entry can name by `tag`.
    Tagged {
        tag: &'static str,
        op: Box<Op>,
    },
}

/// [`UsageQuery`] without its trait objects, so an [`Op`] can be cloned and printed.
#[derive(Debug, Clone)]
pub(crate) struct UsageQueryArgs {
    own: Option<Vec<String>>,
    principal: Option<String>,
    since_ms: Option<i64>,
    until_ms: Option<i64>,
    limit: usize,
    keep_from_ms: i64,
}

impl Op {
    /// The family an operation belongs to, and any feature of its input that a [`Known`] entry
    /// can name.
    fn tags(&self) -> Vec<&'static str> {
        match self {
            Self::UsageAppend { tags, .. } => tags.clone(),
            Self::Tagged { tag, .. } => vec![*tag],
            _ => Vec::new(),
        }
    }
}

/// An answer as the comparison sees it: the value's `Debug` form, or the error's kind. An error's
/// message is the backend's own wording and is not compared.
fn seen<T: Debug>(result: Result<T, StateError>) -> String {
    match result {
        Ok(value) => format!("ok {value:?}"),
        Err(error) => format!("err {}", error_kind(&error)),
    }
}

fn error_kind(error: &StateError) -> &'static str {
    match error {
        StateError::Timeout { .. } => "Timeout",
        StateError::Unavailable { .. } => "Unavailable",
        StateError::Invalid(_) => "Invalid",
        StateError::Conflict(_) => "Conflict",
        StateError::Corrupt { .. } => "Corrupt",
        StateError::Failed { .. } => "Failed",
        _ => "Other",
    }
}

/// Run `op` on one backend and return what it answered.
pub(crate) fn apply(side: &Side<'_>, op: &Op) -> String {
    match op {
        Op::Hit {
            key,
            limit,
            window_ms,
            now_ms,
        } => seen(side.limits.hit(key, *limit, *window_ms, *now_ms)),
        Op::HitAll {
            hits,
            limit,
            window_ms,
        } => {
            let hits: Vec<(&str, i64)> = hits.iter().map(|(k, t)| (k.as_str(), *t)).collect();
            let answers: Vec<String> = side
                .limits
                .hit_all(&hits, *limit, *window_ms)
                .into_iter()
                .map(seen)
                .collect();
            format!("{answers:?}")
        }
        Op::BytesAdmit {
            key,
            limit,
            window_ms,
            now_ms,
        } => seen(side.limits.bytes_admit(key, *limit, *window_ms, *now_ms)),
        Op::BytesAdd {
            key,
            bytes,
            window_ms,
            now_ms,
        } => seen(side.limits.bytes_add(key, *bytes, *window_ms, *now_ms)),
        Op::Consume {
            key,
            expires_ms,
            now_ms,
        } => seen(side.nonces.consume(key, *expires_ms, *now_ms)),
        Op::ConsumeBefore {
            key,
            valid_until_ms,
            keep_until_ms,
            now_ms,
        } => seen(
            side.nonces
                .consume_before(key, *valid_until_ms, *keep_until_ms, *now_ms),
        ),
        Op::UsageAppend {
            records,
            dropped,
            now_ms,
            keep_from_ms,
            ..
        } => seen(side.usage.append(records, *dropped, *now_ms, *keep_from_ms)),
        Op::UsageList { query } => {
            let result = side.usage.list(&UsageQuery {
                readable: query.own.clone().map_or(Readable::All, Readable::Own),
                principal: query.principal.clone(),
                since_ms: query.since_ms,
                until_ms: query.until_ms,
                before: None,
                limit: query.limit,
                keep_from_ms: query.keep_from_ms,
            });
            // The rows in order, by their own content: a row's sequence number is the backend's
            // cursor, compared only through the order it gives.
            seen(result.map(|page| {
                let rows: Vec<String> = page.rows.iter().map(|(_, row)| row.to_string()).collect();
                (rows, page.more)
            }))
        }
        Op::UsageCreation {
            task,
            principal,
            actor,
        } => seen(side.usage.creation(task, principal, actor)),
        Op::UsageDropped { keep_from_ms } => seen(side.usage.dropped(*keep_from_ms)),
        Op::UsagePurge { keep_from_ms } => seen(side.usage.purge(*keep_from_ms)),
        Op::TaskCreate {
            record,
            limits,
            now_ms,
        } => {
            let limits = TaskLimits {
                max_per_owner: limits.0,
                max_total: limits.1,
            };
            seen(side.tasks.create(record, limits, &|| *now_ms))
        }
        Op::TaskGet { id, owner, now_ms } => seen(side.tasks.get(id, owner, &|| *now_ms, None)),
        Op::Tagged { op, .. } => apply(side, op),
        Op::TaskSpaceOf { id, owner } => seen(side.tasks.space_of(id, owner)),
        Op::TaskUpdate {
            id,
            owner,
            change,
            now_ms,
        } => seen(side.tasks.update(id, owner, change, &|| *now_ms)),
        Op::TaskHeartbeat {
            id,
            owner,
            process,
            now_ms,
            lease_ms,
        } => seen(side.tasks.heartbeat(
            id,
            owner,
            process,
            *now_ms,
            TaskRenewal {
                lease_ms: *lease_ms,
                below_ms: *lease_ms / 2,
            },
        )),
        Op::TaskPurge { now_ms } => seen(side.tasks.purge_expired(*now_ms)),
        Op::PersonCreate { decision, now_ms } => seen(side.person.create(decision, *now_ms)),
        Op::PersonDecision { id } => seen(side.person.decision(id)),
        Op::PersonForCall {
            command,
            input_digest,
        } => seen(side.person.for_call(command, input_digest)),
        Op::PersonPendingFor { subject, now_ms } => {
            seen(side.person.pending_for("corp", subject, *now_ms))
        }
        Op::PersonDecideLocal { id, action, now_ms } => seen(side.person.decide_local(
            id,
            &PageChoice {
                page: 0,
                action: *action,
                checked: Vec::new(),
                hash: "sha256:not-rendered".to_owned(),
                max_age_ms: 60_000,
            },
            *now_ms,
        )),
    }
}

fn task_id(n: u32) -> String {
    format!("{:a<26}", format!("t{n}"))
}

fn task_record(id: &str, owner: &str, mutation: bool, now_ms: i64, lease_ms: i64) -> TaskRecord {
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
        created_ms: now_ms,
        updated_ms: now_ms,
        ttl_ms: 600_000,
        expires_ms: now_ms + 600_000,
        poll_interval_ms: 1_000,
        cancel_requested: false,
        lease: Some(TaskLease {
            process: "runner-a".to_owned(),
            until_ms: now_ms + lease_ms,
        }),
        result: None,
        error: None,
        input: TaskInput::default(),
    }
}

fn decision(id: &str, subject: &str, command: &str, now_ms: i64, ttl_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Agent,
                id: Some("corp/bot".to_owned()),
                on_behalf_of: Some(format!("corp/{subject}")),
            },
            client_id: Some("cli-1".to_owned()),
            issuer: Some("issuer".to_owned()),
            namespace: "corp".to_owned(),
            subject: subject.to_owned(),
        },
        command: command.to_owned(),
        input_digest: format!("sha256:{command}"),
        properties: Map::new(),
        spaces: vec!["main".to_owned()],
        chain: vec![PersonChainEntry {
            kind: ActorKind::Service,
            id: "corp/gw".to_owned(),
        }],
        trace_id: Some(format!("tr-{id}")),
        created_ms: now_ms,
        expires_ms: now_ms + ttl_ms,
        binding: None,
    }
}

const PRINCIPALS: [&str; 3] = ["human:ada", "human:ben", "agent:corp/bot"];
const OWNERS: [&str; 3] = ["owner-a", "owner-b", "owner-c"];
const SUBJECTS: [&str; 2] = ["ada", "ben"];
const COMMANDS: [&str; 2] = ["doc-delete", "space-retire"];

/// The seeded sequence: `count` operations over small pools of keys, ids and owners, so they meet
/// each other's state, at a clock that moves by up to two seconds a step and sometimes not at all.
pub(crate) fn generate(seed: u64, count: usize) -> Vec<Op> {
    let mut rng = Pcg32::new(seed, 7);
    let mut now = T0;
    let mut ops = Vec::with_capacity(count);
    let mut usage_n = 0u32;
    let mut task_n = 0u32;
    let mut decision_n = 0u32;
    let mut sent: Vec<Value> = Vec::new();
    let evicting = !KNOWN.iter().any(|k| k.tag == EVICTION_TIE);
    for _ in 0..count {
        if !rng.percent(15) {
            now += i64::from(rng.below(2_000));
        }
        let window_ms = i64::from(*rng.pick(&[1_000u32, 5_000, 30_000]));
        let op = match rng.below(22) {
            0 | 1 => Op::Hit {
                key: format!("k{}", rng.below(4)),
                limit: u64::from(rng.between(1, 4)),
                window_ms,
                now_ms: now,
            },
            2 => Op::HitAll {
                hits: (0..rng.between(1, 4))
                    .map(|i| (format!("k{}", rng.below(4)), now + i64::from(i) * 10))
                    .collect(),
                limit: u64::from(rng.between(1, 4)),
                window_ms,
            },
            3 => Op::BytesAdmit {
                key: format!("b{}", rng.below(3)),
                limit: u64::from(rng.between(100, 2_000)),
                window_ms,
                now_ms: now,
            },
            4 => Op::BytesAdd {
                key: format!("b{}", rng.below(3)),
                bytes: u64::from(rng.below(700)),
                window_ms,
                now_ms: now,
            },
            5 | 6 => Op::Consume {
                key: format!("afd:n-{}", rng.below(12)),
                expires_ms: now + i64::from(rng.below(20_000)) - 2_000,
                now_ms: now,
            },
            7 => {
                let valid = now + i64::from(rng.below(10_000)) - 3_000;
                Op::ConsumeBefore {
                    key: format!("afd:n-{}", rng.below(12)),
                    valid_until_ms: valid,
                    keep_until_ms: valid + i64::from(rng.below(30_000)),
                    now_ms: now,
                }
            }
            8 if usage_n > 0 => {
                // One record sent again as it was first sent. While KNOWN names row 10 it goes
                // alone, so the state that follows is the same whichever way a backend answers
                // (embedded fails the batch, PostgreSQL skips the record); without the entry it
                // goes with a new record, which only a skip keeps.
                let mut records = vec![sent[rng.index(sent.len())].clone()];
                if !KNOWN.iter().any(|k| k.tag == "usage-duplicate-id") {
                    usage_n += 1;
                    let principal = *rng.pick(&PRINCIPALS);
                    let fresh = json!({
                        "id": format!("u-{usage_n}"),
                        "at": format_instant(now),
                        "principal": principal,
                        "actor": principal,
                        "method": "tools/call",
                        "task": "task-0",
                        "command": "sources-sync",
                        "space": "main",
                        "outcome": "ok",
                    });
                    sent.push(fresh.clone());
                    records.push(fresh);
                }
                Op::UsageAppend {
                    records,
                    dropped: 0,
                    now_ms: now,
                    keep_from_ms: now - 86_400_000,
                    tags: vec!["usage-duplicate-id"],
                }
            }
            8 | 9 => {
                let records: Vec<Value> = (0..rng.between(1, 4))
                    .map(|_| {
                        usage_n += 1;
                        let principal = *rng.pick(&PRINCIPALS);
                        json!({
                            "id": format!("u-{usage_n}"),
                            "at": format_instant(now - i64::from(rng.below(3_600_000))),
                            "principal": principal,
                            "actor": principal,
                            "method": "tools/call",
                            "task": format!("task-{}", rng.below(5)),
                            "command": "sources-sync",
                            "space": "main",
                            "outcome": "ok",
                        })
                    })
                    .collect();
                sent.extend(records.iter().cloned());
                Op::UsageAppend {
                    records,
                    dropped: u64::from(rng.below(3)),
                    now_ms: now,
                    keep_from_ms: now - 86_400_000,
                    tags: Vec::new(),
                }
            }
            10 => Op::UsageList {
                query: UsageQueryArgs {
                    own: rng
                        .percent(50)
                        .then(|| vec![(*rng.pick(&PRINCIPALS)).to_owned()]),
                    principal: rng.percent(30).then(|| (*rng.pick(&PRINCIPALS)).to_owned()),
                    since_ms: rng
                        .percent(30)
                        .then(|| now - i64::from(rng.below(3_600_000))),
                    until_ms: rng.percent(20).then_some(now),
                    limit: rng.index(6) + 1,
                    keep_from_ms: now - 86_400_000,
                },
            },
            11 => Op::UsageCreation {
                task: format!("task-{}", rng.below(5)),
                principal: (*rng.pick(&PRINCIPALS)).to_owned(),
                actor: (*rng.pick(&PRINCIPALS)).to_owned(),
            },
            12 => {
                if rng.percent(50) {
                    Op::UsageDropped {
                        keep_from_ms: now - 86_400_000,
                    }
                } else {
                    Op::UsagePurge {
                        keep_from_ms: now - i64::from(rng.below(3_600_000)),
                    }
                }
            }
            13 | 14 => {
                task_n += 1;
                let owner = *rng.pick(&OWNERS);
                let mut record = task_record(
                    &task_id(task_n),
                    owner,
                    rng.percent(50),
                    now,
                    i64::from(rng.between(2_000, 20_000)),
                );
                if rng.percent(50) {
                    record.input = TaskInput {
                        handler_started: Some(false),
                        snapshot: Some(json!({ "space": "main", "task": record.id })),
                        ..TaskInput::default()
                    };
                }
                Op::TaskCreate {
                    record: Box::new(record),
                    // See EVICTION_TIE: at either limit the oldest finished task goes, and a tie
                    // there is row 7's.
                    limits: if evicting {
                        (u64::from(rng.between(2, 6)), u64::from(rng.between(6, 15)))
                    } else {
                        (100_000, 100_000)
                    },
                    now_ms: now,
                }
            }
            15 => Op::TaskGet {
                id: task_id(rng.between(1, task_n.max(1) + 1)),
                owner: (*rng.pick(&OWNERS)).to_owned(),
                now_ms: now,
            },
            16 => Op::TaskSpaceOf {
                id: task_id(rng.between(1, task_n.max(1) + 1)),
                owner: (*rng.pick(&OWNERS)).to_owned(),
            },
            17 => {
                let change = match rng.below(9) {
                    0 => TaskUpdate::Progress {
                        message: Some(format!("step {}", rng.below(9))),
                        names: rng
                            .percent(40)
                            .then(|| (*rng.pick(&["sources-sync", "other-cmd"])).to_owned()),
                        updated_ms: now,
                    },
                    1 => TaskUpdate::CancelRequested,
                    2 => TaskUpdate::Completed {
                        result: json!({ "content": [], "isError": false }),
                        mutation_result: json!({ "content": [], "isError": false, "kept": "m" }),
                        unstarted_result: json!({ "content": [], "isError": false, "kept": "u" }),
                        approval_refusal: rng.percent(30),
                        updated_ms: now,
                        ttl_ms: rng.percent(50).then_some(60_000),
                    },
                    3 => TaskUpdate::Failed {
                        error: json!({ "code": "E", "message": "failed" }),
                        updated_ms: now,
                        ttl_ms: None,
                    },
                    4 => TaskUpdate::Cancelled {
                        updated_ms: now,
                        ttl_ms: None,
                    },
                    5 => TaskUpdate::InputRequested {
                        question: TaskQuestion {
                            key: format!("confirm-{}", rng.below(2)),
                            expires_ms: now + i64::from(rng.between(1_000, 15_000)),
                            answered: false,
                            body: json!({ "request": { "step": rng.below(4) } }),
                        },
                        status_message: Some(
                            "Waiting for confirmation of 'sources-sync'".to_owned(),
                        ),
                        names: Some((*rng.pick(&["sources-sync", "other-cmd"])).to_owned()),
                        updated_ms: now,
                    },
                    6 => TaskUpdate::InputAnswered {
                        answer: TaskAnswer {
                            key: format!("confirm-{}", rng.below(2)),
                            at_ms: now + if rng.percent(25) { 20_000 } else { 0 },
                            response: json!({ "action": "accept", "confirm": rng.percent(50) }),
                        },
                    },
                    7 => TaskUpdate::Working { updated_ms: now },
                    _ => TaskUpdate::HandlerStarted { updated_ms: now },
                };
                Op::TaskUpdate {
                    id: task_id(rng.between(1, task_n.max(1) + 1)),
                    owner: (*rng.pick(&OWNERS)).to_owned(),
                    change: Box::new(change),
                    now_ms: now,
                }
            }
            18 => Op::TaskHeartbeat {
                id: task_id(rng.between(1, task_n.max(1) + 1)),
                owner: (*rng.pick(&OWNERS)).to_owned(),
                process: (*rng.pick(&["runner-a", "runner-b"])).to_owned(),
                now_ms: now,
                lease_ms: i64::from(rng.between(2_000, 20_000)),
            },
            19 => Op::TaskPurge { now_ms: now },
            20 => {
                decision_n += 1;
                Op::PersonCreate {
                    decision: Box::new(decision(
                        &format!("dec-{decision_n}"),
                        rng.pick(&SUBJECTS),
                        rng.pick(&COMMANDS),
                        now,
                        i64::from(rng.between(1_000, 60_000)),
                    )),
                    now_ms: now,
                }
            }
            _ => match rng.below(4) {
                0 => Op::PersonDecision {
                    id: format!("dec-{}", rng.between(1, decision_n.max(1) + 1)),
                },
                1 => {
                    let command = *rng.pick(&COMMANDS);
                    Op::PersonForCall {
                        command: command.to_owned(),
                        input_digest: format!("sha256:{command}"),
                    }
                }
                2 => Op::PersonPendingFor {
                    subject: (*rng.pick(&SUBJECTS)).to_owned(),
                    now_ms: now,
                },
                _ => Op::PersonDecideLocal {
                    id: format!("dec-{}", rng.between(1, decision_n.max(1) + 1)),
                    action: *rng.pick(&[PageAction::Approve, PageAction::Decline]),
                    now_ms: now,
                },
            },
        };
        ops.push(op);
    }
    ops
}

/// Tasks that finished in one millisecond, at their owner's limit, so the next one evicts one of
/// them: the least task id (section 4 row 7, settled by #4539). Six owners with ten each, so a
/// backend breaking the tie any other way is all but certain to be caught. Every operation is
/// tagged [`EVICTION_TIE`].
fn eviction_probe(now: i64) -> Vec<Op> {
    const TIED: u32 = 10;
    let mut ops = Vec::new();
    for round in 0..6u32 {
        let owner = format!("probe-{round}");
        let id = |i: u32| task_id(100_000 + round * 100 + i);
        for i in 0..TIED {
            ops.push(Op::TaskCreate {
                record: Box::new(task_record(&id(i), &owner, false, now, 10_000)),
                limits: (100_000, 100_000),
                now_ms: now,
            });
            ops.push(Op::TaskUpdate {
                id: id(i),
                owner: owner.clone(),
                change: Box::new(TaskUpdate::Failed {
                    error: json!({ "code": "E", "message": "failed" }),
                    updated_ms: now,
                    ttl_ms: None,
                }),
                now_ms: now,
            });
        }
        ops.push(Op::TaskCreate {
            record: Box::new(task_record(&id(TIED), &owner, false, now, 10_000)),
            limits: (u64::from(TIED), 100_000),
            now_ms: now,
        });
        for i in 0..TIED {
            ops.push(Op::TaskGet {
                id: id(i),
                owner: owner.clone(),
                now_ms: now,
            });
        }
    }
    ops.into_iter()
        .map(|op| Op::Tagged {
            tag: EVICTION_TIE,
            op: Box::new(op),
        })
        .collect()
}

/// The seeded sequence of `count` operations, then [`eviction_probe`].
fn sequence(seed: u64, count: usize) -> Vec<Op> {
    let mut ops = generate(seed, count);
    // Past any time the sequence reached, which moves by under two seconds a step.
    ops.extend(eviction_probe(T0 + 2_000 * count as i64 + 1));
    ops
}

/// One step at which the backends answered apart.
#[derive(Debug)]
pub(crate) struct Difference {
    pub(crate) step: usize,
    pub(crate) op: String,
    pub(crate) embedded: String,
    pub(crate) postgres: String,
    pub(crate) known: Option<&'static str>,
}

/// Run `ops` on both sides in order and return every step whose answers differ, with the
/// [`Known`] tag that excuses it, if any, and the problems with `known` itself: an entry no
/// operation carried, or whose operations all agreed.
pub(crate) fn run(
    ops: &[Op],
    embedded: &Side<'_>,
    postgres: &Side<'_>,
    known: &[Known],
) -> (Vec<Difference>, Vec<String>) {
    let mut differences = Vec::new();
    let mut carried = vec![false; known.len()];
    let mut met = vec![false; known.len()];
    for (step, op) in ops.iter().enumerate() {
        let tags = op.tags();
        let excused = known
            .iter()
            .enumerate()
            .filter(|(_, k)| tags.contains(&k.tag))
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        for &i in &excused {
            carried[i] = true;
        }
        let e = apply(embedded, op);
        let p = apply(postgres, op);
        if let Ok(filter) = std::env::var(TRACE_ENV)
            && format!("{op:?}").contains(&filter)
        {
            println!("step {step}: {op:?}\n  embedded: {e}\n  postgres: {p}");
        }
        if e != p {
            for &i in &excused {
                met[i] = true;
            }
            differences.push(Difference {
                step,
                op: format!("{op:?}"),
                embedded: e,
                postgres: p,
                known: excused.first().map(|&i| known[i].tag),
            });
        }
    }
    let mut stale = Vec::new();
    for (i, k) in known.iter().enumerate() {
        if !carried[i] {
            stale.push(format!(
                "KNOWN's `{}` (section 4 row {}, #{}): no operation carried it",
                k.tag, k.row, k.issue
            ));
        } else if !met[i] {
            stale.push(format!(
                "KNOWN's `{}` (section 4 row {}, #{}): the backends now agree; remove the entry",
                k.tag, k.row, k.issue
            ));
        }
    }
    (differences, stale)
}

fn report(differences: &[Difference]) -> String {
    differences
        .iter()
        .take(20)
        .map(|d| {
            format!(
                "step {}: {}\n  embedded: {}\n  postgres: {}",
                d.step, d.op, d.embedded, d.postgres
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn embedded_side(state: &EmbeddedState) -> Side<'_> {
    Side {
        limits: &state.limits,
        nonces: &state.nonces,
        usage: &state.usage,
        tasks: &state.tasks,
        person: &state.person,
    }
}

fn postgres_side(env: &PgStateEnv) -> Side<'_> {
    Side {
        limits: env.stores.limits.as_ref(),
        nonces: env.stores.nonces.as_ref(),
        usage: env.stores.usage.as_ref(),
        tasks: env.stores.tasks.as_ref(),
        person: env.stores.person.as_ref(),
    }
}

#[test]
fn host_state_answers_match_embedded_on_a_seeded_sequence() {
    let full = std::env::var(FULL_ENV).is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let ops = sequence(SEED, if full { FULL_OPS } else { DEFAULT_OPS });
    let dir = tempfile::tempdir().unwrap();
    let embedded = EmbeddedState::open(dir.path());
    let pg = PgStateEnv::start(StateClockMode::Caller);
    let (differences, stale) = run(&ops, &embedded_side(&embedded), &postgres_side(&pg), KNOWN);
    let unexcused: Vec<Difference> = differences
        .into_iter()
        .filter(|d| d.known.is_none())
        .collect();
    assert!(stale.is_empty(), "{}", stale.join("\n"));
    assert!(
        unexcused.is_empty(),
        "{} of {} steps answered apart (seed {SEED}); the first:\n{}",
        unexcused.len(),
        ops.len(),
        report(&unexcused)
    );
}

/// A limit store that refuses one key's first hit wrongly: what a backend's drift looks like.
struct DriftedLimits<'a>(&'a dyn LimitStore);

impl LimitStore for DriftedLimits<'_> {
    fn hit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> umbel_store::state::StateResult<umbel_store::state::Admission> {
        let admission = self.0.hit(key, limit, window_ms, now_ms)?;
        Ok(if key == "k1" && limit == 1 {
            umbel_store::state::Admission::Refused { retry_after_ms: 1 }
        } else {
            admission
        })
    }

    fn bytes_admit(
        &self,
        key: &str,
        limit: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> umbel_store::state::StateResult<umbel_store::state::Admission> {
        self.0.bytes_admit(key, limit, window_ms, now_ms)
    }

    fn bytes_add(
        &self,
        key: &str,
        bytes: u64,
        window_ms: i64,
        now_ms: i64,
    ) -> umbel_store::state::StateResult<()> {
        self.0.bytes_add(key, bytes, window_ms, now_ms)
    }
}

/// The differential's own fixture, on two embedded sides so it needs no cluster: identical
/// backends agree, a drifted one is caught, and a [`Known`] entry that excuses nothing is stale.
#[test]
fn the_host_state_differential_catches_a_drifted_backend() {
    let ops = generate(SEED, 300);
    let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (left, right) = (EmbeddedState::open(a.path()), EmbeddedState::open(b.path()));
    let (differences, stale) = run(&ops, &embedded_side(&left), &embedded_side(&right), &[]);
    assert!(differences.is_empty(), "{}", report(&differences));
    assert!(stale.is_empty());

    let (c, d) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let (left, right) = (EmbeddedState::open(c.path()), EmbeddedState::open(d.path()));
    let drifted = DriftedLimits(&right.limits);
    let mut drifted_side = embedded_side(&right);
    drifted_side.limits = &drifted;
    let unused = [Known {
        tag: "no-such-feature",
        row: 0,
        issue: 4539,
    }];
    let (differences, stale) = run(&ops, &embedded_side(&left), &drifted_side, &unused);
    assert!(
        !differences.is_empty(),
        "the drifted limit store was not caught"
    );
    assert_eq!(stale.len(), 1, "{stale:?}");
}
