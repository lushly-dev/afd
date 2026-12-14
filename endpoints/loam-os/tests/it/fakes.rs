//! The fakes answer what they are told: M0's unit test of `FakeRuntime`, moved out of `src/` with
//! it and extended to every method the harness relies on.
use std::collections::BTreeMap;
use std::time::Duration;

use loam_os_host::records::Records;
use loam_os_host::runtime::{
    CheckpointMount, CheckpointSpec, CloneCheckpointSpec, ContainerSpec, Mount, Runtime, StepSpec,
};
use loam_os_host::source::Source;

use crate::support::fakes::{FakeRuntime, FakeSource, MemoryRecords, StepScript};

const HOST: &str = "h-0000000000000001";

fn spec(name: &str, volume: &str) -> ContainerSpec {
    ContainerSpec {
        name: name.to_owned(),
        machine: "m-1".to_owned(),
        host: HOST.to_owned(),
        image: "session@sha256:abc".to_owned(),
        cpus: 2.0,
        memory_gb: 4.0,
        mounts: vec![Mount {
            volume: volume.to_owned(),
            target: "/work".to_owned(),
        }],
        user: None,
        made_by: None,
    }
}

fn step(timeout_ms: u64) -> StepSpec {
    StepSpec {
        run: "r-1".to_owned(),
        label: "validate".to_owned(),
        args: vec!["pnpm".to_owned(), "verify".to_owned()],
        env: BTreeMap::new(),
        workdir: None,
        timeout: Duration::from_millis(timeout_ms),
    }
}

#[test]
fn the_fake_runtime_answers_what_it_is_told() {
    let fake = FakeRuntime::reachable("fake", "1.0");
    assert_eq!(fake.kind(), "fake");
    assert_eq!(fake.version().unwrap(), "1.0");
    fake.set_version(None);
    assert!(fake.version().is_err());
    assert!(fake.labelled(HOST).is_err());
    fake.set_version(Some("1.1"));
    assert_eq!(fake.version().unwrap(), "1.1");

    // A container needs its volumes; both carry the machine's label.
    assert!(fake.create_container(&spec("c", "v")).is_err());
    fake.create_volume("v", "m-1", HOST, None).unwrap();
    // Making it again keeps it, as Docker does.
    fake.create_volume("v", "m-1", HOST, None).unwrap();
    fake.create_container(&spec("c", "v")).unwrap();
    assert_eq!(fake.machine_of("c").as_deref(), Some("m-1"));
    assert_eq!(fake.machine_of("v").as_deref(), Some("m-1"));
    let labelled = fake.labelled(HOST).unwrap();
    assert_eq!(labelled.containers, ["c"]);
    assert_eq!(labelled.volumes, ["v"]);
    // Another workspace's are listed apart, and not removed by this one.
    let theirs = fake.labelled("h-ffffffffffffffff").unwrap();
    assert!(theirs.containers.is_empty());
    assert_eq!(theirs.other_containers, ["c"]);
    assert!(!fake.remove_container("c", "h-ffffffffffffffff").unwrap());
    assert!(!fake.remove_volume("v", "h-ffffffffffffffff").unwrap());
    fake.set_labelled_error(Some("ps timed out"));
    assert_eq!(fake.labelled(HOST).unwrap_err().message, "ps timed out");
    fake.set_labelled_error(None);

    // Steps play their scripts in order, write their logs, and a hanging one is killed.
    fake.script(
        "c",
        [
            StepScript {
                code: Some(1),
                duration_ms: 187_000,
                log: vec!["FAIL parser.test.ts".to_owned()],
                memory_bytes: Some(3 << 30),
                ..StepScript::default()
            },
            StepScript {
                hangs: true,
                ..StepScript::default()
            },
        ],
    );
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("log");
    let failed = fake.run_step("c", &step(1000), &log).unwrap();
    assert_eq!(failed.code, Some(1));
    assert_eq!(failed.duration, Duration::from_millis(187_000));
    assert_eq!(fake.usage("c").unwrap().memory_bytes, 3 << 30);
    let hung = fake.run_step("c", &step(1000), &log).unwrap();
    assert!(hung.timed_out);
    assert_eq!(hung.duration, Duration::from_millis(1000));
    let passed = fake.run_step("c", &step(1000), &log).unwrap();
    assert_eq!(passed.code, Some(0));
    assert_eq!(
        std::fs::read_to_string(&log).unwrap(),
        "FAIL parser.test.ts\n"
    );
    loam_os_host::runtime::stop_container(&fake, "c", HOST).unwrap();
    // The hung step's timeout ended only its `exec`, as the runtime's does: the one stop is the
    // caller's.
    assert_eq!(fake.stopped(), ["c"]);
    assert!(fake.run_step("gone", &step(1000), &log).is_err());
    assert!(loam_os_host::runtime::stop_container(&fake, "gone", HOST).is_err());
    assert!(fake.usage("gone").is_err());

    // Disk counts what it holds; removing is true once and false after.
    fake.hold_volume("big", "m-2", 48_000_000_000);
    fake.hold_container("left", "m-2", 2_000_000_000);
    assert_eq!(fake.disk().unwrap().total(), 50_000_000_000);
    assert!(fake.remove_container("c", HOST).unwrap());
    assert!(!fake.remove_container("c", HOST).unwrap());
    assert!(fake.remove_volume("v", HOST).unwrap());
    assert!(!fake.remove_volume("v", HOST).unwrap());

    let down = FakeRuntime::unreachable("docker", "The container runtime is not running.");
    assert_eq!(
        down.version().unwrap_err().message,
        "The container runtime is not running."
    );
    assert!(down.create_volume("v", "m", HOST, None).is_err());
    assert!(down.disk().is_err());
}

#[test]
fn the_fakes_stops_go_through_the_owned_inspection_by_each_containers_own_id() {
    let fake = std::sync::Arc::new(FakeRuntime::reachable("fake", "1.0"));
    fake.create_volume("v", "m-1", HOST, None).unwrap();
    fake.create_container(&spec("c", "v")).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("validate.log");
    // A timeout ends only the step's `exec`, as the runtime's does: nothing is stopped there, and
    // the caller's stop, whose inspection fails, stops nothing either.
    fake.script(
        "c",
        [StepScript {
            hangs: true,
            ..StepScript::default()
        }],
    );
    fake.release_steps();
    fake.fail_inspections(Some("container inspect timed out"));
    let hung = fake.run_step("c", &step(100), &log).unwrap();
    assert!(hung.timed_out);
    assert_eq!(hung.stop_error, None, "{hung:?}");
    assert!(fake.stopped().is_empty(), "{:?}", fake.stopped());
    assert!(loam_os_host::runtime::stop_container(fake.as_ref(), "c", HOST).is_err());
    assert!(fake.stopped().is_empty(), "{:?}", fake.stopped());
    fake.fail_inspections(None);
    // A restart held after its inspection, while another container is made at the name, finds
    // no container of the inspected id: the new one is never restarted.
    fake.hold_the_next_stop();
    let stopping = std::thread::spawn({
        let fake = std::sync::Arc::clone(&fake);
        move || loam_os_host::runtime::stop_container(fake.as_ref(), "c", HOST)
    });
    assert!(fake.wait_for_the_held_stop(Duration::from_secs(10)));
    fake.forget_container("c");
    fake.hold_container("c", "m-1", 0);
    fake.let_the_held_stop_go();
    assert!(stopping.join().unwrap().is_err());
    assert!(fake.stopped().is_empty(), "{:?}", fake.stopped());
    // Disarming a pending hold before any stop arrives clears both the hold and its skip count.
    fake.hold_a_later_stop(1);
    fake.let_the_held_stop_go();
    fake.hold_the_next_stop();
    let stopping = std::thread::spawn({
        let fake = std::sync::Arc::clone(&fake);
        move || loam_os_host::runtime::stop_container(fake.as_ref(), "c", HOST)
    });
    assert!(fake.wait_for_the_held_stop(Duration::from_secs(10)));
    fake.let_the_held_stop_go();
    stopping.join().unwrap().unwrap();
    assert_eq!(fake.stopped(), ["c"]);
    fake.hold_the_next_stop();
    fake.let_the_held_stop_go();
    loam_os_host::runtime::stop_container(fake.as_ref(), "c", HOST).unwrap();
    assert_eq!(fake.stopped(), ["c", "c"]);
}

#[test]
fn the_fake_source_and_records_answer_what_they_are_told() {
    let source = FakeSource::default();
    source.branch("repo", "main", "0f0f");
    source.commit("repo", "3f9a");
    assert_eq!(
        source.branch_head("repo", "main").unwrap().as_deref(),
        Some("0f0f")
    );
    assert_eq!(source.branch_head("repo", "fix/none").unwrap(), None);
    assert!(source.contains("repo", "3f9a").unwrap());
    assert!(!source.contains("repo", "ffff").unwrap());
    assert!(source.contains("other", "3f9a").is_err());

    let records = MemoryRecords::default();
    assert!(records.machines().unwrap().is_empty());
    assert_eq!(records.run("r-1").unwrap(), None);
    records.set_unreadable(Some("gone"));
    assert_eq!(records.runs().unwrap_err().message, "gone");
    records.set_unreadable(None);
    assert!(records.runs().unwrap().is_empty());
}

#[test]
fn the_fake_runtime_checkpoints_copy_privately_and_podman_refuses() {
    let fake = FakeRuntime::reachable("docker", "29.10.1");
    assert!(fake.supports_checkpoints());
    fake.hold_volume("loam-os-m-1-work", "m-1", 10_000);
    fake.hold_volume("loam-os-m-1-build", "m-1", 2_000);
    fake.write_volume_file("loam-os-m-1-work", "dist/out.js", b"built");

    let created = fake
        .create_checkpoint(&CheckpointSpec {
            checkpoint: "c-1".to_owned(),
            host: HOST.to_owned(),
            made_by: Some("d-1".to_owned()),
            image: format!("session@sha256:{}", "a".repeat(64)),
            mounts: vec![
                CheckpointMount {
                    mount: "work".to_owned(),
                    source: "loam-os-m-1-work".to_owned(),
                    target: "loam-os-cp-c-1-work".to_owned(),
                },
                CheckpointMount {
                    mount: "build".to_owned(),
                    source: "loam-os-m-1-build".to_owned(),
                    target: "loam-os-cp-c-1-build".to_owned(),
                },
            ],
        })
        .unwrap();
    assert!(created.digest.starts_with("sha256:"));
    assert_eq!(created.digest.len(), 7 + 64);
    assert_eq!(created.size_bytes, 12_000);

    // Cloning into two machines gives each its own isolated copy.
    for machine in ["m-2", "m-3"] {
        fake.clone_checkpoint(&CloneCheckpointSpec {
            machine: machine.to_owned(),
            host: HOST.to_owned(),
            made_by: None,
            image: format!("session@sha256:{}", "a".repeat(64)),
            mounts: vec![CheckpointMount {
                mount: "work".to_owned(),
                source: "loam-os-cp-c-1-work".to_owned(),
                target: format!("loam-os-{machine}-work"),
            }],
        })
        .unwrap();
    }
    fake.write_volume_file("loam-os-m-2-work", "branch-marker", b"dirty");
    assert_eq!(
        fake.volume_file("loam-os-m-2-work", "dist/out.js")
            .as_deref(),
        Some(b"built".as_slice())
    );
    assert_eq!(fake.volume_file("loam-os-m-3-work", "branch-marker"), None);
    assert_eq!(
        fake.volume_file("loam-os-cp-c-1-work", "branch-marker"),
        None
    );

    // Removing the checkpoint removes its volumes while cloned machine volumes remain intact.
    assert!(
        fake.remove_checkpoint(
            &[
                "loam-os-cp-c-1-work".to_owned(),
                "loam-os-cp-c-1-build".to_owned()
            ],
            HOST
        )
        .unwrap()
    );
    assert!(
        !fake
            .remove_checkpoint(&["loam-os-cp-c-1-work".to_owned()], HOST)
            .unwrap()
    );
    assert_eq!(
        fake.volume_file("loam-os-m-3-work", "dist/out.js")
            .as_deref(),
        Some(b"built".as_slice())
    );

    // Podman answers that it keeps no checkpoint.
    let podman = FakeRuntime::reachable("podman", "5.0");
    assert!(!podman.supports_checkpoints());
    assert!(
        podman
            .remove_checkpoint(&["loam-os-cp-c-1-work".to_owned()], HOST)
            .unwrap_err()
            .is_unsupported()
    );
}
