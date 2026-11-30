//! Group `state_nonces` (phase 6 sections 3.1 and 5.3): a key is spent once, across handles and
//! processes, one `consume` winning among them; an empty or oversized key is never spent.

use super::{StateCtx, StateEnv, StateStores, children};
use crate::conformance::v4::say;
use crate::conformance::{CaseResult, ensure, ensure_eq, pass, skip};
use crate::state::MAX_KEY_BYTES;

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("a_key_is_spent_once", once),
    ("one_consume_wins_among_handles", handles),
    ("one_consume_wins_among_processes", processes),
];

const RACE_KEY: &str = "suite:race";

fn once(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let n = &*s.nonces;
    ensure(
        n.consume("afd:n-1", 10_000, 1_000).sctx("consume")?,
        "the first spend",
    )?;
    ensure(
        !n.consume("afd:n-1", 10_000, 2_000).sctx("consume")?,
        "spent",
    )?;
    ensure(
        !n.consume("afd:n-1", 20_000, 9_999).sctx("consume")?,
        "still spent before it expires",
    )?;
    ensure(
        n.consume("afd:n-2", 10_000, 2_000).sctx("consume")?,
        "another key",
    )?;
    ensure(
        !n.consume("", 10_000, 2_000).sctx("consume")?,
        "an empty key",
    )?;
    ensure(
        !n.consume(&"k".repeat(MAX_KEY_BYTES + 1), 10_000, 2_000)
            .sctx("consume")?,
        "an oversized key",
    )?;
    ensure(
        n.consume(&"k".repeat(MAX_KEY_BYTES), 10_000, 2_000)
            .sctx("consume")?,
        "a key at the limit",
    )?;
    pass()
}

fn handles(env: &StateEnv<'_>) -> CaseResult {
    let (dir, _s) = env.fresh()?;
    let handles: Vec<_> = (0..4)
        .map(|_| env.open(dir.path()))
        .collect::<Result<_, _>>()?;
    let wins = std::thread::scope(|scope| -> Result<usize, String> {
        let threads: Vec<_> = handles
            .iter()
            .map(|h| {
                scope.spawn(move || -> Result<usize, String> {
                    let mut wins = 0;
                    for k in 0..25 {
                        let now = super::wall_ms();
                        if h.nonces
                            .consume(&format!("race-{k}"), now + 3_600_000, now)
                            .sctx("consume")?
                        {
                            wins += 1;
                        }
                    }
                    Ok(wins)
                })
            })
            .collect();
        let mut total = 0;
        for t in threads {
            total += t.join().map_err(|_| "a thread panicked".to_owned())??;
        }
        Ok(total)
    })?;
    ensure_eq(wins, 25, "each key spent exactly once among four handles")?;
    pass()
}

/// The `consume` child: spend [`RACE_KEY`] and say whether it won.
pub(super) fn consume_child(stores: &StateStores) -> Result<(), String> {
    let now = super::wall_ms();
    let won = stores
        .nonces
        .consume(RACE_KEY, now + 3_600_000, now)
        .sctx("consume")?;
    say(&format!("UMBEL-CONSUMED {won}"))
}

fn processes(env: &StateEnv<'_>) -> CaseResult {
    let (dir, _s) = env.fresh()?;
    let Some(outputs) = children(env, dir.path(), "consume", 4, &[])? else {
        return skip("the backend supplied no spawn_writer");
    };
    let wins = outputs
        .iter()
        .flatten()
        .filter(|l| l.as_str() == "UMBEL-CONSUMED true")
        .count();
    let answers = outputs
        .iter()
        .flatten()
        .filter(|l| l.starts_with("UMBEL-CONSUMED"))
        .count();
    ensure_eq(
        (wins, answers),
        (1, 4),
        "one process of four spends the key",
    )?;
    pass()
}
