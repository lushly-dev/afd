//! The supervisor's unit tests.

use super::*;

#[test]
fn the_places_of_runs_that_could_not_be_settled_are_kept_for_the_newest_few() {
    let (supervision, _supervisor) = supervision(Arc::default());
    for n in 0..=UNSETTLED_KEPT {
        let id = format!("r-{n}");
        supervision.set_step_log(&id, "validate", 0, Some(1));
        supervision.keep_unsettled(&id);
    }
    // The oldest is forgotten; the newest are kept.
    assert_eq!(supervision.step_log("r-0", "validate"), None);
    let newest = format!("r-{UNSETTLED_KEPT}");
    assert_eq!(
        supervision.step_log(&newest, "validate"),
        Some((0, Some(1)))
    );
    assert_eq!(locked(&supervision.shared).logs.len(), UNSETTLED_KEPT);
}

#[test]
fn the_machines_own_quota_comes_first_whichever_measure_found_it() {
    let disk = Some(Breach::Disk(21));
    let host = Some(Breach::HostDisk);
    // A full disk while it ran, then past its quota at its end: the branch's.
    assert_eq!(judge(host, disk, false), disk);
    assert_eq!(judge(disk, host, true), disk);
    assert_eq!(judge(host, None, false), host);
    // A full disk found only at its end counts for a step that failed.
    assert_eq!(judge(None, host, true), host);
    assert_eq!(judge(None, host, false), None);
    assert_eq!(judge(None, None, true), None);
}

#[test]
fn a_network_faults_reason_names_a_few_hosts_and_stays_short() {
    let unreachable = (0..20)
        .map(|index| crate::network::Reach {
            host: format!("{}{index}.example", "h".repeat(240)),
            port: 443,
            count: 1,
        })
        .collect();
    let connections = Connections {
        unreachable,
        ..Connections::default()
    };
    let mut observed = Observed {
        state: RunState::Failed,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        stop_unconfirmed: false,
        stop: None,
        container_id: None,
        tree: None,
        steps: Vec::new(),
        outputs: Vec::new(),
        log: PathBuf::new(),
    };
    network_fault(&mut observed, "install", &connections);
    let reason = observed.reason.unwrap();
    assert_eq!(observed.fault, Some("network"));
    assert!(reason.len() < 1_000, "{} characters", reason.len());
    assert!(reason.contains("17 more"), "{reason}");
}

#[test]
fn a_kill_is_claimed_only_against_a_count_known_before_the_step() {
    let after = Memory {
        oom_kills: 1,
        peak_bytes: None,
        anon_bytes: None,
    };
    assert!(killed_at_limit(Some(0), Some(&after)));
    // An earlier step's kill, which that step survived.
    assert!(!killed_at_limit(Some(1), Some(&after)));
    // No count before the step, and none after: nothing is claimed.
    assert!(!killed_at_limit(None, Some(&after)));
    assert!(!killed_at_limit(Some(0), None));
}

#[test]
fn a_rebuild_clears_only_the_requests_it_answered() {
    let (supervision, _supervisor) = supervision(Arc::default());
    supervision.defer("r-1", crate::recover::LOST_TO_RUNTIME);
    let seen = supervision.requested();
    // A run let go while that rebuild ran asks again.
    supervision.defer("r-2", crate::recover::LOST_TO_MACHINE);
    supervision.rebuilt(false, true, seen);
    assert!(supervision.rebuild_due(), "the later request stands");
    let seen = supervision.requested();
    supervision.rebuilt(false, true, seen);
    assert!(!supervision.rebuild_due());
    // One that did not answer leaves it due.
    supervision.defer("r-3", crate::recover::LOST_TO_RUNTIME);
    supervision.rebuilt(false, false, supervision.requested());
    assert!(supervision.rebuild_due());
    assert_eq!(
        supervision.deferred_reason("r-2"),
        Some(crate::recover::LOST_TO_MACHINE)
    );
}

#[test]
fn a_settles_reason_is_cut_to_what_run_settle_takes() {
    let long = "x".repeat(REASON_MAX * 3);
    let cut = bounded(&long, REASON_MAX);
    assert_eq!(cut.chars().count(), REASON_MAX);
    assert!(cut.ends_with('…'));
    assert_eq!(bounded("short", REASON_MAX), "short");
    let mut observed = Observed {
        state: RunState::Failed,
        fault: Some("host"),
        failed: None,
        limit: None,
        usage: None,
        reason: Some(long),
        stop_unconfirmed: false,
        stop: None,
        container_id: None,
        tree: None,
        steps: Vec::new(),
        outputs: Vec::new(),
        log: PathBuf::new(),
    };
    observed.failed = None;
    let input = observed.into_input("r-1");
    assert_eq!(
        input["reason"].as_str().unwrap().chars().count(),
        REASON_MAX
    );
}

#[test]
fn a_pass_line_is_found_only_at_a_lines_start_and_within_the_steps_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("run.log");
    // A long first line ends just past the reader's 8 KB, so the pass line straddles a refill.
    let before = format!("{}\n", "x".repeat(8190));
    let text = format!("{before}[verify] summary\n  pass  1s  check\nmid [verify] summary\n");
    std::fs::write(&log, &text).unwrap();
    let end = text.len() as u64;
    assert!(printed(&log, 0, end, "[verify] summary").unwrap());
    // Only the step's own bytes count: the same line before `start` is not its.
    let after = before.len() as u64 + "[verify] summary\n".len() as u64;
    assert!(!printed(&log, after, end, "[verify] summary").unwrap());
    // Not at a line's start, it does not count; nor does a line cut short by `end`.
    assert!(!printed(&log, 0, before.len() as u64 + 8, "[verify] summary").unwrap());
    assert!(!printed(&log, 0, end, "summary").unwrap());
}

#[test]
fn a_pass_line_ending_in_crlf_counts_and_an_unreadable_log_is_an_error() {
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("run.log");
    std::fs::write(&log, "plan\r\n[verify] summary\r\n").unwrap();
    assert!(printed(&log, 0, 64, "[verify] summary").unwrap());
    assert!(printed(&dir.path().join("missing.log"), 0, 64, "[verify] summary").is_err());
}

#[test]
fn a_missing_pass_line_is_the_branchs_unless_the_machine_cannot_be_reached() {
    let observed = || Observed {
        state: RunState::Running,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        stop_unconfirmed: false,
        stop: None,
        tree: None,
        steps: Vec::new(),
        outputs: Vec::new(),
        log: PathBuf::new(),
        container_id: None,
    };
    let step = crate::records::StepRecord {
        label: "validate".to_owned(),
        args: vec!["pnpm".to_owned(), "verify".to_owned()],
        env: None,
        timeout_seconds: None,
        pass_line: Some("[verify] summary".to_owned()),
        network: "none".to_owned(),
        code: Some(0),
        timed_out: None,
        duration_ms: None,
        log_start: None,
        log_end: None,
        host_env: None,
        connections: None,
    };
    let mut branch = observed();
    pass_line::settle(&mut branch, &step, None);
    assert_eq!(branch.state, RunState::Failed);
    assert_eq!(branch.fault, Some("branch"));
    assert_eq!(branch.failed.as_deref(), Some("validate"));
    assert!(branch.reason.unwrap().contains("`[verify] summary`"));

    let mut host = observed();
    pass_line::settle(
        &mut host,
        &step,
        Some(RuntimeError::new("no such container")),
    );
    assert_eq!(host.state, RunState::Failed);
    assert_eq!(host.fault, Some("host"));
    assert!(host.reason.unwrap().contains("no such container"));
}

#[test]
fn a_settle_stays_held_while_the_beat_tries_to_write_it() {
    let (supervision, _supervisor) = supervision(Arc::default());
    supervision.retry_later("r-1", json!({ "id": "r-1" }));
    let batch = supervision.take_retries();
    assert_eq!(batch.len(), 1);
    // The write is still outstanding, even though the queue is empty.
    assert_eq!(supervision.settles_held(), 1);
}
