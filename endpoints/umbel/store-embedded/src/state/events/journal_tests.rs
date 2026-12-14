use super::super::test_projection::{entry, projection};
use super::*;
use std::sync::atomic::AtomicBool;

fn test_config() -> JournalOptions {
    JournalOptions {
        lock_timeout_ms: 5_000,
        segment_bytes: 4_096,
        max_segments: 2,
        max_age_days: 30,
        sync: JournalSync::Group,
    }
}

fn journal(paths: &EventPaths, options: JournalOptions, clock: Option<NowMs>) -> SegmentedJournal {
    SegmentedJournal::new(paths.clone(), options, projection(), clock)
}

/// Every retained entry's `seq`, in order.
fn all_seqs(paths: &EventPaths) -> Vec<u64> {
    let mut seqs = Vec::new();
    stream_entries_after(
        paths,
        &super::super::test_projection::TestProjection,
        0,
        |entry| {
            seqs.push(entry.seq());
            Ok::<(), String>(())
        },
        |path, error| format!("{}: {error}", path.display()),
        |path, message| format!("{}: {message}", path.display()),
    )
    .unwrap();
    seqs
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
    let paths = EventPaths::new(&dir.path().join("state"));
    fs::create_dir_all(paths.state_dir()).unwrap();
    let journal = journal(&paths, test_config(), Some(Arc::new(|| 1_767_225_600_000)));
    let space = "main";
    let big = "x".repeat(1_500);

    // Pin a pending marker at seq 1 so the first closed segment cannot be pruned.
    let mut seqs = Vec::new();
    for i in 0..12 {
        let pending = (i == 0).then_some(space);
        let seq = journal.append_blocking(entry(&big, pending)).unwrap();
        seqs.push(seq);
    }
    assert_eq!(seqs, (1..=12).collect::<Vec<_>>());
    let closed = closed_segments(&paths).unwrap();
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
    clear_pending_through(&paths, space, 1).unwrap();
    for _ in 0..4 {
        journal.append_blocking(entry(&big, None)).unwrap();
    }
    let closed_after = closed_segments(&paths).unwrap();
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
    let paths = EventPaths::new(&dir.path().join("state"));
    fs::create_dir_all(paths.state_dir()).unwrap();
    let mut cfg = test_config();
    cfg.segment_bytes = 10 * 1024 * 1024;
    let journal = Arc::new(journal(&paths, cfg, None));
    let barrier = Arc::new(std::sync::Barrier::new(16));
    let mut handles = Vec::new();
    for i in 0..16 {
        let j = Arc::clone(&journal);
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            j.append_blocking(entry(&format!("item-{i}"), None))
                .unwrap()
        }));
    }
    let mut seqs: Vec<u64> = handles.into_iter().map(|h| h.join().unwrap()).collect();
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
    let paths = EventPaths::new(&dir.path().join("state"));
    let state_dir = paths.state_dir().to_path_buf();
    fs::create_dir_all(&state_dir).unwrap();

    let mut cfg = test_config();
    cfg.max_segments = 0;
    cfg.max_age_days = 0;
    cfg.sync = JournalSync::Always;

    let writer_a = journal(&paths, cfg.clone(), None);
    let writer_b = journal(&paths, cfg, None);

    // 1. Writer A appends and syncs the initial active `state/journal.jsonl`.
    let e1 = writer_a.append_blocking(entry("a1", None)).unwrap();
    assert_eq!(e1, 1);

    // 2. Writer B appends until it rotates `state/journal.jsonl` into a closed segment, stopping
    // immediately so Writer A must create the replacement active file.
    let pad = "b".repeat(1_500);
    let mut b_idx = 0usize;
    while closed_segments(&paths).unwrap().is_empty() {
        writer_b
            .append_blocking(entry(&format!("b-{b_idx}-{pad}"), None))
            .unwrap();
        b_idx += 1;
        assert!(b_idx < 16, "expected rotation within 16 appends");
    }
    let rotated_last_seq = closed_segments(&paths).unwrap().last().unwrap().last_seq;
    assert!(
        !paths.journal_file().exists(),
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
        .append_blocking(entry("a2-fail", None))
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("injected parent dir sync failure"),
        "expected injected parent-dir sync error to propagate, got: {err}"
    );
    assert_eq!(parent_sync_calls.load(Ordering::SeqCst), 1);
    assert!(
        paths.journal_file().exists(),
        "replacement active journal now exists on disk before Writer A retries"
    );

    // 4. Writer A retries after the file already exists: it MUST still perform a fresh `state/`
    // directory sync before acknowledging the durable batch.
    let retried = writer_a.append_blocking(entry("a2-retry", None)).unwrap();
    assert_eq!(parent_sync_calls.load(Ordering::SeqCst), 2);
    assert_eq!(retried, rotated_last_seq + 2);

    assert_eq!(all_seqs(&paths), (1..=retried).collect::<Vec<_>>());
}

#[test]
fn age_retention_dates_a_segment_by_its_last_time_not_by_whether_it_is_an_entry() {
    const NOW: i64 = 1_767_225_600_000;
    const DAY: i64 = 86_400_000;
    let dir = tempfile::tempdir().unwrap();
    let paths = EventPaths::new(&dir.path().join("state"));
    fs::create_dir_all(paths.segments_dir()).unwrap();
    // Four closed segments whose last lines date them but are not entries (no `seq`), each
    // written long ago by the file system's clock: only the time in the line may date them.
    let old = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
    for (first, ms) in [(1, NOW - 40 * DAY), (3, NOW - 40 * DAY), (5, NOW), (7, NOW)] {
        let path = paths
            .segments_dir()
            .join(segment_filename(first, first + 1));
        let text = format!("{{\"seq\":{first},\"ms\":{ms}}}\n{{\"ms\":{ms}}}\n");
        fs::write(&path, text).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old)
            .unwrap();
    }
    let mut options = test_config();
    options.max_segments = 0;
    options.segment_bytes = 1;
    let journal = journal(&paths, options, Some(Arc::new(|| NOW)));
    // A rotating append prunes by age: the two old segments go, the two recent ones stay.
    journal.append_blocking(entry("rotate", None)).unwrap();
    let firsts: Vec<u64> = closed_segments(&paths)
        .unwrap()
        .iter()
        .map(|segment| segment.first_seq)
        .collect();
    assert_eq!(firsts, [5, 7, 9]);
}

#[test]
fn a_line_builder_that_panics_leaves_no_pending_mark_and_the_next_append_goes_on() {
    for sync in [JournalSync::Group, JournalSync::Always] {
        let dir = tempfile::tempdir().unwrap();
        let paths = EventPaths::new(&dir.path().join("state"));
        let mut options = test_config();
        options.sync = sync;
        let journal = journal(&paths, options, None);
        assert_eq!(
            journal
                .append_blocking(entry("first", Some("main")))
                .unwrap(),
            1
        );
        clear_pending_through(&paths, "main", 1).unwrap();
        let panicking = JournalAppend::new(
            |_| panic!("the host could not build its line"),
            Some("main".to_owned()),
        );
        let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            journal.append_blocking(panicking)
        }));
        assert!(unwound.is_err() || unwound.is_ok_and(|result| result.is_err()));
        assert!(
            !has_space_pending(&paths, "main"),
            "{sync:?}: a mark for an entry never written"
        );
        assert_eq!(
            journal
                .append_blocking(entry("next", Some("main")))
                .unwrap(),
            2
        );
        assert_eq!(all_seqs(&paths), [1, 2]);
    }
}

#[test]
fn a_line_holding_a_newline_is_refused_with_no_pending_mark_and_its_seq_unused() {
    let dir = tempfile::tempdir().unwrap();
    let paths = EventPaths::new(&dir.path().join("state"));
    let journal = journal(&paths, test_config(), None);
    let two_lines = JournalAppend::new(
        |seq| format!("{{\"seq\":{seq}}}\n{{}}"),
        Some("main".to_owned()),
    );
    let error = journal.append_blocking(two_lines).unwrap_err().to_string();
    assert!(error.contains("holds a newline"), "{error}");
    assert!(!has_space_pending(&paths, "main"));
    assert_eq!(
        journal
            .append_blocking(entry("next", Some("main")))
            .unwrap(),
        1
    );
    assert_eq!(all_seqs(&paths), [1]);
}

#[test]
fn a_name_that_is_not_a_space_id_is_refused_before_any_stream_is_read() {
    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("events.jsonl"), "not an event\n").unwrap();
    let log = super::super::FileEventLog::new(
        &dir.path().join("state"),
        test_config(),
        projection(),
        None,
    );
    let found = log.check_streams(&["main".to_owned(), "../../outside".to_owned()], true);
    let failure = found.failure.unwrap_or_default();
    assert!(failure.contains("is not a space id"), "{failure}");
    assert_eq!(found.events, 0);
}

#[test]
fn concurrent_writes_and_rotations_preserve_contiguous_reads() {
    let dir = tempfile::tempdir().unwrap();
    let paths = EventPaths::new(&dir.path().join("state"));
    fs::create_dir_all(paths.state_dir()).unwrap();
    let mut cfg = test_config();
    cfg.segment_bytes = 4_096;
    cfg.max_segments = 0;
    cfg.max_age_days = 0;
    cfg.sync = JournalSync::None;

    let journal = Arc::new(journal(&paths, cfg, None));
    let done = Arc::new(AtomicBool::new(false));
    let start = Arc::new(std::sync::Barrier::new(4));
    let mut readers = Vec::new();
    for _ in 0..2 {
        let reader_paths = paths.clone();
        let reader_done = Arc::clone(&done);
        let reader_start = Arc::clone(&start);
        readers.push(std::thread::spawn(move || {
            reader_start.wait();
            let mut reads = 0u64;
            let mut max_seen = 0usize;
            while reads == 0 || !reader_done.load(Ordering::SeqCst) {
                let mut seqs = Vec::new();
                stream_entries_after(
                    &reader_paths,
                    &super::super::test_projection::TestProjection,
                    0,
                    |entry| {
                        seqs.push(entry.seq());
                        Ok::<(), String>(())
                    },
                    |path, error| format!("{}: {error}", path.display()),
                    |path, message| format!("{}: {message}", path.display()),
                )
                .expect("concurrent journal reader must tolerate writes and rotations");
                assert_eq!(
                    seqs,
                    (1..=seqs.len() as u64).collect::<Vec<_>>(),
                    "reader observed a gap or duplicate"
                );
                assert!(
                    seqs.len() >= max_seen,
                    "reader count regressed from {max_seen} to {}",
                    seqs.len()
                );
                max_seen = seqs.len();
                reads += 1;
            }
            reads
        }));
    }

    let pad = "p".repeat(1_200);
    let mut writers = Vec::new();
    for worker in 0..2usize {
        let j = Arc::clone(&journal);
        let payload = pad.clone();
        let writer_start = Arc::clone(&start);
        writers.push(std::thread::spawn(move || {
            writer_start.wait();
            for i in 0..80usize {
                j.append_blocking(entry(&format!("w{worker}-{i}-{payload}"), None))
                    .unwrap();
            }
        }));
    }
    for writer in writers {
        writer.join().unwrap();
    }
    done.store(true, Ordering::SeqCst);
    for reader in readers {
        assert!(reader.join().unwrap() > 0);
    }
    assert!(
        closed_segments(&paths).unwrap().len() >= 15,
        "expected repeated segment rotations"
    );
    assert_eq!(all_seqs(&paths), (1..=160).collect::<Vec<_>>());
}

#[cfg(windows)]
#[test]
fn windows_reader_retries_transient_sharing_violation_and_surfaces_other_errors() {
    use std::os::windows::fs::OpenOptionsExt as _;
    use std::time::{Duration, Instant};

    let dir = tempfile::tempdir().unwrap();
    let paths = EventPaths::new(&dir.path().join("state"));
    fs::create_dir_all(paths.state_dir()).unwrap();
    let mut cfg = test_config();
    cfg.segment_bytes = 10 * 1024 * 1024;
    let journal = journal(&paths, cfg, None);
    for i in 0..3 {
        assert_eq!(
            journal
                .append_blocking(entry(&format!("e{i}"), None))
                .unwrap(),
            i + 1
        );
    }
    // Append an unterminated torn trailing line to verify torn-tail tolerance survives retries.
    {
        let mut active = OpenOptions::new()
            .append(true)
            .open(paths.journal_file())
            .unwrap();
        active.write_all(b"{\"seq\":4,\"torn").unwrap();
    }

    // 1. Transient exclusive holder (share_mode = 0) released after 40 ms: reader retries and
    //    returns all complete entries in order with `stats.torn == true`. Acquire the handle on
    //    the test thread first so an open failure can never strand a barrier wait.
    let active_path = paths.journal_file();
    let exclusive = OpenOptions::new()
        .write(true)
        .share_mode(0)
        .open(&active_path)
        .unwrap();
    let holder = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(40));
        drop(exclusive);
    });
    let mut seqs = Vec::new();
    let stats = stream_entries_after(
        &paths,
        &super::super::test_projection::TestProjection,
        0,
        |entry| {
            seqs.push(entry.seq());
            Ok::<(), io::Error>(())
        },
        |_, error| error,
        |_, message| io::Error::other(message),
    )
    .expect("transient Windows sharing violation must succeed on retry");
    holder.join().unwrap();
    assert_eq!(seqs, [1, 2, 3]);
    assert!(stats.torn, "torn trailing line must still be reported");

    // 2. Persistent exclusive holder past the retry budget still surfaces os error 32.
    {
        let _exclusive = OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(&active_path)
            .unwrap();
        let err = stream_entries_after(
            &paths,
            &super::super::test_projection::TestProjection,
            0,
            |_| Ok::<(), io::Error>(()),
            |_, error| error,
            |_, message| io::Error::other(message),
        )
        .unwrap_err();
        assert_eq!(
            err.raw_os_error(),
            Some(32),
            "persistent sharing violation must surface os error 32, got: {err}"
        );
    }

    // 3. Unrelated I/O error (a directory where state/journal.jsonl is expected -> os error 5)
    //    surfaces immediately without retrying for the sharing-violation budget.
    let bad_dir = tempfile::tempdir().unwrap();
    let bad_paths = EventPaths::new(&bad_dir.path().join("state"));
    fs::create_dir_all(bad_paths.journal_file()).unwrap();
    let started = Instant::now();
    let err = stream_entries_after(
        &bad_paths,
        &super::super::test_projection::TestProjection,
        0,
        |_| Ok::<(), io::Error>(()),
        |_, error| error,
        |_, message| io::Error::other(message),
    )
    .unwrap_err();
    assert_ne!(
        err.raw_os_error(),
        Some(32),
        "unrelated error should not look like sharing violation: {err}"
    );
    assert!(
        started.elapsed() < Duration::from_millis(250),
        "unrelated I/O error must surface immediately without waiting for retry budget, took {:?}",
        started.elapsed()
    );
}
