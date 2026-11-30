//! Group `state_limits` (phase 6 sections 3.1 and 5.3): a window admits exactly its limit and
//! names when it next admits; it slides; counters stay exact under contention among handles and
//! processes (at the wall clock's time, which a store may also purge by); a byte budget refuses
//! once reached and counts nothing when asked.

use super::{StateCtx, StateEnv, StateStores, children};
use crate::conformance::v4::say;
use crate::conformance::{CaseResult, ensure, ensure_eq, pass, skip};
use crate::state::Admission;

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("a_window_admits_its_limit_and_slides", window),
    ("counters_are_exact_among_handles", handles),
    ("counters_are_exact_among_processes", processes),
    ("a_byte_budget_refuses_once_reached", bytes),
];

const LIMIT: u64 = 60;
const WINDOW: i64 = 60_000;

fn window(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let l = &*s.limits;
    ensure_eq(
        l.hit("k1", 2, 1_000, 100).sctx("hit")?,
        Admission::Allowed,
        "first",
    )?;
    ensure_eq(
        l.hit("k1", 2, 1_000, 200).sctx("hit")?,
        Admission::Allowed,
        "second",
    )?;
    ensure_eq(
        l.hit("k1", 2, 1_000, 300).sctx("hit")?,
        Admission::Refused {
            retry_after_ms: 800,
        },
        "at the limit, until the oldest leaves the window",
    )?;
    ensure_eq(
        l.hit("k2", 2, 1_000, 300).sctx("hit")?,
        Admission::Allowed,
        "another key",
    )?;
    // A refusal counted nothing: the window admits again when the first hit leaves it.
    ensure_eq(
        l.hit("k1", 2, 1_000, 1_100).sctx("hit")?,
        Admission::Allowed,
        "slid",
    )?;
    ensure(
        matches!(
            l.hit("k1", 2, 1_000, 1_150).sctx("hit")?,
            Admission::Refused { .. }
        ),
        "full again",
    )?;
    let batch = l.hit_all(&[("k3", 100), ("k3", 150), ("k3", 200)], 2, 1_000);
    ensure_eq(
        batch
            .into_iter()
            .map(|r| r.map_err(|e| e.to_string()))
            .collect::<Vec<_>>(),
        vec![
            Ok(Admission::Allowed),
            Ok(Admission::Allowed),
            Ok(Admission::Refused {
                retry_after_ms: 900,
            }),
        ],
        "a batch, each seeing the ones before it",
    )?;
    pass()
}

fn allowed(results: impl IntoIterator<Item = Admission>) -> usize {
    results
        .into_iter()
        .filter(|a| *a == Admission::Allowed)
        .count()
}

fn handles(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let handles: Vec<_> = (0..4)
        .map(|_| env.open(dir.path()))
        .collect::<Result<_, _>>()?;
    let admitted = std::thread::scope(|scope| -> Result<usize, String> {
        let threads: Vec<_> = handles
            .iter()
            .map(|h| {
                scope.spawn(move || -> Result<usize, String> {
                    let results: Result<Vec<_>, String> = (0..30)
                        .map(|_| {
                            h.limits
                                .hit("shared", LIMIT, WINDOW, super::wall_ms())
                                .sctx("hit")
                        })
                        .collect();
                    Ok(allowed(results?))
                })
            })
            .collect();
        let mut total = 0;
        for t in threads {
            total += t.join().map_err(|_| "a thread panicked".to_owned())??;
        }
        Ok(total)
    })?;
    ensure_eq(
        admitted as u64,
        LIMIT,
        "exactly the limit of 120 racing hits",
    )?;
    ensure(
        matches!(
            s.limits
                .hit("shared", LIMIT, WINDOW, super::wall_ms())
                .sctx("hit")?,
            Admission::Refused { .. }
        ),
        "and the next is refused",
    )?;
    pass()
}

/// The `hit` child: 30 hits on `shared`, saying how many were admitted.
pub(super) fn hit_child(stores: &StateStores) -> Result<(), String> {
    let results: Result<Vec<_>, String> = (0..30)
        .map(|_| {
            stores
                .limits
                .hit("shared", LIMIT, WINDOW, super::wall_ms())
                .sctx("hit")
        })
        .collect();
    say(&format!("UMBEL-ADMITTED {}", allowed(results?)))
}

fn processes(env: &StateEnv<'_>) -> CaseResult {
    let (dir, _s) = env.fresh()?;
    let Some(outputs) = children(env, dir.path(), "hit", 4, &[])? else {
        return skip("the backend supplied no spawn_writer");
    };
    let admitted: u64 = outputs
        .iter()
        .flatten()
        .filter_map(|l| l.strip_prefix("UMBEL-ADMITTED "))
        .filter_map(|n| n.parse::<u64>().ok())
        .sum();
    ensure_eq(
        admitted,
        LIMIT,
        "exactly the limit of 120 hits from four processes",
    )?;
    pass()
}

fn bytes(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let l = &*s.limits;
    ensure_eq(
        l.bytes_admit("b1", 100, 1_000, 500).sctx("admit")?,
        Admission::Allowed,
        "empty",
    )?;
    ensure_eq(
        l.bytes_admit("b1", 100, 1_000, 500).sctx("admit")?,
        Admission::Allowed,
        "admit counts nothing",
    )?;
    l.bytes_add("b1", 60, 1_000, 500).sctx("add")?;
    ensure_eq(
        l.bytes_admit("b1", 100, 1_000, 600).sctx("admit")?,
        Admission::Allowed,
        "under",
    )?;
    l.bytes_add("b1", 40, 1_000, 600).sctx("add")?;
    ensure(
        matches!(
            l.bytes_admit("b1", 100, 1_000, 700).sctx("admit")?,
            Admission::Refused { .. }
        ),
        "reached",
    )?;
    ensure_eq(
        l.bytes_admit("b2", 100, 1_000, 700).sctx("admit")?,
        Admission::Allowed,
        "another key",
    )?;
    ensure_eq(
        l.bytes_admit("b1", 100, 1_000, 1_501).sctx("admit")?,
        Admission::Allowed,
        "once the window has slid past",
    )?;
    pass()
}
