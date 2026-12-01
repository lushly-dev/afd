//! Group `rotation` (phase 6 section 3.3). For a backend with epochs: reads for three readers
//! stay byte-identical while a rotation is in progress, batch by batch; writes during a rotation
//! land in the new epoch; a rotation stopped part-way is finished by the next; destroying an epoch
//! a row still references is refused with `EpochInUse`; after destruction nothing references it.
//! Rows are counted by each batch's exact `rotated_rows` (its `remaining_rows` is an estimate),
//! and a stopped rotation is a writer child killed after a batch.
//! For a backend without epochs, `keys` answers `Unsupported`, which each case checks (and that
//! nothing else claims epochs) and counts as passed.

use std::sync::Arc;

use super::super::memory::{ADA, P_ADA};
use super::super::{
    CaseResult, Ctx, Env, Fresh, SPACE, Stores, ensure, ensure_eq, everyone, expect_err, pass,
    samples, skip,
};
use super::corpus::{self, Reads};
use super::{KIND_ROTATE, Running, SealedRow};
use crate::StoreError;
use crate::admin::{KeyAdmin, KeyEpochStatus};
use crate::{Expect, Rev};

pub(super) const CASES: &[(&str, super::super::CaseFn)] = &[
    (
        "reads_stay_identical_while_a_rotation_is_in_progress",
        reads,
    ),
    ("writes_during_a_rotation_land_in_the_new_epoch", writes),
    (
        "a_rotation_stopped_part_way_is_finished_by_the_next",
        resumed,
    ),
    ("an_epoch_a_row_references_cannot_be_destroyed", in_use),
    ("after_destruction_nothing_references_the_epoch", destroyed),
];

const READS: Reads = Reads {
    index: true,
    memory: true,
};

/// A store holding the corpus, and its key admin; `None` (checked) for a backend without epochs.
struct Epochs {
    fresh: Fresh,
    keys: Box<dyn KeyAdmin>,
    begin: super::BeginEpoch,
    sealed_under: super::SealedUnder,
}

fn epochs(env: &Env<'_>) -> Result<Result<Epochs, CaseResult>, String> {
    let f = env.fresh()?;
    let Some(admin) = f.stores.admin.clone() else {
        return Ok(Err(skip("the backend's stores carry no admin")));
    };
    match admin.keys() {
        Err(StoreError::Unsupported(_)) => {
            // Nothing else may claim epochs.
            let show = admin.show(&everyone(), false).ctx("show")?;
            ensure(
                show.epochs.is_none(),
                "show reports epochs keys() does not have",
            )?;
            if let Some(memory) = &f.stores.memory {
                corpus::write(&f.stores)?;
                let status = memory.key_status().ctx("key_status")?;
                ensure(
                    status.epochs.is_none(),
                    "the memory key status reports epochs keys() does not have",
                )?;
            }
            Ok(Err(pass()))
        }
        Err(other) => Err(format!(
            "keys() answered neither its admin nor Unsupported: {other}"
        )),
        Ok(keys) => {
            let (Some(begin), Some(sealed_under)) =
                (f.stores.hooks.begin_epoch, f.stores.hooks.sealed_under)
            else {
                return Err(
                    "a backend with epochs supplied no begin_epoch or sealed_under hook".to_owned(),
                );
            };
            corpus::write(&f.stores)?;
            Ok(Ok(Epochs {
                fresh: f,
                keys,
                begin,
                sealed_under,
            }))
        }
    }
}

macro_rules! epochs_or_done {
    ($env:expr) => {
        match epochs($env)? {
            Ok(found) => found,
            Err(verdict) => return verdict,
        }
    };
}

fn status(keys: &dyn KeyAdmin) -> Result<KeyEpochStatus, String> {
    keys.status().ctx("key status")
}

/// Begin an epoch: answer the one it replaced.
fn begin(e: &Epochs) -> Result<u64, String> {
    let before = status(&*e.keys)?.current;
    (e.begin)(e.fresh.dir.path(), SPACE).map_err(|err| format!("begin_epoch: {err}"))?;
    let after = status(&*e.keys)?;
    ensure(after.current > before, "a new epoch is current")?;
    ensure(after.rotation_in_progress, "a rotation is in progress")?;
    Ok(before)
}

/// Rotate one row at a time until done: how many rows the steps re-sealed, each step's count
/// being exact where `remaining_rows` is an estimate.
fn rotated_rows(keys: &dyn KeyAdmin) -> Result<u64, String> {
    let mut rows = 0;
    for _ in 0..100_000 {
        let step = keys.rotate_step(1).ctx("rotate_step")?;
        rows += step.rotated_rows;
        if step.completed {
            return Ok(rows);
        }
    }
    Err("the rotation never completes".to_owned())
}

/// Rotate one row at a time until done, checking `each` between steps.
fn rotate(
    keys: &dyn KeyAdmin,
    mut each: impl FnMut(u64) -> Result<(), String>,
) -> Result<u64, String> {
    let mut steps = 0;
    loop {
        let step = keys.rotate_step(1).ctx("rotate_step")?;
        steps += 1;
        each(step.remaining_rows)?;
        if step.completed {
            return Ok(steps);
        }
        ensure(steps < 100_000, "the rotation never completes")?;
    }
}

fn reads(env: &Env<'_>) -> CaseResult {
    let e = epochs_or_done!(env);
    let before = corpus::views(&e.fresh.stores, READS)?;
    begin(&e)?;
    let steps = rotate(&*e.keys, |_| {
        ensure_eq(
            corpus::views(&e.fresh.stores, READS)?,
            before.clone(),
            "reads during the rotation",
        )
    })?;
    ensure(steps > 1, "the corpus takes more than one batch")?;
    ensure(
        !status(&*e.keys)?.rotation_in_progress,
        "the rotation is over",
    )?;
    ensure_eq(
        corpus::views(&e.fresh.stores, READS)?,
        before,
        "reads after it",
    )?;
    pass()
}

fn write_more(stores: &Stores, n: u64) -> Result<Rev, String> {
    let meta = stores
        .documents
        .put_document(
            samples::document(&format!("rot/doc-{n}"), &["space"], "rotated", "t"),
            Expect::Absent,
        )
        .ctx("put_document")?;
    if let Some(memory) = &stores.memory {
        memory
            .write(samples::memory_batch(
                samples::MEMORY_AT,
                vec![samples::memory_entry(
                    100 + n,
                    ADA,
                    &[P_ADA],
                    "Rotated",
                    &format!("written mid-rotation {n}"),
                )],
            ))
            .ctx("memory write")?;
    }
    Ok(meta.rev)
}

fn writes(env: &Env<'_>) -> CaseResult {
    let e = epochs_or_done!(env);
    // A first rotation re-seals every row the store holds: how many there are.
    begin(&e)?;
    let rows = rotated_rows(&*e.keys)?;
    ensure(rows > 1, "the corpus takes more than one batch")?;
    // A second, stopped with one old row left, then three writes: they seal under the new epoch,
    // so the rest of the rotation re-seals that one row at most (none, if a write re-sealed it
    // in place), never the writes.
    begin(&e)?;
    let mut done = 0;
    for _ in 0..100_000 {
        if done + 1 >= rows {
            break;
        }
        let step = e.keys.rotate_step(1).ctx("rotate_step")?;
        ensure(!step.completed, "the rotation ended before its rows")?;
        done += step.rotated_rows;
    }
    let current = status(&*e.keys)?.current;
    ensure_eq(done + 1, rows, "the rotation stopped with one old row left")?;
    for n in 0..3 {
        write_more(&e.fresh.stores, n)?;
        let id = format!("rot/doc-{n}");
        let memory_id = samples::memory_id(100 + n);
        let mut rows = vec![SealedRow::Document(&id)];
        if e.fresh.stores.memory.is_some() {
            rows.push(SealedRow::Memory(&memory_id));
        }
        for row in rows {
            let sealed = (e.sealed_under)(e.fresh.dir.path(), SPACE, row)
                .map_err(|err| format!("sealed_under: {err}"))?;
            ensure_eq(
                sealed,
                current,
                &format!("writes during the rotation added rows to rotate: {row:?}'s epoch"),
            )?;
        }
    }
    let rest = rotated_rows(&*e.keys)?;
    ensure(
        rest <= 1,
        &format!("writes during the rotation added rows to rotate: {rest} after the last old one"),
    )?;
    let s = status(&*e.keys)?;
    ensure_eq(s.live, vec![s.current], "every row is in the current epoch")?;
    pass()
}

/// The `rotate` child: one batch of one row, said, then held until it is killed.
pub(crate) fn rotate_child(stores: &Stores) -> Result<(), String> {
    let admin = stores.admin.clone().ok_or("the stores carry no admin")?;
    // The handle stays open until the kill: a backend that keeps its progress only when a
    // handle closes loses it.
    let keys = admin.keys().ctx("keys")?;
    let step = keys.rotate_step(1).ctx("rotate_step")?;
    super::say(&format!("UMBEL-ROTATED {}", step.rotated_rows))?;
    super::super::wait_for_start()?;
    drop(keys);
    Ok(())
}

fn resumed(env: &Env<'_>) -> CaseResult {
    let e = epochs_or_done!(env);
    begin(&e)?;
    let rows = rotated_rows(&*e.keys)?;
    begin(&e)?;
    let before = corpus::views(&e.fresh.stores, READS)?;
    let Epochs { fresh, keys, .. } = e;
    let dir = fresh.dir.path().to_owned();
    // A batch, then the process killed (or, without writer children, every handle dropped):
    // the next rotation finishes what is left, and re-seals nothing the batch did.
    let done = match env.spawn_writer {
        Some(spawn) => {
            drop(keys);
            let mut child = Running::spawn(spawn, &dir, KIND_ROTATE, &[])?;
            child.send("go")?;
            let line = child.expect("UMBEL-ROTATED")?;
            let (running, _) = child.kill()?;
            ensure(running, "the rotating child was still running when killed")?;
            line.split_whitespace()
                .nth(1)
                .and_then(|n| n.parse::<u64>().ok())
                .ok_or_else(|| format!("a malformed line `{line}`"))?
        }
        None => {
            let step = keys.rotate_step(1).ctx("rotate_step")?;
            drop(keys);
            step.rotated_rows
        }
    };
    ensure(
        done > 0 && done < rows,
        "the stopped rotation did part of the rows",
    )?;
    let Fresh { dir: guard, stores } = fresh;
    drop(stores);
    let stores = env.reopen(&dir)?;
    let admin: Arc<dyn crate::StoreAdmin> =
        stores.admin.clone().ok_or("no admin after reopening")?;
    let keys = admin.keys().ctx("keys")?;
    ensure(
        status(&*keys)?.rotation_in_progress,
        "the stopped rotation is still in progress",
    )?;
    ensure_eq(
        done + rotated_rows(&*keys)?,
        rows,
        "what the stopped rotation did is kept, not done again",
    )?;
    let s = status(&*keys)?;
    ensure(!s.rotation_in_progress, "finished by the next")?;
    ensure_eq(s.live, vec![s.current], "every row in the current epoch")?;
    ensure_eq(corpus::views(&stores, READS)?, before, "reads after it")?;
    drop(guard);
    pass()
}

fn in_use(env: &Env<'_>) -> CaseResult {
    let e = epochs_or_done!(env);
    let old = begin(&e)?;
    e.keys.rotate_step(1).ctx("rotate_step")?;
    expect_err(
        e.keys.destroy_epoch(old),
        "destroying an epoch rows reference",
        |err| matches!(err, StoreError::EpochInUse { .. }),
    )?;
    ensure(
        status(&*e.keys)?.live.contains(&old),
        "the epoch is still live",
    )?;
    pass()
}

fn destroyed(env: &Env<'_>) -> CaseResult {
    let e = epochs_or_done!(env);
    let before = corpus::views(&e.fresh.stores, READS)?;
    let old = begin(&e)?;
    rotate(&*e.keys, |_| Ok(()))?;
    e.keys
        .destroy_epoch(old)
        .ctx("destroying a rotated epoch")?;
    let s = status(&*e.keys)?;
    ensure(!s.live.contains(&old), "the destroyed epoch is not live")?;
    ensure(s.oldest_kept > old, "nor kept")?;
    expect_err(e.keys.destroy_epoch(old), "destroying it again", |err| {
        matches!(err, StoreError::EpochMissing { .. })
    })?;
    ensure_eq(
        corpus::views(&e.fresh.stores, READS)?,
        before,
        "reads after the destruction",
    )?;
    pass()
}
