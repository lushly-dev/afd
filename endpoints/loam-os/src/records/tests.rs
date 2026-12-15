use super::*;

fn machine(id: &str, state: MachineState) -> MachineRecord {
    MachineRecord {
        v: RECORD_VERSION,
        id: id.to_owned(),
        repository: "example-repo".to_owned(),
        branch: "fix/tokens".to_owned(),
        size: Some("standard".to_owned()),
        limits: None,
        image: Some(ImageRecord {
            name: "example-image".to_owned(),
            digest: format!("sha256:{}", "a".repeat(64)),
        }),
        state,
        created_at: Some("2030-02-03T10:00:00Z".to_owned()),
        expires_at: None,
        destroyed_at: None,
        destroyed_by: None,
        reason: None,
        container: Some(crate::runtime::container_name(id)),
        volumes: crate::runtime::machine_volumes(id, "example-repo", "h-0000000000000001"),
        dispatch_id: None,
        stop_pending: false,
        last_run: None,
        settling: None,
        from: None,
        baseline_bytes: BTreeMap::new(),
        checkpointing: None,
    }
}

fn run(id: &str, state: RunState) -> RunRecord {
    RunRecord {
        v: RECORD_VERSION,
        id: id.to_owned(),
        machine: "m-01".to_owned(),
        head: "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3".to_owned(),
        base: Some("0f".repeat(20)),
        tree: None,
        state,
        fault: None,
        failed: None,
        limit: None,
        usage: None,
        reason: None,
        recovered: None,
        steps: vec![StepRecord {
            label: "validate".to_owned(),
            args: vec!["pnpm".to_owned(), "verify".to_owned()],
            env: None,
            timeout_seconds: Some(5400),
            pass_line: None,
            network: "none".to_owned(),
            code: None,
            timed_out: None,
            duration_ms: None,
            log_start: None,
            log_end: None,
            host_env: None,
            connections: None,
        }],
        branch: None,
        size: None,
        image: None,
        outputs: Vec::new(),
        log: None,
        started_at: Some("2030-02-03T10:00:00Z".to_owned()),
        ended_at: None,
        dispatch_id: None,
        log_expired: None,
        stop_unconfirmed: None,
        stop: None,
        base_branch_head: None,
        from: None,
    }
}

#[test]
fn records_survive_a_new_host_process() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::in_state(dir.path());
    assert!(records.machines().unwrap().is_empty());
    assert_eq!(records.run("r-1").unwrap(), None);
    records
        .put_machine(&machine("m-01", MachineState::Ready))
        .unwrap();
    records
        .put_machine(&machine("m-02", MachineState::Busy))
        .unwrap();
    records.put_run(&run("r-1", RunState::Running)).unwrap();
    // Replacing a record keeps one file for it.
    let mut passed = run("r-1", RunState::Passed);
    passed.ended_at = Some("2030-02-03T10:10:00Z".to_owned());
    records.put_run(&passed).unwrap();
    drop(records);

    let again = FileRecords::in_state(dir.path());
    assert_eq!(
        again.root(),
        dir.path().join("loamos").join("records").as_path()
    );
    let machines = again.machines().unwrap();
    assert_eq!(
        machines.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
        ["m-01", "m-02"]
    );
    assert_eq!(machines[1], machine("m-02", MachineState::Busy));
    assert_eq!(again.runs().unwrap(), vec![passed.clone()]);
    assert_eq!(again.run("r-1").unwrap(), Some(passed));
    assert_eq!(
        fs::read_dir(again.root().join("runs")).unwrap().count(),
        1,
        "no temporary file is left"
    );
}

#[test]
fn a_removed_record_is_gone_and_removing_it_again_finds_none() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::in_state(dir.path());
    records
        .put_machine(&machine("m-01", MachineState::Destroyed))
        .unwrap();
    records.put_run(&run("r-1", RunState::Passed)).unwrap();
    assert!(records.remove_run("r-1").unwrap());
    assert!(records.remove_machine("m-01").unwrap());
    assert!(!records.remove_run("r-1").unwrap());
    assert!(!records.remove_machine("m-01").unwrap());
    assert!(records.runs().unwrap().is_empty());
    assert!(records.machines().unwrap().is_empty());
    // An id is never a path here either.
    assert!(records.remove_run("../r-1").is_err());
}

#[test]
fn a_run_still_active_and_a_machine_with_runs_left_are_never_removed() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::in_state(dir.path());
    records
        .put_machine(&machine("m-01", MachineState::Destroyed))
        .unwrap();
    // Cancelled without the runtime confirming its stop: the active index names it (#3240).
    let mut held = run("r-held", RunState::Cancelled);
    held.stop_unconfirmed = Some(true);
    records.put_run(&held).unwrap();
    records.put_run(&run("r-done", RunState::Passed)).unwrap();
    assert!(records.remove_run("r-held").is_err());
    assert!(records.run("r-held").unwrap().is_some());
    // Its machine keeps its record while a run's record of it is left.
    assert!(records.remove_machine("m-01").is_err());
    assert!(records.machine("m-01").unwrap().is_some());
    // The other run goes, and leaves the index with what is left.
    assert!(records.remove_run("r-done").unwrap());
    let ids: Vec<String> = records
        .machine_runs("m-01")
        .unwrap()
        .into_iter()
        .map(|run| run.id)
        .collect();
    assert_eq!(ids, ["r-held"]);
}

#[test]
fn a_record_is_camel_case_json_with_its_version() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::new(dir.path());
    records
        .put_machine(&machine("m-01", MachineState::Ready))
        .unwrap();
    let text = fs::read_to_string(dir.path().join("machines").join("m-01.json")).unwrap();
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["v"], 1);
    assert_eq!(value["for"], "fix/tokens");
    assert_eq!(value["createdAt"], "2030-02-03T10:00:00Z");
    assert_eq!(value["volumes"]["work"], "loam-os-m-01-work");
    assert_eq!(value["volumes"]["downloads"], "loam-os-m-01-downloads");
    assert!(value.get("destroyedBy").is_none());
    assert!(text.ends_with('\n'));
}

#[test]
fn a_crash_before_the_rename_leaves_the_old_record() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::new(dir.path());
    let old = machine("m-01", MachineState::Busy);
    records.put_machine(&old).unwrap();
    // What a crash between the temporary file's write and its rename leaves: a torn
    // temporary file beside the record.
    fs::write(
        dir.path().join("machines").join(".m-01.json.1.0.tmp"),
        b"{\"v\":1,\"id\":\"m-01\",\"sta",
    )
    .unwrap();
    assert_eq!(records.machines().unwrap(), vec![old.clone()]);
    assert_eq!(records.machine("m-01").unwrap(), Some(old));
}

#[test]
fn a_record_that_is_not_one_is_an_error_that_names_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::new(dir.path());
    fs::create_dir_all(dir.path().join("runs")).unwrap();
    fs::write(dir.path().join("runs").join("r-1.json"), b"{\"v\":1").unwrap();
    let error = records.runs().unwrap_err();
    assert!(error.message.contains("r-1.json"), "{error}");
    fs::write(
        dir.path().join("runs").join("r-1.json"),
        b"{\"v\":2,\"id\":\"r-1\"}",
    )
    .unwrap();
    let error = records.run("r-1").unwrap_err();
    assert!(error.message.contains("version 2"), "{error}");
    // A whole record under another record's name, as a hand edit or a copy leaves it.
    fs::write(
        dir.path().join("runs").join("r-1.json"),
        serde_json::to_vec(&run("r-2", RunState::Passed)).unwrap(),
    )
    .unwrap();
    for error in [records.run("r-1").unwrap_err(), records.runs().unwrap_err()] {
        assert!(error.message.contains("not its file's name"), "{error}");
    }
}

#[test]
fn an_id_is_never_a_path() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::new(dir.path());
    for bad in [
        "",
        "../m-01",
        "m/01",
        ".m-01",
        "m_01",
        "M-01",
        "con",
        "nul",
        "m01",
        &format!("m-{}", "1".repeat(63)),
    ] {
        assert!(records.machine(bad).is_err(), "{bad}");
        assert!(
            records
                .put_machine(&machine(bad, MachineState::Ready))
                .is_err(),
            "{bad}"
        );
    }
}

#[test]
fn a_write_that_fails_leaves_no_temporary_file() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::new(dir.path());
    let old = machine("m-01", MachineState::Ready);
    records.put_machine(&old).unwrap();
    // A directory where the record's file goes cannot be renamed over.
    let blocked = FileRecords::new(dir.path().join("blocked"));
    fs::create_dir_all(
        dir.path()
            .join("blocked")
            .join("machines")
            .join("m-01.json"),
    )
    .unwrap();
    assert!(blocked.put_machine(&old).is_err());
    let left: Vec<_> = fs::read_dir(dir.path().join("blocked").join("machines"))
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(left, ["m-01.json"]);
}

#[test]
fn states_read_as_the_commands_name_them() {
    assert_eq!(
        serde_json::to_value(RunState::TimedOut).unwrap(),
        "timed-out"
    );
    assert_eq!(
        serde_json::to_value(RunState::OverLimit).unwrap(),
        "over-limit"
    );
    assert_eq!(
        serde_json::to_value(MachineState::Destroyed).unwrap(),
        "destroyed"
    );
    assert!(!MachineState::Destroyed.is_active());
    assert!(MachineState::Broken.is_active());
    assert!(RunState::Lost.is_final());
    assert!(!RunState::Running.is_final());
}

#[test]
fn machine_runs_reads_only_that_machines_runs_with_many_retained_runs() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::new(dir.path());
    for machine_idx in 0..20 {
        let m = format!("m-other{machine_idx:02}");
        for run_idx in 0..10 {
            let mut r = run(
                &format!("r-o{machine_idx:02}-{run_idx:02}"),
                RunState::Passed,
            );
            r.machine.clone_from(&m);
            records.put_run(&r).unwrap();
        }
    }
    let mut mine_a = run("r-mine01", RunState::Passed);
    mine_a.machine = "m-target".to_owned();
    let mut mine_b = run("r-mine02", RunState::Running);
    mine_b.machine = "m-target".to_owned();
    records.put_run(&mine_a).unwrap();
    records.put_run(&mine_b).unwrap();

    // Reading `m-target` reads only its 2 runs, not the 200 retained runs on other machines.
    let before = records.record_reads();
    let found = records.machine_runs("m-target").unwrap();
    let after = records.record_reads();
    assert_eq!(found, vec![mine_a, mine_b]);
    assert_eq!(after - before, 2);

    // Reading a machine with no runs does 0 run record reads.
    let before = records.record_reads();
    assert!(records.machine_runs("m-empty").unwrap().is_empty());
    assert_eq!(records.record_reads() - before, 0);
}

#[test]
fn an_unindexed_workspace_backfills_once_and_skips_missing_files() {
    let dir = tempfile::tempdir().unwrap();
    // Write raw run files without a `by-machine/` directory (upgraded workspace).
    let runs_dir = dir.path().join("runs");
    fs::create_dir_all(&runs_dir).unwrap();
    let mut r1 = run("r-legacy1", RunState::Passed);
    r1.machine = "m-01".to_owned();
    let mut r2 = run("r-legacy2", RunState::Passed);
    r2.machine = "m-02".to_owned();
    fs::write(
        runs_dir.join("r-legacy1.json"),
        serde_json::to_vec_pretty(&r1).unwrap(),
    )
    .unwrap();
    fs::write(
        runs_dir.join("r-legacy2.json"),
        serde_json::to_vec_pretty(&r2).unwrap(),
    )
    .unwrap();

    let records = FileRecords::new(dir.path());
    assert_eq!(records.machine_runs("m-01").unwrap(), vec![r1.clone()]);
    assert!(dir.path().join("by-machine").is_dir());

    // Subsequent look reads only m-01's 1 run.
    let before = records.record_reads();
    assert_eq!(records.machine_runs("m-01").unwrap(), vec![r1]);
    assert_eq!(records.record_reads() - before, 1);

    // Removing a run file (as host-prune or a mid-write crash does) is skipped cleanly.
    fs::remove_file(runs_dir.join("r-legacy1.json")).unwrap();
    assert!(records.machine_runs("m-01").unwrap().is_empty());
    records.rebuild_index().unwrap();
    assert!(!dir.path().join("by-machine").join("m-01.json").exists());
    assert_eq!(records.machine_runs("m-02").unwrap(), vec![r2]);
}

#[test]
fn an_interrupted_backfill_retries_until_ready_marker_exists() {
    let dir = tempfile::tempdir().unwrap();
    let runs_dir = dir.path().join("runs");
    fs::create_dir_all(&runs_dir).unwrap();
    // Simulate a crash right after creating `by-machine/` before writing its `.ready` marker.
    fs::create_dir_all(dir.path().join("by-machine")).unwrap();
    let mut r1 = run("r-legacy1", RunState::Running);
    r1.machine = "m-01".to_owned();
    let mut r2 = run("r-legacy2", RunState::Passed);
    r2.machine = "m-02".to_owned();
    fs::write(
        runs_dir.join("r-legacy1.json"),
        serde_json::to_vec_pretty(&r1).unwrap(),
    )
    .unwrap();
    fs::write(
        runs_dir.join("r-legacy2.json"),
        serde_json::to_vec_pretty(&r2).unwrap(),
    )
    .unwrap();

    let records = FileRecords::new(dir.path());
    assert_eq!(records.machine_runs("m-01").unwrap(), vec![r1.clone()]);
    assert_eq!(
        records.active_machine_runs("m-01").unwrap(),
        vec![r1.clone()]
    );
    assert_eq!(records.machine_runs("m-02").unwrap(), vec![r2]);
    assert!(records.active_machine_runs("m-02").unwrap().is_empty());
    assert_eq!(
        fs::read(dir.path().join("by-machine").join(".ready")).unwrap(),
        b"v2\n"
    );

    // An older v1 `.ready` marker (`1\n`) without `active/` also triggers a full backfill.
    let _ = fs::remove_dir_all(dir.path().join("active"));
    fs::write(dir.path().join("by-machine").join(".ready"), b"1\n").unwrap();
    assert_eq!(records.active_machine_runs("m-01").unwrap(), vec![r1]);
    assert_eq!(
        fs::read(dir.path().join("by-machine").join(".ready")).unwrap(),
        b"v2\n"
    );
}

#[test]
fn usage_keeps_the_larger_peaks_and_kills_and_the_latest_disk() {
    let first = UsageRecord {
        disk_bytes: Some(10),
        peak_memory_bytes: Some(17_179_869_184),
        peak_anon_bytes: Some(6_000_000_000),
        oom_kills: Some(0),
    };
    let later = UsageRecord {
        disk_bytes: Some(4),
        peak_memory_bytes: Some(17_000_000_000),
        peak_anon_bytes: Some(4_000_000_000),
        oom_kills: Some(1),
    };
    assert_eq!(
        first.then(later),
        UsageRecord {
            disk_bytes: Some(4),
            peak_memory_bytes: Some(17_179_869_184),
            peak_anon_bytes: Some(6_000_000_000),
            oom_kills: Some(1),
        }
    );
    // A measure that read no memory leaves what earlier ones found.
    let disk_only = UsageRecord {
        disk_bytes: Some(5),
        ..UsageRecord::default()
    };
    assert_eq!(first.then(disk_only).peak_anon_bytes, Some(6_000_000_000));
    assert_eq!(first.then(disk_only).oom_kills, Some(0));
}

#[test]
fn a_usage_recorded_before_the_anon_peak_still_loads() {
    let old: UsageRecord =
        serde_json::from_str(r#"{"diskBytes":1,"peakMemoryBytes":17179869184}"#).unwrap();
    assert_eq!(old.peak_anon_bytes, None);
    assert_eq!(old.oom_kills, None);
    let new = serde_json::to_string(&UsageRecord {
        peak_anon_bytes: Some(2),
        oom_kills: Some(0),
        ..UsageRecord::default()
    })
    .unwrap();
    assert_eq!(new, r#"{"peakAnonBytes":2,"oomKills":0}"#);
}

fn checkpoint(id: &str) -> CheckpointRecord {
    CheckpointRecord {
        v: RECORD_VERSION,
        id: id.to_owned(),
        repository: "example-repo".to_owned(),
        head: "1e".repeat(20),
        base: "1e".repeat(20),
        image: ImageRecord {
            name: "example-image".to_owned(),
            digest: format!("sha256:{}", "a".repeat(64)),
        },
        digest: Some(format!("sha256:{}", "c".repeat(64))),
        size_bytes: Some(50_000_000_000),
        mount_bytes: BTreeMap::new(),
        volumes: crate::runtime::checkpoint_volumes(id),
        machine: Some("m-main".to_owned()),
        run: Some("r-30".to_owned()),
        dispatch_id: Some("d-checkpoint-1".to_owned()),
        created_at: Some("2030-02-03T10:00:00Z".to_owned()),
        state: CheckpointState::Ready,
    }
}

#[test]
fn checkpoint_records_survive_restart_serialize_camel_case_and_remove_cleanly() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::in_state(dir.path());
    assert!(records.checkpoints().unwrap().is_empty());
    assert_eq!(records.checkpoint("c-1").unwrap(), None);

    let first = checkpoint("c-01");
    let mut second = checkpoint("c-02");
    second.dispatch_id = Some("d-checkpoint-2".to_owned());
    second.state = CheckpointState::Creating;
    second.digest = None;
    records.put_checkpoint(&first).unwrap();
    records.put_checkpoint(&second).unwrap();
    drop(records);

    let again = FileRecords::in_state(dir.path());
    assert_eq!(
        again.checkpoints().unwrap(),
        vec![first.clone(), second.clone()]
    );
    assert_eq!(again.checkpoint("c-01").unwrap(), Some(first.clone()));
    assert_eq!(
        checkpoint_of_dispatch(&again, "d-checkpoint-2").unwrap(),
        Some(second)
    );
    assert_eq!(checkpoint_of_dispatch(&again, "d-none").unwrap(), None);

    let text = fs::read_to_string(again.root().join("checkpoints").join("c-01.json")).unwrap();
    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(value["v"], 1);
    assert_eq!(value["sizeBytes"], 50_000_000_000_u64);
    assert_eq!(value["dispatchId"], "d-checkpoint-1");
    assert_eq!(value["createdAt"], "2030-02-03T10:00:00Z");
    assert_eq!(value["volumes"]["work"], "loam-os-cp-c-01-work");

    assert!(again.remove_checkpoint("c-01").unwrap());
    assert!(!again.remove_checkpoint("c-01").unwrap());
    assert_eq!(again.checkpoint("c-01").unwrap(), None);
    assert!(again.checkpoint("../c-01").is_err());
    assert!(again.remove_checkpoint("../c-01").is_err());

    // A checkpoint record missing `state` fails to load rather than defaulting to `ready`.
    let missing_state = serde_json::json!({
        "v": RECORD_VERSION,
        "id": "c-bad",
        "repository": "example-repo",
        "head": "1e".repeat(20),
        "base": "1e".repeat(20),
        "image": { "name": "example-image", "digest": format!("sha256:{}", "a".repeat(64)) },
    });
    fs::write(
        again.root().join("checkpoints").join("c-bad.json"),
        serde_json::to_vec(&missing_state).unwrap(),
    )
    .unwrap();
    assert!(again.checkpoint("c-bad").is_err());
    assert_eq!(CheckpointState::default(), CheckpointState::Creating);
}

#[test]
fn machine_from_checkpointing_and_run_base_branch_head_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let records = FileRecords::in_state(dir.path());
    let mut m = machine("m-warm", MachineState::Ready);
    m.from = Some(FromRecord {
        checkpoint: "c-main".to_owned(),
        head: "1e".repeat(20),
    });
    m.checkpointing = Some("c-next".to_owned());
    records.put_machine(&m).unwrap();

    let mut r = run("r-base", RunState::Passed);
    r.base_branch_head = Some("1e".repeat(20));
    records.put_run(&r).unwrap();

    let loaded_m = records.machine("m-warm").unwrap().unwrap();
    assert_eq!(loaded_m, m);
    let m_json: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(records.root().join("machines").join("m-warm.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(m_json["from"]["checkpoint"], "c-main");
    assert_eq!(m_json["checkpointing"], "c-next");

    let loaded_r = records.run("r-base").unwrap().unwrap();
    assert_eq!(loaded_r, r);
    let r_json: serde_json::Value = serde_json::from_str(
        &fs::read_to_string(records.root().join("runs").join("r-base.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(r_json["baseBranchHead"], "1e".repeat(20));
}
