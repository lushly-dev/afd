//! The erasure log at the embedded memory store (phase 5 specification, section 8.5; step 11): a
//! forget and an erase each append the ids they removed, in the transaction that removes the
//! rows; each instance's progress is its own, starts at the beginning for an instance never seen
//! (a new one, or one that was disabled) and never moves back; a crash between the key file's
//! commit and the rows' removal is finished by the read of the log itself, with no writer in
//! between, so the entry is there exactly once; a purge appends nothing; a restored copy logs
//! every tombstone, those it carried and those its rebuild removed; and a store with no memory
//! answers none and creates no file.
use crate::support;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;

use support::{child_options, restore_memory};
use umbel_store::conformance::samples;
use umbel_store::memory::{DAY_MS, Erase, EraseOutcome, Forget, Retention, Sweep, erase_plan};
use umbel_store::outbox::{ErasureNotice, ErasureOutbox};
use umbel_store::{ForgetSelector, MemoryStore};
use umbel_store_embedded::SqliteMemoryStore;

const ADA: &str = "human:ada";
const T0: i64 = samples::MEMORY_AT;
const CHILD_DIR: &str = "UMBEL_OUTBOX_CHILD";
const CHILD_OP: &str = "UMBEL_OUTBOX_OP";

fn open(dir: &Path) -> Arc<SqliteMemoryStore> {
    Arc::new(SqliteMemoryStore::open(dir, "main", child_options()).expect("opening"))
}

fn seed(m: &dyn MemoryStore, n: u64) {
    m.write(samples::memory_batch(
        T0,
        vec![samples::memory_entry(
            n,
            ADA,
            &["space"],
            &format!("subject {n}"),
            &format!("distinct words number {n}"),
        )],
    ))
    .expect("write");
}

fn forget(m: &dyn MemoryStore, ids: &[u64]) {
    let receipt = m
        .forget(Forget {
            owner: ADA.into(),
            equivalents: Vec::new(),
            selector: ForgetSelector::Ids(ids.iter().map(|n| samples::memory_id(*n)).collect()),
            at: T0 + 5,
            trace_id: Some("t-forget".into()),
        })
        .expect("forget");
    assert_eq!(receipt.erased, ids.len() as u64);
}

fn after(m: &SqliteMemoryStore, instance: &str) -> Vec<ErasureNotice> {
    m.erasures_after(instance, 100).expect("the log")
}

fn ids_of(notices: &[ErasureNotice]) -> Vec<String> {
    notices
        .iter()
        .flat_map(|notice| notice.ids.clone())
        .collect()
}

fn mem(ns: &[u64]) -> Vec<String> {
    ns.iter().map(|n| samples::memory_id(*n)).collect()
}

#[test]
fn a_forget_appends_what_it_removed_and_every_instance_sees_it() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = open(dir.path());
    for n in 1..=3 {
        seed(&*m, n);
    }
    assert!(after(&m, "knowledge").is_empty(), "nothing erased yet");
    forget(&*m, &[2, 1]);
    for instance in ["knowledge", "notes"] {
        let notices = after(&m, instance);
        assert_eq!(notices.len(), 1, "{instance}");
        assert_eq!(
            notices[0].ids,
            mem(&[1, 2]),
            "sorted, and only what was removed"
        );
        assert_eq!(notices[0].at, T0 + 5);
    }
}

#[test]
fn an_erase_appends_too() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = open(dir.path());
    seed(&*m, 1);
    let owners = vec![ADA.to_owned()];
    let plan = erase_plan(&m.erase_targets(&owners, None).expect("targets"));
    let outcome = m
        .erase(Erase {
            owners,
            ids: None,
            plan,
            request: None,
            at: T0 + 9,
            trace_id: Some("t-erase".into()),
        })
        .expect("erase");
    assert!(matches!(outcome, EraseOutcome::Erased(receipt) if receipt.erased == 1));
    let notices = after(&m, "knowledge");
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].ids, mem(&[1]));
    assert_eq!(notices[0].at, T0 + 9);
}

#[test]
fn progress_is_each_instances_own_and_never_moves_back() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = open(dir.path());
    for n in 1..=3 {
        seed(&*m, n);
    }
    forget(&*m, &[1]);
    forget(&*m, &[2]);
    let both = after(&m, "knowledge");
    assert_eq!(both.len(), 2);
    assert!(both[1].seq > both[0].seq);
    m.erasure_swept("knowledge", both[1].seq).expect("swept");
    assert!(after(&m, "knowledge").is_empty());
    // A late record of less progress, from another process, changes nothing.
    m.erasure_swept("knowledge", both[0].seq)
        .expect("a late record");
    assert!(after(&m, "knowledge").is_empty(), "never back");
    // Another instance, and one that was disabled through all of it, still see everything.
    assert_eq!(ids_of(&after(&m, "notes")), mem(&[1, 2]));
    assert_eq!(ids_of(&after(&m, "returning")), mem(&[1, 2]));
    // The log only grows: a later erasure is after the progress.
    forget(&*m, &[3]);
    let next = after(&m, "knowledge");
    assert_eq!(next.len(), 1);
    assert_eq!(next[0].ids, mem(&[3]));
    assert!(next[0].seq > both[1].seq);
}

#[test]
fn a_purge_appends_nothing() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = open(dir.path());
    seed(&*m, 1);
    let swept = m
        .sweep(Sweep {
            now: T0 + 400 * DAY_MS,
            limit: 100,
            retention: Retention::default(),
        })
        .expect("sweep");
    assert_eq!(swept.purged, 1, "expired long ago");
    assert!(after(&m, "knowledge").is_empty());
}

#[test]
fn a_store_with_no_memory_answers_none_and_creates_nothing() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = open(dir.path());
    assert!(after(&m, "knowledge").is_empty());
    assert!(
        !dir.path().join("store").exists(),
        "a read of the log provisions nothing"
    );
}

#[test]
fn a_crash_at_each_step_of_a_forget_leaves_its_entry_exactly_once_with_no_writer_between() {
    for point in ["forget-2", "forget-3", "forget-4"] {
        let dir = tempfile::tempdir().expect("a temporary directory");
        {
            let m = open(dir.path());
            seed(&*m, 1);
            seed(&*m, 2);
        }
        let (ok, out) = child(dir.path(), "forget", &[("UMBEL_TEST_CRASH_AT", point)]);
        assert!(!ok, "the child should abort at {point}: {out}");
        // At `forget-2` the keys are destroyed and the rows stand: the read of the log finishes
        // the removal itself, as no other writer may ever come.
        let m = open(dir.path());
        let first = after(&m, "knowledge");
        assert_eq!(first.len(), 1, "{point}: {first:?}");
        assert_eq!(first[0].ids, mem(&[1]), "{point}");
        // And never twice: neither a second read nor the next writer appends it again.
        assert_eq!(after(&m, "knowledge"), first, "{point}");
        seed(&*m, 3);
        assert_eq!(after(&m, "knowledge"), first, "{point}");
    }
}

#[test]
fn a_restored_copy_logs_every_tombstone() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let copy = tempfile::tempdir().expect("a backup directory");
    let m = open(dir.path());
    for n in 1..=3 {
        seed(&*m, n);
    }
    // 1 forgotten before the copy (a tombstone in it), 2 after (a marker its rebuild finds).
    forget(&*m, &[1]);
    m.backup(copy.path()).expect("backup");
    forget(&*m, &[2]);
    m.erasure_swept("knowledge", i64::MAX)
        .expect("all swept before the restore");
    drop(m);
    restore_memory(dir.path(), "main", copy.path()).expect("restore");
    let m = open(dir.path());
    // The copy's documents may predate any sweep: the instances sweep both again, from the start.
    assert_eq!(ids_of(&after(&m, "knowledge")), mem(&[1, 2]));
}

#[test]
fn a_store_whose_forgets_predate_the_log_starts_it_with_every_tombstone() {
    let dir = tempfile::tempdir().expect("a temporary directory");
    let m = open(dir.path());
    for n in 1..=2 {
        seed(&*m, n);
    }
    forget(&*m, &[1]);
    drop(m);
    // As a store written before step 11: its tombstones, and no log.
    let raw = rusqlite::Connection::open(dir.path().join("store").join("memory.sqlite3"))
        .expect("the database");
    raw.execute_batch("DROP TABLE erasure_log; DROP TABLE erasure_swept;")
        .expect("dropped");
    drop(raw);
    let m = open(dir.path());
    assert_eq!(
        ids_of(&after(&m, "knowledge")),
        mem(&[1]),
        "seeded by the read"
    );
    forget(&*m, &[2]);
    let all = after(&m, "knowledge");
    assert_eq!(ids_of(&all), mem(&[1, 2]), "{all:?}");
    assert_eq!(all.len(), 2, "seeded once");
}

#[test]
fn outbox_child() {
    let Ok(dir) = std::env::var(CHILD_DIR) else {
        return;
    };
    let dir = PathBuf::from(dir);
    let m = open(&dir);
    if std::env::var(CHILD_OP).as_deref() == Ok("forget") {
        forget(&*m, &[1]);
    }
}

fn child(dir: &Path, op: &str, env: &[(&str, &str)]) -> (bool, String) {
    let exe = std::env::current_exe().expect("the test binary");
    // As memory_keyfile's: a working directory of its own, so a core dump lands outside the
    // checkout (#2898).
    let cwd = tempfile::tempdir().expect("a working directory for the child");
    let mut command = Command::new(exe);
    command
        .args(["--exact", "memory_outbox::outbox_child", "--nocapture"])
        .current_dir(cwd.path())
        .env(CHILD_DIR, dir)
        .env(CHILD_OP, op)
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for (k, v) in env {
        command.env(k, v);
    }
    let output = command.output().expect("running the child");
    (
        output.status.success(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
    )
}
