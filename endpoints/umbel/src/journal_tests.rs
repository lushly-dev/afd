use super::*;
use afd::{JournalContextDigest, fixed_clock, success};
use serde_json::json;
use std::sync::atomic::AtomicBool;

fn test_config() -> JournalConfig {
    JournalConfig {
        record_failures: true,
        lock_timeout_ms: 5_000,
        reads: crate::workspace::JournalReads::Off,
        segment_bytes: 4_096,
        max_segments: 2,
        max_age_days: 30,
        sync: JournalSync::Group,
    }
}

fn sample_record(timestamp: &str, payload: &str) -> JournalRecord {
    JournalRecord {
        timestamp: timestamp.to_owned(),
        trace_id: Some("trace-1".to_owned()),
        idempotency_key: None,
        command: "demo-write".to_owned(),
        input: json!({ "payload": payload }),
        actor: None,
        context_digest: JournalContextDigest {
            hash: "sha256:00".to_owned(),
            interface: Some("cli".to_owned()),
        },
        context: None,
        context_omitted: None,
        output_budget: None,
        result: success(json!({ "ok": true })),
        duration_ms: 1.0,
        tape: None,
    }
}

struct SyncDirHookGuard;

impl SyncDirHookGuard {
    fn install(hook: SyncDirHook) -> Self {
        SYNC_DIR_HOOK.with(|cell| {
            *cell.borrow_mut() = Some(hook);
        });
        Self
    }
}

impl Drop for SyncDirHookGuard {
    fn drop(&mut self) {
        SYNC_DIR_HOOK.with(|cell| {
            *cell.borrow_mut() = None;
        });
    }
}

#[test]
fn segment_name_round_trip_and_rejection() {
    let name = segment_filename(1, 42);
    assert_eq!(name, "seg-00000000000000000001-00000000000000000042.jsonl");
    assert_eq!(parse_segment_name(&name), Some((1, 42)));
    assert_eq!(parse_segment_name("seg-1-2.jsonl"), None);
    assert_eq!(
        parse_segment_name("seg-00000000000000000010-00000000000000000005.jsonl"),
        None
    );
    assert_eq!(parse_segment_name("journal.jsonl"), None);
}

#[test]
fn rotation_monotonic_seq_and_safety_floor() {
    let dir = tempfile::tempdir().unwrap();
    let layout = Layout::new(dir.path());
    fs::create_dir_all(layout.state_dir()).unwrap();
    let journal = SegmentedJournal::new(
        layout.clone(),
        test_config(),
        Some(Arc::new(fixed_clock(1_767_225_600_000))),
    );
    let space = SpaceId::parse("main").unwrap();
    let big = "x".repeat(1_500);

    // Pin a pending marker at seq 1 so the first closed segment cannot be pruned.
    let mut seqs = Vec::new();
    for i in 0..12 {
        let pending = (i == 0).then(|| space.clone());
        let entry = journal
            .append_blocking(sample_record("2026-01-01T00:00:00.000Z", &big), pending)
            .unwrap();
        seqs.push(entry.seq);
    }
    assert_eq!(seqs, (1..=12).collect::<Vec<_>>());
    let closed = closed_segments(&layout).unwrap();
    assert!(
        closed.len() >= 3,
        "expected >= 3 closed segments, got {}",
        closed.len()
    );
    assert_eq!(
        closed[0].first_seq, 1,
        "pending marker at seq 1 must protect segment 1 from pruning"
    );

    // Clear the pending marker and trigger another rotation -> old segments get pruned to max_segments=2.
    clear_pending_through(&layout, &space, 1).unwrap();
    for _ in 0..4 {
        journal
            .append_blocking(sample_record("2026-01-01T00:00:00.000Z", &big), None)
            .unwrap();
    }
    let closed_after = closed_segments(&layout).unwrap();
    assert!(
        closed_after.len() <= 2,
        "expected <= 2 closed segments after clearing pending marker, got {}",
        closed_after.len()
    );
    assert!(closed_after[0].first_seq > 1);
}

#[test]
fn group_commit_coalesces_concurrent_writers() {
    let dir = tempfile::tempdir().unwrap();
    let layout = Layout::new(dir.path());
    fs::create_dir_all(layout.state_dir()).unwrap();
    let mut cfg = test_config();
    cfg.segment_bytes = 10 * 1024 * 1024;
    let journal = Arc::new(SegmentedJournal::new(layout.clone(), cfg, None));
    let barrier = Arc::new(std::sync::Barrier::new(16));
    let mut handles = Vec::new();
    for i in 0..16 {
        let j = Arc::clone(&journal);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            j.append_blocking(
                sample_record("2026-01-01T00:00:00.000Z", &format!("item-{i}")),
                None,
            )
            .unwrap()
        }));
    }
    let mut seqs: Vec<u64> = handles.into_iter().map(|h| h.join().unwrap().seq).collect();
    seqs.sort();
    assert_eq!(seqs, (1..=16).collect::<Vec<_>>());
    assert!(
        journal.sync_count() < 16,
        "expected group commit to coalesce fsyncs (< 16), got {}",
        journal.sync_count()
    );
}

#[test]
fn parent_dir_sync_failure_after_external_rotation_retries_fresh_sync() {
    let dir = tempfile::tempdir().unwrap();
    let layout = Layout::new(dir.path());
    let state_dir = layout.state_dir();
    fs::create_dir_all(&state_dir).unwrap();

    let mut cfg = test_config();
    cfg.max_segments = 0;
    cfg.max_age_days = 0;
    cfg.sync = JournalSync::Always;

    let writer_a = SegmentedJournal::new(layout.clone(), cfg.clone(), None);
    let writer_b = SegmentedJournal::new(layout.clone(), cfg, None);

    // 1. Writer A appends and syncs the initial active `state/journal.jsonl`.
    let e1 = writer_a
        .append_blocking(sample_record("2026-01-01T00:00:00.000Z", "a1"), None)
        .unwrap();
    assert_eq!(e1.seq, 1);

    // 2. Writer B appends until it rotates `state/journal.jsonl` into a closed segment, stopping
    // immediately so Writer A must create the replacement active file.
    let pad = "b".repeat(1_500);
    let mut b_idx = 0usize;
    while closed_segments(&layout).unwrap().is_empty() {
        writer_b
            .append_blocking(
                sample_record("2026-01-01T00:00:00.000Z", &format!("b-{b_idx}-{pad}")),
                None,
            )
            .unwrap();
        b_idx += 1;
        assert!(b_idx < 16, "expected rotation within 16 appends");
    }
    let rotated_last_seq = closed_segments(&layout).unwrap().last().unwrap().last_seq;
    assert!(
        !layout.journal_file().exists(),
        "writer B rotation should have moved active journal into a closed segment"
    );

    // 3. Inject a single `state/` parent-directory sync failure while Writer A creates the
    // replacement `state/journal.jsonl`: the failure must propagate rather than acknowledging.
    let state_dir_for_hook = state_dir.clone();
    let parent_sync_calls = Arc::new(AtomicU64::new(0));
    let fail_next = Arc::new(AtomicBool::new(true));
    let calls_ref = Arc::clone(&parent_sync_calls);
    let fail_ref = Arc::clone(&fail_next);
    let _guard = SyncDirHookGuard::install(Box::new(move |path| {
        if path == state_dir_for_hook {
            calls_ref.fetch_add(1, Ordering::SeqCst);
            if fail_ref.swap(false, Ordering::SeqCst) {
                return Some(Err(io::Error::other("injected parent dir sync failure")));
            }
        }
        None
    }));

    let err = writer_a
        .append_blocking(sample_record("2026-01-01T00:00:00.000Z", "a2-fail"), None)
        .unwrap_err();
    assert!(
        err.contains("injected parent dir sync failure"),
        "expected injected parent-dir sync error to propagate, got: {err}"
    );
    assert_eq!(parent_sync_calls.load(Ordering::SeqCst), 1);
    assert!(
        layout.journal_file().exists(),
        "replacement active journal now exists on disk before Writer A retries"
    );

    // 4. Writer A retries after the file already exists: it MUST still perform a fresh `state/`
    // directory sync before acknowledging the durable batch.
    let retried = writer_a
        .append_blocking(sample_record("2026-01-01T00:00:00.000Z", "a2-retry"), None)
        .unwrap();
    assert_eq!(parent_sync_calls.load(Ordering::SeqCst), 2);
    assert_eq!(retried.seq, rotated_last_seq + 2);

    let all = read_range(&layout, JournalRange::default()).unwrap();
    assert_eq!(
        all.iter().map(|e| e.seq).collect::<Vec<_>>(),
        (1..=retried.seq).collect::<Vec<_>>()
    );
}
