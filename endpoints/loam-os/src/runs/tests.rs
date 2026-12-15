//! The run commands' unit tests.

use super::*;

/// `run-log` with `input` over a host whose supervisor holds the run `r-live` in its first
/// step, `a`, with `before_b` written to the log; the stand-in supervisor ends `a` and lets
/// step `b` write `then` right after `run-log` has read `a`'s place. The result, and how many
/// log paths the call made.
fn log_while_a_step_ends(input: Value, before_b: &str, then: &'static str) -> (Value, usize) {
    use crate::records::{FileRecords, RECORD_VERSION, RunRecord, RunState, StepRecord};
    let dir = tempfile::tempdir().unwrap();
    let dirs = Dirs::in_state(dir.path());
    let log = dirs.log("r-live");
    std::fs::create_dir_all(log.parent().unwrap()).unwrap();
    std::fs::write(&log, before_b).unwrap();
    let step = |label: &str| StepRecord {
        label: label.to_owned(),
        args: vec!["true".to_owned()],
        env: None,
        timeout_seconds: None,
        pass_line: None,
        network: "none".to_owned(),
        host_env: None,
        code: None,
        timed_out: None,
        duration_ms: None,
        log_start: None,
        log_end: None,
        connections: None,
    };
    let records: Arc<dyn Records> = Arc::new(FileRecords::new(dir.path().join("records")));
    records
        .put_run(&RunRecord {
            v: RECORD_VERSION,
            id: "r-live".to_owned(),
            machine: "m-live".to_owned(),
            head: "0".repeat(40),
            base: None,
            tree: None,
            state: RunState::Running,
            fault: None,
            failed: None,
            limit: None,
            usage: None,
            reason: None,
            recovered: None,
            steps: vec![step("a"), step("b")],
            branch: None,
            size: None,
            image: None,
            outputs: Vec::new(),
            log: Some(log.to_string_lossy().into_owned()),
            started_at: None,
            ended_at: None,
            dispatch_id: None,
            log_expired: None,
            stop_unconfirmed: None,
            stop: None,
            base_branch_head: None,
            from: None,
        })
        .unwrap();
    let (supervision, _supervisor) = crate::supervisor::supervision(Arc::default());
    let a_ends = u64::try_from(before_b.len()).unwrap();
    supervision.set_step_log("r-live", "a", 0, None);
    let (moved, path) = (Arc::clone(&supervision), log.clone());
    *supervision.after_step_log.lock().unwrap() = Some(Box::new(move || {
        moved.set_step_log("r-live", "a", 0, Some(a_ends));
        moved.set_step_log("r-live", "b", a_ends, None);
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        std::io::Write::write_all(&mut file, then.as_bytes()).unwrap();
    }));
    let config = Config::from_value(json!({})).unwrap();
    let runtime: Arc<dyn Runtime> = Arc::new(crate::runtime::CliRuntime::new(
        "docker",
        "docker",
        std::time::Duration::from_secs(1),
    ));
    let source: Arc<dyn Source> = Arc::new(crate::source::GitMirror::new(
        dir.path().join("mirrors"),
        std::collections::BTreeMap::new(),
        Arc::new(Mutex::new(())),
    ));
    let lock = Arc::new(Mutex::new(()));
    let runs = Runs {
        config: &config,
        runtime: &runtime,
        records,
        source,
        supervision: Some(&supervision),
        dirs: Some(dirs),
        lock: &lock,
        host: "h-0000000000000001",
        waits: &crate::runs::WaitTurns::default(),
    };
    let made = crate::supervisor::LOG_PATHS.with(std::cell::Cell::get);
    let result = runs.log(input).into_value();
    let made = crate::supervisor::LOG_PATHS.with(std::cell::Cell::get) - made;
    (result, made)
}

#[test]
fn a_steps_page_never_holds_the_next_steps_lines_as_it_ends() {
    let (result, _) = log_while_a_step_ends(
        json!({ "id": "r-live", "step": "a" }),
        "a1\na2\n",
        "b1\nb2\n",
    );
    assert_eq!(result["success"], true, "{result}");
    assert_eq!(result["data"]["lines"], json!(["a1", "a2"]), "{result}");
}

#[test]
fn an_id_no_run_can_have_makes_no_path() {
    // A run's id makes its log's path.
    let (result, made) = log_while_a_step_ends(json!({ "id": "r-live", "step": "a" }), "a1\n", "");
    assert_eq!(result["success"], true, "{result}");
    assert!(made > 0, "the count sees a path made");
    for id in [
        "../../journal",
        "r-1/../../x",
        "r-1\\..\\x",
        "..",
        "/etc/passwd",
    ] {
        let (result, made) = log_while_a_step_ends(json!({ "id": id, "step": "a" }), "a1\n", "");
        assert_eq!(result["error"]["code"], "NOT_FOUND", "{id}: {result}");
        assert_eq!(made, 0, "{id}: a path was made");
    }
}

#[test]
fn an_open_steps_range_ends_where_the_log_ended_before_its_place_was_read() {
    // Step A started at 10 and had written to 40 when its place was read (still open); then A
    // ended at 40 and step B wrote to 90 before the log's length was read again.
    let live_a = Some((10, None));
    assert_eq!(step_range((None, None), live_a, Some(40), 90), (10, 40));
    // Read after A ended, its place is closed, whatever B has written since.
    assert_eq!(
        step_range((None, None), Some((10, Some(40))), Some(90), 120),
        (10, 40)
    );
    // Once settled the record says, and a cut-short log bounds it.
    assert_eq!(step_range((Some(10), Some(40)), None, None, 30), (10, 30));
    // With no place and no record, nothing.
    assert_eq!(step_range((None, None), None, Some(90), 90), (0, 0));
    // A start past what the log held then is cut to it.
    assert_eq!(
        step_range((None, None), Some((50, None)), Some(40), 90),
        (40, 40)
    );
}

#[test]
fn only_a_relative_path_without_a_climb_is_inside_the_workspace() {
    for good in [
        ".git/afd-verify-record.json",
        "screens.zip",
        "./out/a.txt",
        "a//b",
    ] {
        assert!(inside_workspace(good), "{good}");
    }
    for bad in [
        "/etc/hostname",
        "../build/secrets.txt",
        "a/../../b",
        "",
        ".",
        "\\x",
        "a\nb",
    ] {
        assert!(!inside_workspace(bad), "{bad}");
    }
}

#[test]
fn a_log_is_paged_and_tailed_by_byte_position() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("r.log");
    std::fs::write(&path, "one\ntwo\r\nthree\nfour\nfive").unwrap();
    let size = std::fs::metadata(&path).unwrap().len();
    let (lines, next) = page(&path, 0, size, 2);
    assert_eq!(lines, ["one", "two"]);
    let (lines, next) = page(&path, next.unwrap(), size, 10);
    assert_eq!(lines, ["three", "four", "five"]);
    assert_eq!(next, None);
    assert_eq!(tail(&path, 4, 15), ["two", "three"]);
    // A log with no newline is read a bounded piece at a time, and the cursor moves on.
    std::fs::write(&path, "y".repeat(40_000)).unwrap();
    let (lines, next) = page(&path, 0, 40_000, 1);
    assert_eq!(lines.len(), 1);
    assert_eq!(next, Some(LINE_BYTES));
    let long = "x".repeat(LINE_MAX + 5);
    std::fs::write(&path, format!("{long}\n")).unwrap();
    let (lines, _) = page(&path, 0, std::fs::metadata(&path).unwrap().len(), 1);
    assert_eq!(lines[0].chars().count(), LINE_MAX + 1);
}

#[test]
fn waits_leave_one_turn_and_give_their_place_back() {
    // One turn, which run-settle needs: no wait waits (#4276).
    assert_eq!(WaitTurns::leaving_one_of(1).take().err(), Some(0));
    // Two turns: one wait waits, a second is refused while it does, and its place comes back.
    let two = WaitTurns::leaving_one_of(2);
    let first = two.take().expect("the first wait waits");
    assert_eq!(two.take().err(), Some(1));
    drop(first);
    assert!(two.take().is_ok());
    // A plugin not installed in a workspace has no bound.
    let free = WaitTurns::default();
    let _one = free.take().expect("unbounded");
    let _two = free.take().expect("unbounded");
}
