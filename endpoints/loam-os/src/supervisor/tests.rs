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
