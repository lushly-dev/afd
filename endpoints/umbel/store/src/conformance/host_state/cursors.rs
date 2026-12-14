//! Group `state_cursors` (phase 6 sections 3.1 and 5.3): a cursor reads back as written, per
//! space; a legacy key is found when the caller's own is absent, and named; the last write wins
//! and another handle reads it; a space or key that is not one is refused.

use super::{StateCtx, StateEnv};
use crate::conformance::{CaseResult, ensure, ensure_eq, pass};
use crate::state::{CursorActor, CursorRecord, StateError};

pub(super) const CASES: &[(&str, super::StateCaseFn)] = &[
    ("a_cursor_reads_back_per_space", round_trip),
    ("a_legacy_key_is_found_and_named", legacy),
    ("the_last_write_wins_on_every_handle", last_write),
    ("a_space_or_key_that_is_not_one_is_refused", refused),
    (
        "a_cursor_read_checks_every_legacy_key_first",
        legacy_keys_checked_first,
    ),
];

/// A cursor key: 64 lowercase hex characters.
fn key(n: u8) -> String {
    format!("{n:02x}").repeat(32)
}

fn record(cursor: &str) -> CursorRecord {
    CursorRecord {
        version: 0,
        actor: CursorActor {
            kind: "human".to_owned(),
            id: "ada".to_owned(),
        },
        consumer: "suite".to_owned(),
        cursor: cursor.to_owned(),
        updated_at: "2026-11-29T10:00:00.000Z".to_owned(),
    }
}

fn round_trip(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let c = &*s.cursors;
    ensure_eq(
        c.read("main", &key(1), &[]).sctx("read")?,
        None,
        "absent before a write",
    )?;
    c.write("main", &key(1), &record("v0:main:3"))
        .sctx("write")?;
    c.write("other", &key(1), &record("v0:other:9"))
        .sctx("write")?;
    let found = c
        .read("main", &key(1), &[])
        .sctx("read")?
        .ok_or("the cursor is gone")?;
    ensure_eq(found.key, key(1), "found under its own key")?;
    ensure_eq(found.record, record("v0:main:3"), "the record as written")?;
    ensure_eq(
        c.read("other", &key(1), &[])
            .sctx("read")?
            .map(|f| f.record),
        Some(record("v0:other:9")),
        "each space its own",
    )?;
    ensure_eq(
        c.read("third", &key(1), &[]).sctx("read")?,
        None,
        "another space has none",
    )?;
    pass()
}

fn legacy(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let c = &*s.cursors;
    c.write("main", &key(2), &record("v0:main:5"))
        .sctx("write")?;
    let found = c
        .read("main", &key(1), &[key(3), key(2)])
        .sctx("read")?
        .ok_or("the legacy cursor was not found")?;
    ensure_eq(found.key, key(2), "named by the key it was found under")?;
    c.write("main", &key(1), &record("v0:main:6"))
        .sctx("write")?;
    let own = c
        .read("main", &key(1), &[key(2)])
        .sctx("read")?
        .ok_or("gone")?;
    ensure_eq(own.key, key(1), "the caller's own key first")?;
    ensure_eq(own.record.cursor.as_str(), "v0:main:6", "its record")?;
    pass()
}

fn last_write(env: &StateEnv<'_>) -> CaseResult {
    let (dir, s) = env.fresh()?;
    let other = env.open(dir.path())?;
    for n in 0..5 {
        s.cursors
            .write("main", &key(4), &record(&format!("v0:main:{n}")))
            .sctx("write")?;
        ensure_eq(
            other
                .cursors
                .read("main", &key(4), &[])
                .sctx("read")?
                .map(|f| f.record.cursor),
            Some(format!("v0:main:{n}")),
            "another handle reads the last write",
        )?;
    }
    pass()
}

fn refused(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let c = &*s.cursors;
    let invalid = |r: Result<(), StateError>, what: &str| {
        ensure(
            matches!(r, Err(StateError::Invalid(_))),
            &format!("{what}: {r:?}"),
        )
    };
    invalid(
        c.write("../main", &key(1), &record("x")),
        "a space that is a path",
    )?;
    invalid(
        c.write("Main", &key(1), &record("x")),
        "a space that is not a space id",
    )?;
    invalid(
        c.write("main", "../../keys/http", &record("x")),
        "a key that is a path",
    )?;
    invalid(
        c.write("main", &"A".repeat(64), &record("x")),
        "a key that is not lowercase hex",
    )?;
    invalid(c.read("main", "short", &[]).map(drop), "a short key read")?;
    invalid(
        c.read("main", &key(1), &["../x".to_owned()]).map(drop),
        "a legacy key that is a path",
    )?;
    pass()
}

/// Review section 4 row 12 (#4539, D245): a cursor read validates its key and every legacy key
/// before it reads any, so an invalid legacy key is refused even when the caller's own key holds a
/// stored record.
fn legacy_keys_checked_first(env: &StateEnv<'_>) -> CaseResult {
    let (_dir, s) = env.fresh()?;
    let c = &*s.cursors;
    let own = "a".repeat(64);
    c.write("main", &own, &record("v0:main:3")).sctx("write")?;
    match c.read("main", &own, &["NOT-A-KEY".to_owned()]) {
        Err(StateError::Invalid(_)) => pass(),
        other => Err(format!(
            "a read with a legacy key that is not one answered {other:?}, not Invalid"
        )),
    }
}
