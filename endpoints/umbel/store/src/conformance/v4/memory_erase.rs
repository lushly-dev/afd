//! Group `memory_erase` (phase 5 sections 8.4 and 8.5 at the store, phase 6 section 3.3):
//! `erase_targets` selects by owner through equivalents whatever the access set; the erase runs
//! only for the plan presented; an erase request holds only the plan's hash, is taken once and
//! expires; a dry run is its eraser's and is used once; the erasure outbox lists each erasure for
//! every instance, each instance's progress its own; and an erasure stopped once its keys are
//! destroyed is in the outbox, once, at the first read, before any writer rolls it forward,
//! while one stopped before them is in it exactly when its records are gone; for a forget and an
//! erase alike. A list pages past a stopped erasure without hiding older records and leaves
//! forgotten records uncounted.

use super::super::{CaseResult, Ctx, Env, Fresh, ensure, ensure_eq, pass, reader, samples, skip};
use super::{CRASH_BEFORE_KEYS, CRASH_FORGET_KEYS, ENV_CRASH_AT, KIND_ERASE, KIND_FORGET, Running};
use crate::StoreError;
use crate::memory::{
    AsOf, Erase, EraseDryRun, EraseOutcome, EraseRequest, Forget, ForgetSelector, MemoryStore,
    ReadFlags, erase_plan,
};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    (
        "targets_are_the_owners_records_whatever_their_access",
        targets,
    ),
    ("the_erase_runs_only_for_its_plan", plan_only),
    (
        "a_request_is_taken_once_and_changed_records_void_it",
        requests,
    ),
    ("a_request_expires_and_a_void_removes_it", expiry),
    ("a_dry_run_is_its_erasers_and_is_used_once", dry_runs),
    (
        "the_outbox_lists_each_erasure_and_progress_is_each_instances",
        outbox,
    ),
    (
        "an_erasure_stopped_at_its_keys_is_in_the_outbox_at_the_first_read",
        rolled_forward,
    ),
    (
        "an_erasure_stopped_before_its_keys_is_in_the_outbox_only_if_gone",
        before_keys,
    ),
    (
        "list_pages_past_stopped_erasures",
        list_pages_past_stopped_erasures,
    ),
];

const BO: &str = "human:corp/bo";
const LEGACY: &str = "human:bo";
const CY: &str = "human:corp/cy";
const T0: i64 = samples::MEMORY_AT;
const REQUEST_ID: &str = "x-0123456789abcdef0123";

fn owners() -> Vec<String> {
    vec![BO.to_owned(), LEGACY.to_owned()]
}

/// Bo's shared, bo's private, the legacy principal's private, and cy's records: 1, 2, 3 and 4.
/// A store and its memory.
type Seeded = (Fresh, std::sync::Arc<dyn MemoryStore>);

fn seeded(env: &Env<'_>) -> Result<Option<Seeded>, String> {
    let f = env.fresh()?;
    let Some(m) = f.stores.memory.clone() else {
        return Ok(None);
    };
    for entry in [
        samples::memory_entry(1, BO, &["space"], "shared", "bo shared"),
        samples::memory_entry(2, BO, &["principal:human:corp/bo"], "private", "bo private"),
        samples::memory_entry(3, LEGACY, &["principal:human:bo"], "legacy", "bo legacy"),
        samples::memory_entry(4, CY, &["space"], "cy", "cy's own"),
    ] {
        m.write(samples::memory_batch(T0, vec![entry]))
            .ctx("write")?;
    }
    Ok(Some((f, m)))
}

fn erase(plan: &str, request: Option<&str>) -> Erase {
    Erase {
        owners: owners(),
        ids: None,
        plan: plan.to_owned(),
        request: request.map(str::to_owned),
        at: T0 + 1,
        trace_id: Some("t-erase".to_owned()),
    }
}

fn request(plan: &str, expires_at: i64) -> EraseRequest {
    EraseRequest {
        id: REQUEST_ID.to_owned(),
        target: BO.to_owned(),
        plan: plan.to_owned(),
        first: "human:corp/ada".to_owned(),
        at: T0,
        expires_at,
    }
}

fn the_plan(m: &dyn MemoryStore) -> Result<String, String> {
    Ok(erase_plan(
        &m.erase_targets(&owners(), None).ctx("erase_targets")?,
    ))
}

macro_rules! seeded_or_skip {
    ($env:expr) => {
        match seeded($env)? {
            Some(found) => found,
            None => return skip("the backend's stores carry no memory store"),
        }
    };
}

fn targets(env: &Env<'_>) -> CaseResult {
    let (_f, m) = seeded_or_skip!(env);
    let found = m.erase_targets(&owners(), None).ctx("erase_targets")?;
    ensure_eq(
        found.iter().map(|t| t.id.clone()).collect::<Vec<_>>(),
        (1..=3).map(samples::memory_id).collect::<Vec<_>>(),
        "the owner's records through its equivalent, whatever their access",
    )?;
    ensure(
        found.iter().all(|t| t.record_version == 1),
        "each at its version",
    )?;
    let named = vec![samples::memory_id(2), samples::memory_id(4)];
    let some = m.erase_targets(&owners(), Some(&named)).ctx("narrowed")?;
    ensure_eq(
        some.iter().map(|t| t.id.clone()).collect::<Vec<_>>(),
        vec![samples::memory_id(2)],
        "narrowed by ids, another owner's id left out",
    )?;
    ensure_eq(
        m.erase_targets(&[BO.to_owned()], None)
            .ctx("one principal")?
            .len(),
        2,
        "without the equivalent, the legacy principal's record is not reached",
    )?;
    pass()
}

fn plan_only(env: &Env<'_>) -> CaseResult {
    let (_f, m) = seeded_or_skip!(env);
    let plan = the_plan(&*m)?;
    let other = erase_plan(&m.erase_targets(&[BO.to_owned()], None).ctx("targets")?);
    ensure_eq(
        m.erase(erase(&other, None)).ctx("another plan")?,
        EraseOutcome::PlanStale,
        "another plan erases nothing",
    )?;
    ensure_eq(
        m.erase_targets(&owners(), None).ctx("targets")?.len(),
        3,
        "nothing erased",
    )?;
    match m.erase(erase(&plan, None)).ctx("erase")? {
        EraseOutcome::Erased(receipt) => ensure_eq(receipt.erased, 3, "erased")?,
        other => return Err(format!("the plan's erase answered {other:?}")),
    }
    ensure(
        m.erase_targets(&owners(), None).ctx("targets")?.is_empty(),
        "nothing of the owner's is left",
    )?;
    let cy = reader(&["principal:human:corp/cy", "space"]);
    let at = T0 + 2;
    ensure(
        m.get(&samples::memory_id(4), AsOf::at(at), ReadFlags::at(at), &cy)
            .ctx("get")?
            .is_some(),
        "another owner's record stays",
    )?;
    let keys = m.key_status().ctx("key_status")?;
    ensure_eq(
        (keys.destroyed, keys.unsettled),
        (3, 0),
        "keys destroyed and settled",
    )?;
    ensure_eq(
        m.erase(erase(&plan, None)).ctx("again")?,
        EraseOutcome::PlanStale,
        "the plan presented again names nothing",
    )?;
    pass()
}

fn requests(env: &Env<'_>) -> CaseResult {
    let (_f, m) = seeded_or_skip!(env);
    let plan = the_plan(&*m)?;
    m.erase_request_create(request(&plan, T0 + 600_000), T0)
        .ctx("create")?;
    ensure(
        m.erase_request_create(request(&plan, T0 + 600_000), T0)
            .is_err(),
        "a request id is used once",
    )?;
    ensure_eq(
        m.erase_request(REQUEST_ID, T0 + 1).ctx("read")?,
        Some(request(&plan, T0 + 600_000)),
        "the request holds its plan and nothing else",
    )?;
    let other = erase_plan(&m.erase_targets(&[BO.to_owned()], None).ctx("targets")?);
    ensure_eq(
        m.erase(erase(&other, Some(REQUEST_ID)))
            .ctx("another plan")?,
        EraseOutcome::PlanStale,
        "another plan presented",
    )?;
    ensure(
        m.erase_request(REQUEST_ID, T0 + 1).ctx("read")?.is_some(),
        "another plan leaves the request as it was",
    )?;
    ensure(
        matches!(
            m.erase(erase(&plan, Some(REQUEST_ID))).ctx("erase")?,
            EraseOutcome::Erased(_)
        ),
        "the request's plan erases",
    )?;
    ensure_eq(
        m.erase_request(REQUEST_ID, T0 + 2).ctx("read")?,
        None,
        "taken",
    )?;
    ensure_eq(
        m.erase(erase(&plan, Some(REQUEST_ID))).ctx("again")?,
        EraseOutcome::RequestGone,
        "the request runs once",
    )?;
    // A record of the owner's written after the plan voids a request in the erase's own
    // transaction.
    let (_g, m) = seeded_or_skip!(env);
    let plan = the_plan(&*m)?;
    m.erase_request_create(request(&plan, T0 + 600_000), T0)
        .ctx("create")?;
    m.write(samples::memory_batch(
        T0,
        vec![samples::memory_entry(5, BO, &["space"], "new", "bo new")],
    ))
    .ctx("write")?;
    ensure_eq(
        m.erase(erase(&plan, Some(REQUEST_ID))).ctx("erase")?,
        EraseOutcome::PlanStale,
        "a changed set is stale",
    )?;
    ensure_eq(
        m.erase_request(REQUEST_ID, T0 + 1).ctx("read")?,
        None,
        "and voided",
    )?;
    ensure_eq(
        m.erase_targets(&owners(), None).ctx("targets")?.len(),
        4,
        "nothing erased",
    )?;
    pass()
}

fn expiry(env: &Env<'_>) -> CaseResult {
    let (_f, m) = seeded_or_skip!(env);
    let plan = the_plan(&*m)?;
    m.erase_request_create(request(&plan, T0 + 600_000), T0)
        .ctx("create")?;
    ensure(
        m.erase_request(REQUEST_ID, T0 + 599_999)
            .ctx("read")?
            .is_some(),
        "live before its expiry",
    )?;
    ensure_eq(
        m.erase_request(REQUEST_ID, T0 + 600_000).ctx("read")?,
        None,
        "gone at it",
    )?;
    let mut late = erase(&plan, Some(REQUEST_ID));
    late.at = T0 + 600_000;
    ensure_eq(
        m.erase(late).ctx("late erase")?,
        EraseOutcome::RequestGone,
        "an expired request",
    )?;
    ensure_eq(
        m.erase_targets(&owners(), None).ctx("targets")?.len(),
        3,
        "nothing erased",
    )?;
    m.erase_request_create(request(&plan, T0 + 1_200_000), T0 + 600_000)
        .ctx("create again")?;
    ensure(
        m.erase_request_void(REQUEST_ID).ctx("void")?,
        "a void removes it",
    )?;
    ensure(!m.erase_request_void(REQUEST_ID).ctx("void")?, "once")?;
    pass()
}

fn dry_runs(env: &Env<'_>) -> CaseResult {
    let (_f, m) = seeded_or_skip!(env);
    let plan = the_plan(&*m)?;
    let run = |at: i64| EraseDryRun {
        eraser: CY.to_owned(),
        target: BO.to_owned(),
        plan: plan.clone(),
        at,
        expires_at: at + 600_000,
    };
    m.erase_dry_run_record(run(T0)).ctx("record")?;
    let has = |eraser: &str, target: &str, plan: &str, at: i64, take: bool| {
        m.erase_dry_run(eraser, target, plan, at, take)
            .ctx("dry run")
    };
    ensure(
        !has("human:corp/ada", BO, &plan, T0 + 1, false)?,
        "another eraser has none",
    )?;
    ensure(
        !has(CY, CY, &plan, T0 + 1, false)?,
        "another target has none",
    )?;
    ensure(
        !has(CY, BO, &erase_plan(&[]), T0 + 1, false)?,
        "another plan has none",
    )?;
    ensure(has(CY, BO, &plan, T0 + 1, false)?, "looked at, it stays")?;
    ensure(has(CY, BO, &plan, T0 + 1, true)?, "taken")?;
    ensure(!has(CY, BO, &plan, T0 + 1, true)?, "taken once")?;
    m.erase_dry_run_record(run(T0)).ctx("record again")?;
    ensure(!has(CY, BO, &plan, T0 + 600_000, false)?, "expired")?;
    pass()
}

fn forget_one(m: &dyn MemoryStore, owner: &str, n: u64) -> Result<(), String> {
    let receipt = m
        .forget(Forget {
            owner: owner.to_owned(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(vec![samples::memory_id(n)]),
            at: T0 + 5,
            trace_id: Some("t-forget".to_owned()),
        })
        .ctx("forget")?;
    ensure_eq(receipt.erased, 1, "forgotten")
}

fn ids_of(notices: &[crate::outbox::ErasureNotice]) -> Vec<String> {
    notices.iter().flat_map(|n| n.ids.clone()).collect()
}

fn outbox(env: &Env<'_>) -> CaseResult {
    let (_f, m) = seeded_or_skip!(env);
    ensure(
        m.erasures_after("knowledge", 100)
            .ctx("the outbox")?
            .is_empty(),
        "nothing erased yet",
    )?;
    forget_one(&*m, CY, 4)?;
    let plan = the_plan(&*m)?;
    let mut by_erase = erase(&plan, None);
    by_erase.at = T0 + 9;
    ensure(
        matches!(m.erase(by_erase).ctx("erase")?, EraseOutcome::Erased(_)),
        "the erase",
    )?;
    let notices = m.erasures_after("knowledge", 100).ctx("the outbox")?;
    ensure_eq(
        ids_of(&notices),
        [4, 1, 2, 3]
            .iter()
            .map(|n| samples::memory_id(*n))
            .collect::<Vec<_>>(),
        "a forget's and an erase's ids, each erasure's sorted",
    )?;
    ensure_eq(
        notices.iter().map(|n| n.at).collect::<Vec<_>>(),
        vec![T0 + 5; 1]
            .into_iter()
            .chain(std::iter::repeat_n(T0 + 9, notices.len() - 1))
            .collect::<Vec<_>>(),
        "each at its erasure's time",
    )?;
    ensure(notices.windows(2).all(|w| w[0].seq < w[1].seq), "in order")?;
    let first = notices.first().ok_or("no notice")?.seq;
    m.erasure_swept("knowledge", first).ctx("swept")?;
    ensure_eq(
        ids_of(&m.erasures_after("knowledge", 100).ctx("after the sweep")?),
        (1..=3).map(samples::memory_id).collect::<Vec<_>>(),
        "an instance's progress",
    )?;
    let last = notices.last().ok_or("no notice")?.seq;
    m.erasure_swept("knowledge", last).ctx("swept")?;
    m.erasure_swept("knowledge", first)
        .ctx("a late, smaller record")?;
    ensure(
        m.erasures_after("knowledge", 100)
            .ctx("the outbox")?
            .is_empty(),
        "progress never moves back",
    )?;
    for instance in ["notes", "returning"] {
        ensure_eq(
            ids_of(&m.erasures_after(instance, 100).ctx("the outbox")?).len(),
            4,
            &format!("instance `{instance}` still sees every erasure"),
        )?;
    }
    pass()
}

/// The `forget` child: forget record 1 of [`BO`], stopping where [`ENV_CRASH_AT`] says.
pub(crate) fn forget_child(stores: &super::super::Stores) -> Result<(), String> {
    let m = stores.memory.as_ref().ok_or("no memory store")?;
    super::say(super::STARTED_LINE)?;
    forget_one(&**m, BO, 1)?;
    super::say("UMBEL-FORGOT")
}

/// The `erase` child: erase [`BO`]'s own records (1 and 2, not the legacy principal's), stopping
/// where [`ENV_CRASH_AT`] says.
pub(crate) fn erase_child(stores: &super::super::Stores) -> Result<(), String> {
    let m = stores.memory.as_ref().ok_or("no memory store")?;
    let owners = vec![BO.to_owned()];
    let plan = erase_plan(&m.erase_targets(&owners, None).ctx("erase_targets")?);
    super::say(super::STARTED_LINE)?;
    let outcome = m
        .erase(Erase {
            owners,
            ids: None,
            plan,
            request: None,
            at: T0 + 1,
            trace_id: None,
        })
        .ctx("erase")?;
    super::say(&format!("UMBEL-ERASED {outcome:?}"))
}

/// A forget of record 1 and an erase of records 1 and 2, each as its own child.
const STOPPED: [(&str, &[u64]); 2] = [(KIND_FORGET, &[1]), (KIND_ERASE, &[1, 2])];

/// A stopped child's directory and the memory store reopened on it.
type Stopped = (tempfile::TempDir, std::sync::Arc<dyn MemoryStore>);

/// Seed a store, run `kind` stopping at `point`, and reopen it: the stores and the guard.
fn stopped_at(
    env: &Env<'_>,
    spawn: super::super::SpawnWriter,
    kind: &str,
    point: &str,
) -> Result<Option<Stopped>, String> {
    let Some((f, m)) = seeded(env)? else {
        return Ok(None);
    };
    let dir = f.dir.path().to_owned();
    let Fresh { dir: guard, stores } = f;
    drop((stores, m));
    let mut child = Running::spawn(spawn, &dir, kind, &[(ENV_CRASH_AT, point)])?;
    child.send("go")?;
    let (stopped, how) = child.stopped(point)?;
    ensure(
        stopped,
        &format!("the `{kind}` child did not stop at `{point}`: {how}"),
    )?;
    let stores = env.reopen(&dir)?;
    let m = stores.memory.clone().ok_or("no memory store")?;
    Ok(Some((guard, m)))
}

/// Whether record `n` reads, flagged and expired included.
fn reads(m: &dyn MemoryStore, n: u64) -> Result<bool, String> {
    let at = T0 + 2;
    let everyone = reader(&["space", "principal:human:corp/bo", "principal:human:bo"]);
    match m.get(
        &samples::memory_id(n),
        AsOf::at(at),
        ReadFlags::at(at),
        &everyone,
    ) {
        Ok(found) => Ok(found.is_some()),
        Err(StoreError::NotFound) => Ok(false),
        Err(other) => Err(format!("record {n} after the stop: {other}")),
    }
}

/// A later writer of another owner's record.
fn next_writer(m: &dyn MemoryStore) -> Result<(), String> {
    m.write(samples::memory_batch(
        T0,
        vec![samples::memory_entry(
            6,
            CY,
            &["space"],
            "later",
            "a later note",
        )],
    ))
    .ctx("the next writer")
    .map(drop)
}

fn rolled_forward(env: &Env<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    for (kind, erased) in STOPPED {
        let Some((guard, m)) = stopped_at(env, spawn, kind, CRASH_FORGET_KEYS)? else {
            return skip("the backend's stores carry no memory store");
        };
        let expected: Vec<String> = erased.iter().map(|n| samples::memory_id(*n)).collect();
        // The first call is the outbox's read: it finds the erasure, with no writer between.
        let first = m.erasures_after("knowledge", 100).ctx("the first read")?;
        ensure_eq(
            ids_of(&first),
            expected.clone(),
            &format!("{kind}: the stopped erasure, once"),
        )?;
        // And its records no longer read, before any writer has come.
        for n in erased {
            ensure(
                !reads(&*m, *n)?,
                &format!("{kind}: erased record {n} reads at the first read"),
            )?;
        }
        ensure_eq(
            m.erasures_after("knowledge", 100).ctx("the second read")?,
            first.clone(),
            &format!("{kind}: a second read adds nothing"),
        )?;
        next_writer(&*m)?;
        ensure_eq(
            m.erasures_after("knowledge", 100)
                .ctx("after the next writer")?,
            first,
            &format!("{kind}: nor does the next writer"),
        )?;
        for n in erased {
            ensure(
                !reads(&*m, *n)?,
                &format!("{kind}: erased record {n} does not read"),
            )?;
        }
        ensure_eq(m.key_status().ctx("key_status")?.unsettled, 0, "settled")?;
        drop(guard);
    }
    pass()
}

fn before_keys(env: &Env<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    for (kind, erased) in STOPPED {
        let Some((guard, m)) = stopped_at(env, spawn, kind, CRASH_BEFORE_KEYS)? else {
            return skip("the backend's stores carry no memory store");
        };
        // Stopped before its keys: a record is in the outbox exactly when it no longer reads,
        // at the first read and after the next writer alike.
        for when in ["the first read", "after the next writer"] {
            if when != "the first read" {
                next_writer(&*m)?;
            }
            let listed = ids_of(&m.erasures_after("knowledge", 100).ctx(when)?);
            for n in erased {
                let id = samples::memory_id(*n);
                ensure_eq(
                    listed.contains(&id),
                    !reads(&*m, *n)?,
                    &format!("{kind}, {when}: record {n} in the outbox exactly when it is gone"),
                )?;
            }
            ensure_eq(
                listed.len(),
                listed
                    .iter()
                    .collect::<std::collections::BTreeSet<_>>()
                    .len(),
                "each id once",
            )?;
        }
        ensure(
            m.erase_targets(&owners(), None)
                .ctx("erase_targets")
                .is_ok(),
            "the store answers after the stop",
        )?;
        ensure_eq(m.key_status().ctx("key_status")?.unsettled, 0, "settled")?;
        drop(guard);
    }
    pass()
}

fn list_pages_past_stopped_erasures(env: &Env<'_>) -> CaseResult {
    let Some(spawn) = env.spawn_writer else {
        return skip("the backend supplied no spawn_writer");
    };
    let everyone = reader(&["space", "principal:human:corp/bo", "principal:human:bo"]);
    let now = T0 + 2;
    // Records 1..=4 share T0, so `list` orders them 1, 2, 3, 4 by id.
    // - `KIND_FORGET` stops after destroying record 1's key: with `limit: 2`, record 1 is the
    //   first row and must not consume the lookahead slot and hide record 4.
    // - `KIND_ERASE` stops after destroying records 1 and 2's keys: with `limit: 1`, both rows
    //   of the initial `limit + 1` fetch are skipped and paging must still reach records 3 and 4.
    let scenarios: [(&str, u32, &[u64]); 2] =
        [(KIND_FORGET, 2, &[2, 3, 4]), (KIND_ERASE, 1, &[3, 4])];
    for (kind, limit, expected_nums) in scenarios {
        let Some((guard, m)) = stopped_at(env, spawn, kind, CRASH_FORGET_KEYS)? else {
            return skip("the backend's stores carry no memory store");
        };
        let mut after = None;
        let mut listed = Vec::new();
        let mut unreadable_total = 0u64;
        for _ in 0..10 {
            let query = crate::memory::MemoryList {
                scope: crate::memory::ScopeQuery::default(),
                classes: Vec::new(),
                tags: Vec::new(),
                authorities: Vec::new(),
                push: None,
                as_of: AsOf::at(now),
                flags: ReadFlags::at(now),
                order: crate::memory::MemoryOrder::Recorded,
                after,
                limit,
            };
            let page = m.list(&query, &everyone).ctx("list")?;
            unreadable_total += page.unreadable;
            ensure(
                !page.items.is_empty(),
                &format!("{kind}: a page must not come back empty while readable records remain"),
            )?;
            listed.extend(page.items.into_iter().map(|item| item.id));
            after = page.next;
            if after.is_none() {
                break;
            }
        }
        ensure(after.is_none(), &format!("{kind}: paging must terminate"))?;
        let expected: Vec<String> = expected_nums
            .iter()
            .map(|n| samples::memory_id(*n))
            .collect();
        ensure_eq(
            listed,
            expected,
            &format!("{kind}: list reaches every remaining readable record"),
        )?;
        ensure_eq(
            unreadable_total,
            0,
            &format!("{kind}: forgotten records stay uncounted"),
        )?;
        drop(guard);
    }
    pass()
}
