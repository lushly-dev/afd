//! `CliRuntime` against stand-in runtime programs: scripts that answer as a real runtime's
//! command line would.

use super::*;
use std::sync::Mutex;

/// Held by every test that starts a stand-in program, so their scripts' calls do not interleave.
/// It does not stop `ETXTBSY`: other tests in the crate start programs without it, which is why
/// `script` waits until the program it wrote can run (#4662).
static SPAWN: Mutex<()> = Mutex::new(());

pub(super) fn spawning() -> std::sync::MutexGuard<'static, ()> {
    SPAWN
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A stand-in runtime program: a script that answers as a real runtime's command line would,
/// written for the platform's shell. Each call appends its arguments to `args.txt` beside it.
pub(super) struct Script {
    dir: tempfile::TempDir,
    pub(super) path: std::path::PathBuf,
}

impl Script {
    /// The arguments of every call so far, one call per line. Quotes are dropped: Windows
    /// quotes an argument holding `=` or `,` on its way to a batch file.
    pub(super) fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir.path().join("args.txt"))
            .unwrap_or_default()
            .lines()
            .map(|line| line.replace('"', "").trim().to_owned())
            .collect()
    }
}

/// `unix` runs for every call as a POSIX shell script on Unix, `windows` as a batch file.
pub(super) fn script(unix: &str, windows: &str) -> Script {
    let dir = tempfile::tempdir().unwrap();
    #[cfg(unix)]
    let path = {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.path().join("runtime");
        std::fs::write(
            &path,
            format!(
                "#!/bin/sh\n[ -n \"$LOAM_OS_STUB_PROBE\" ] && exit 0\necho \"$@\" >> \"$(dirname \"$0\")/args.txt\"\n{unix}\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        wait_until_runnable(&path);
        let _ = windows;
        path
    };
    #[cfg(windows)]
    let path = {
        let path = dir.path().join("runtime.cmd");
        std::fs::write(
            &path,
            format!(
                "@echo off\r\necho %*>> \"%~dp0args.txt\"\r\n{}\r\n",
                windows.replace('\n', "\r\n")
            ),
        )
        .unwrap();
        let _ = unix;
        path
    };
    Script { dir, path }
}

/// Wait until a script just written can be run. On Linux a thread that forks while the script
/// is still open for writing hands the write handle to its child until that child execs, and
/// running the script meanwhile fails with `ETXTBSY` ("Text file busy", rust-lang/rust#114554;
/// #4662). The handle here is already closed, so once one run starts no later fork can hold it.
/// Under `LOAM_OS_STUB_PROBE` the script exits at once and records no call.
#[cfg(unix)]
fn wait_until_runnable(path: &std::path::Path) {
    for _ in 0..200 {
        match std::process::Command::new(path)
            .env("LOAM_OS_STUB_PROBE", "1")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
        {
            Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(error) => panic!("the stand-in runtime could not run: {error}"),
            Ok(_) => return,
        }
    }
    panic!("the stand-in runtime stayed busy for two seconds");
}

#[cfg(target_os = "linux")]
#[test]
fn a_stand_in_still_open_for_writing_is_waited_for_and_records_no_call() {
    // #4662's cause, made to happen: while a write handle is open, Linux refuses to run it.
    let script = script("echo ran", "echo ran");
    let held = std::fs::OpenOptions::new()
        .append(true)
        .open(&script.path)
        .unwrap();
    let busy = std::process::Command::new(&script.path)
        .status()
        .unwrap_err();
    assert_eq!(busy.kind(), std::io::ErrorKind::ExecutableFileBusy);
    let closer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        drop(held);
    });
    wait_until_runnable(&script.path);
    closer.join().unwrap();
    assert!(script.calls().is_empty(), "{:?}", script.calls());
}

#[test]
fn podman_keeps_a_volume_that_exists_as_docker_does() {
    let _spawning = spawning();
    // The engine answers each volume's workspace label: this one's, or another's for `theirs`.
    let script = script(
        r#"case "$1 $2" in
  "volume inspect") case "$5" in theirs) echo h-ffffffffffffffff ;; *) echo h-0000000000000001 ;; esac ;;
esac"#,
        "echo %*| findstr /r /c:\"volume inspect.* theirs\" >nul\nif not errorlevel 1 (echo h-ffffffffffffffff& exit /b 0)\necho %*| findstr /c:\"volume inspect\" >nul\nif not errorlevel 1 (echo h-0000000000000001& exit /b 0)",
    );
    let podman = CliRuntime::new(
        "podman",
        script.path.to_string_lossy(),
        Duration::from_millis(5000),
    );
    podman
        .create_volume("loam-os-cache-afd", CACHE_LABEL, "h-0000000000000001", None)
        .unwrap();
    runtime(&script, 5000)
        .create_volume("loam-os-cache-afd", CACHE_LABEL, "h-0000000000000001", None)
        .unwrap();
    // A volume by the name that another workspace made is kept by the engine, and refused here.
    let error = runtime(&script, 5000)
        .create_volume("theirs", CACHE_LABEL, "h-0000000000000001", None)
        .unwrap_err();
    assert!(error.message.contains("not this workspace's"), "{error}");
    // The host's own refusal, which a run's checkout tells from the runtime's going.
    assert!(error.is_foreign(), "{error:?}");
    let inspect = format!("volume inspect --format {{{{index .Labels `{HOST_LABEL}`}}}}");
    assert_eq!(
        script.calls(),
        vec![
            format!(
                "volume create --ignore --label {LABEL}=cache --label {HOST_LABEL}=h-0000000000000001 loam-os-cache-afd"
            ),
            format!("{inspect} loam-os-cache-afd"),
            format!(
                "volume create --label {LABEL}=cache --label {HOST_LABEL}=h-0000000000000001 loam-os-cache-afd"
            ),
            format!("{inspect} loam-os-cache-afd"),
            format!(
                "volume create --label {LABEL}=cache --label {HOST_LABEL}=h-0000000000000001 theirs"
            ),
            format!("{inspect} theirs"),
        ]
    );
}

pub(super) fn runtime(script: &Script, timeout_ms: u64) -> CliRuntime {
    CliRuntime::new(
        "docker",
        script.path.to_string_lossy(),
        Duration::from_millis(timeout_ms),
    )
}

fn step(args: &[&str], timeout_ms: u64) -> StepSpec {
    StepSpec {
        run: "r-1".to_owned(),
        label: "validate".to_owned(),
        args: args.iter().map(|arg| (*arg).to_owned()).collect(),
        env: BTreeMap::from([("CI".to_owned(), "1".to_owned())]),
        workdir: Some("/work".to_owned()),
        timeout: Duration::from_millis(timeout_ms),
    }
}

#[test]
fn the_server_version_and_the_labelled_names_come_from_the_program() {
    let _spawning = spawning();
    // Each labelled name with its workspace's id: this one's, none (a host from before the id)
    // or another workspace's.
    let script = script(
        r#"case "$1" in
  version) echo "29.9.3" ;;
  ps) printf 'loam-os-m-2|h-0000000000000001\nloam-os-m-1|h-0000000000000001\nloam-os-m-9|\nloam-os-m-8|h-ffffffffffffffff\n\n' ;;
  volume) printf 'v1|h-0000000000000001\nv2|h-ffffffffffffffff\nv3|h-0000000000000001\n' ;;
esac"#,
        "if \"%1\"==\"version\" echo 29.9.3\nif \"%1\"==\"ps\" (echo loam-os-m-2^|h-0000000000000001& echo loam-os-m-1^|h-0000000000000001& echo loam-os-m-9^|& echo loam-os-m-8^|h-ffffffffffffffff)\nif \"%1\"==\"volume\" (echo v1^|h-0000000000000001& echo v2^|h-ffffffffffffffff& echo v3^|h-0000000000000001)",
    );
    let runtime = runtime(&script, 5000);
    assert_eq!(runtime.version().unwrap(), "29.9.3");
    assert_eq!(
        runtime.labelled("h-0000000000000001").unwrap(),
        Labelled {
            containers: vec!["loam-os-m-1".to_owned(), "loam-os-m-2".to_owned()],
            volumes: vec!["v1".to_owned(), "v3".to_owned()],
            other_containers: vec!["loam-os-m-8".to_owned(), "loam-os-m-9".to_owned()],
            other_volumes: vec!["v2".to_owned()],
            // Of those, the one with no workspace's id at all.
            unlabelled_containers: vec!["loam-os-m-9".to_owned()],
        }
    );
    let calls = script.calls();
    assert!(
        calls.contains(&format!(
            "ps --all --filter label={LABEL} --format {{{{.Names}}}}|{{{{.Label `{HOST_LABEL}`}}}}"
        )),
        "{calls:?}"
    );
}

#[test]
fn a_blank_version_is_refused() {
    let _spawning = spawning();
    let script = script("echo", "echo.");
    let error = runtime(&script, 5000).version().unwrap_err();
    assert!(error.message.contains("named no server version"), "{error}");
}

#[test]
fn an_error_for_a_removal_in_progress_says_so() {
    // #4321: Docker refuses a restart of a container another call is removing, and a second
    // removal of it; those errors, and only those, say the container is on its way out. Every
    // call's error is read alike, so the version call stands in for the restart.
    let _spawning = spawning();
    for (line, removing) in [
        (
            "Error response from daemon: Cannot restart container cid-1: container is marked for removal and cannot be started",
            true,
        ),
        (
            "Error response from daemon: removal of container cid-1 is already in progress",
            true,
        ),
        ("Error response from daemon: connection reset", false),
        (
            "Error response from daemon: removal of container cid-1 failed: device or resource busy",
            false,
        ),
        (
            "Error response from daemon: get cid-1: operation is already in progress",
            false,
        ),
    ] {
        let script = script(
            &format!("echo '{line}' >&2; exit 1"),
            &format!("echo {line} 1>&2\nexit /b 1"),
        );
        let error = runtime(&script, 5000).version().unwrap_err();
        assert_eq!(error.is_removing(), removing, "{error:?}");
        assert!(!error.is_missing(), "{error:?}");
    }
}

#[test]
fn a_failing_program_gives_its_exit_and_first_error_line() {
    let _spawning = spawning();
    let script = script(
        "echo 'Cannot connect to the Docker daemon' >&2; exit 3",
        "echo Cannot connect to the Docker daemon 1>&2\nexit /b 3",
    );
    let error = runtime(&script, 5000).version().unwrap_err();
    assert!(error.message.contains("exited with"), "{error}");
    assert!(
        error
            .message
            .contains("Cannot connect to the Docker daemon"),
        "{error}"
    );
}

#[test]
fn a_volume_whose_label_cannot_be_read_is_no_refusal_of_the_hosts() {
    let _spawning = spawning();
    // The engine makes the container, then cannot say whose its volume is.
    let script = script(
        r#"case "$1 $2" in
  "volume inspect") echo 'Error response from daemon: connection reset' >&2; exit 1 ;;
  "create --name") echo cid-9 ;;
esac"#,
        "echo %*| findstr /c:\"volume inspect\" >nul\nif not errorlevel 1 (echo Error response from daemon: connection reset 1>&2& exit /b 1)\necho %*| findstr /c:\"create --name\" >nul\nif not errorlevel 1 (echo cid-9& exit /b 0)",
    );
    let runtime = runtime(&script, 5000);
    let error = runtime
        .create_container(&ContainerSpec {
            name: container_name("m-9"),
            machine: "m-9".to_owned(),
            host: "h-0000000000000001".to_owned(),
            image: "session@sha256:abc".to_owned(),
            cpus: 1.0,
            memory_gb: 1.0,
            mounts: vec![Mount {
                volume: "loam-os-m-9-work".to_owned(),
                target: "/work".to_owned(),
            }],
            user: None,
            made_by: None,
        })
        .unwrap_err();
    // Removed unstarted all the same, but nothing was read that says another workspace's: the
    // runtime's error, which a run's checkout leaves to the rebuild.
    assert!(error.message.contains("connection reset"), "{error}");
    assert!(!error.is_foreign(), "{error:?}");
    assert!(
        script.calls().contains(&"rm --force cid-9".to_owned()),
        "{:?}",
        script.calls()
    );
}

#[test]
fn a_containers_owner_is_read_from_its_labels_with_its_id() {
    let _spawning = spawning();
    // As `container inspect` answers: this workspace's, one from before the workspace's id, and
    // one that is not Loam OS's (Docker's `<no value>` for a label it does not carry).
    let script = script(
        r#"case "$5" in
  ours) echo 'cid-1|m-1|h-0000000000000001' ;;
  legacy) echo 'cid-2|m-2|<no value>' ;;
  other) echo 'cid-3|<no value>|<no value>' ;;
esac"#,
        "echo %*| findstr /c:\" ours\" >nul
if not errorlevel 1 (echo cid-1^|m-1^|h-0000000000000001& exit /b 0)
echo %*| findstr /c:\" legacy\" >nul
if not errorlevel 1 (echo cid-2^|m-2^|^<no value^>& exit /b 0)
echo %*| findstr /c:\" other\" >nul
if not errorlevel 1 (echo cid-3^|^<no value^>^|^<no value^>& exit /b 0)",
    );
    let runtime = runtime(&script, 5000);
    assert_eq!(
        runtime.container_owner("ours").unwrap(),
        ContainerOwner {
            id: "cid-1".to_owned(),
            owner: Owner::Workspace("h-0000000000000001".to_owned()),
        }
    );
    assert_eq!(
        runtime.container_owner("legacy").unwrap().owner,
        Owner::Unlabelled
    );
    assert_eq!(
        runtime.container_owner("other").unwrap().owner,
        Owner::NotLoam
    );
    // A stop names the inspected id, and only of this workspace's.
    assert_eq!(
        stop_owned(&runtime, "legacy", "h-0000000000000001").unwrap(),
        Some(Owner::Unlabelled)
    );
    stop_owned(&runtime, "ours", "h-0000000000000001").unwrap();
    let calls = script.calls();
    assert!(
        calls.contains(&"restart -t 0 cid-1".to_owned()),
        "{calls:?}"
    );
    assert!(
        !calls
            .iter()
            .any(|call| call.starts_with("restart") && !call.ends_with("cid-1")),
        "{calls:?}"
    );
}

#[test]
fn a_program_that_hangs_is_killed_at_the_timeout() {
    let _spawning = spawning();
    let script = script("exec sleep 30", "ping -n 30 127.0.0.1 >nul");
    let started = Instant::now();
    let error = runtime(&script, 300).version().unwrap_err();
    assert!(
        error.message.contains("did not answer within 300 ms"),
        "{error}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "took {:?}",
        started.elapsed()
    );
}

#[test]
fn a_missing_program_is_an_unreachable_runtime() {
    let _spawning = spawning();
    let runtime = CliRuntime::new(
        "docker",
        "loam-os-no-such-runtime-program",
        Duration::from_secs(5),
    );
    let error = runtime.version().unwrap_err();
    assert!(error.message.starts_with("cannot start"), "{error}");
    assert!(runtime.labelled("h-0000000000000001").is_err());
}

/// `image inspect`'s call for [`CliRuntime::image_has_step_wrapper`].
fn image_inspect(image: &str) -> String {
    format!("image inspect --format {{{{index .Config.Labels `{STEP_EXITS_LABEL}`}}}} {image}")
}

/// A machine keeps `SETUID` and `SETGID` only when its image has the step wrapper (#3262).
#[test]
fn a_machine_is_made_labelled_idle_with_no_network_and_no_core_files() {
    let _spawning = spawning();
    let script = script(
        r#"case "$1 $2" in
  "volume inspect") case "$5" in theirs) echo h-ffffffffffffffff ;; *) echo h-0000000000000001 ;; esac ;;
  "create --name") case "$3" in loam-os-m-1) echo cid-1 ;; loam-os-m-2) echo cid-2 ;; esac ;;
  "image inspect") case "$5" in session*) echo 1 ;; *) echo '<no value>' ;; esac ;;
esac"#,
        "echo %*| findstr /c:\"image inspect --format\" >nul\nif not errorlevel 1 (echo %*| findstr /c:\"session@\" >nul && (echo 1& exit /b 0) || (echo ^<no value^>& exit /b 0))\necho %*| findstr /r /c:\"volume inspect.* theirs\" >nul\nif not errorlevel 1 (echo h-ffffffffffffffff& exit /b 0)\necho %*| findstr /c:\"volume inspect\" >nul\nif not errorlevel 1 (echo h-0000000000000001& exit /b 0)\necho %*| findstr /c:\"create --name loam-os-m-1\" >nul\nif not errorlevel 1 (echo cid-1& exit /b 0)\necho %*| findstr /c:\"create --name loam-os-m-2\" >nul\nif not errorlevel 1 (echo cid-2& exit /b 0)",
    );
    let runtime = runtime(&script, 5000);
    runtime
        .create_volume("loam-os-m-1-work", "m-1", "h-0000000000000001", Some("d-1"))
        .unwrap();
    runtime
        .create_container(&ContainerSpec {
            name: container_name("m-1"),
            machine: "m-1".to_owned(),
            host: "h-0000000000000001".to_owned(),
            image: "session@sha256:abc".to_owned(),
            cpus: 6.0,
            memory_gb: 16.0,
            mounts: vec![Mount {
                volume: volume_name("m-1", "work"),
                target: "/work".to_owned(),
            }],
            user: Some("1000:1000".to_owned()),
            made_by: Some("d-1".to_owned()),
        })
        .unwrap();
    // A container whose volume, by the time it holds it, is another workspace's: removed
    // unstarted.
    let error = runtime
        .create_container(&ContainerSpec {
            name: container_name("m-2"),
            machine: "m-2".to_owned(),
            host: "h-0000000000000001".to_owned(),
            image: "older@sha256:def".to_owned(),
            cpus: 1.0,
            memory_gb: 1.0,
            mounts: vec![Mount {
                volume: "theirs".to_owned(),
                target: "/work".to_owned(),
            }],
            user: None,
            made_by: None,
        })
        .unwrap_err();
    assert!(error.message.contains("removed unstarted"), "{error}");
    assert!(error.is_foreign(), "{error:?}");
    // What one call made is asked for in this workspace only.
    runtime.made_by("d-1", "h-0000000000000001").unwrap();
    let inspect = format!("volume inspect --format {{{{index .Labels `{HOST_LABEL}`}}}}");
    assert_eq!(
        script.calls(),
        vec![
            format!(
                "volume create --label {LABEL}=m-1 --label {HOST_LABEL}=h-0000000000000001 \
                 --label {MADE_BY_LABEL}=d-1 loam-os-m-1-work"
            ),
            format!("{inspect} loam-os-m-1-work"),
            image_inspect("session@sha256:abc"),
            format!(
                "create --name loam-os-m-1 --label {LABEL}=m-1 \
                 --label {HOST_LABEL}=h-0000000000000001 --network none --cpus 6 \
                 --memory 16384m --memory-swap 16384m --ulimit core=0 --cap-drop ALL \
                 --security-opt no-new-privileges --init --shm-size 2g --pull never \
                 --label {MADE_BY_LABEL}=d-1 --cap-add SETUID --cap-add SETGID --user 1000:1000 \
                 --mount type=volume,source=loam-os-m-1-work,target=/work \
                 --entrypoint /usr/bin/sleep session@sha256:abc infinity"
            ),
            format!("{inspect} loam-os-m-1-work"),
            "start cid-1".to_owned(),
            image_inspect("older@sha256:def"),
            format!(
                "create --name loam-os-m-2 --label {LABEL}=m-2 \
                 --label {HOST_LABEL}=h-0000000000000001 --network none --cpus 1 \
                 --memory 1024m --memory-swap 1024m --ulimit core=0 --cap-drop ALL \
                 --security-opt no-new-privileges --init --shm-size 2g --pull never \
                 --mount type=volume,source=theirs,target=/work \
                 --entrypoint /usr/bin/sleep older@sha256:def infinity"
            ),
            format!("{inspect} theirs"),
            "rm --force cid-2".to_owned(),
            format!(
                "ps --all --filter label={MADE_BY_LABEL}=d-1 \
                 --filter label={HOST_LABEL}=h-0000000000000001 --format {{{{.Names}}}}"
            ),
            format!(
                "volume ls --filter label={MADE_BY_LABEL}=d-1 \
                 --filter label={HOST_LABEL}=h-0000000000000001 --format {{{{.Name}}}}"
            ),
        ]
    );
}

#[test]
fn removing_what_is_not_there_or_not_the_workspaces_is_false_and_any_other_failure_an_error() {
    let _spawning = spawning();
    // As Docker 29.9.3 answers (2026-11-27): `rm --force` of a missing name exits 0, so the
    // host asks with `container inspect` first, which answers "No such object". A volume's
    // label is asked with `volume inspect` just before its `volume rm`.
    let script = script(
        r#"case "$1 $2" in
  "container inspect") case "$5" in
  gone) echo 'Error: No such object: gone' >&2; exit 1 ;;
  here) echo 'cid-here|h-0000000000000001' ;;
  stuck) echo 'cid-stuck|h-0000000000000001' ;;
  plain) echo 'cid-plain|<no value>' ;;
  theirs) echo 'cid-theirs|h-ffffffffffffffff' ;;
esac ;;
  "rm --force") case "$3" in cid-stuck) echo 'Error response from daemon: device or resource busy' >&2; exit 1 ;; esac ;;
  "volume inspect") case "$5" in
  gone) echo 'Error response from daemon: get gone: no such volume' >&2; exit 1 ;;
  odd) echo 'Cannot connect: dial unix /var/run/docker.sock: connect: No such file or directory' >&2; exit 1 ;;
  here) echo 'h-0000000000000001' ;;
  swapped) echo '<no value>' ;;
esac ;;
esac"#,
        "echo %*| findstr /r /c:\"container inspect.*gone\" >nul\nif not errorlevel 1 (echo Error: No such object: gone 1>&2& exit /b 1)\necho %*| findstr /r /c:\"container inspect.* here\" >nul\nif not errorlevel 1 (echo cid-here^|h-0000000000000001& exit /b 0)\necho %*| findstr /r /c:\"container inspect.* stuck\" >nul\nif not errorlevel 1 (echo cid-stuck^|h-0000000000000001& exit /b 0)\necho %*| findstr /r /c:\"container inspect.* plain\" >nul\nif not errorlevel 1 (echo cid-plain^|^<no value^>& exit /b 0)\necho %*| findstr /r /c:\"container inspect.* theirs\" >nul\nif not errorlevel 1 (echo cid-theirs^|h-ffffffffffffffff& exit /b 0)\necho %*| findstr /c:\"rm --force cid-stuck\" >nul\nif not errorlevel 1 (echo Error response from daemon: device or resource busy 1>&2& exit /b 1)\necho %*| findstr /r /c:\"volume inspect.* gone\" >nul\nif not errorlevel 1 (echo Error response from daemon: get gone: no such volume 1>&2& exit /b 1)\necho %*| findstr /r /c:\"volume inspect.* odd\" >nul\nif not errorlevel 1 (echo Cannot connect: dial unix /var/run/docker.sock: connect: No such file or directory 1>&2& exit /b 1)\necho %*| findstr /r /c:\"volume inspect.* here\" >nul\nif not errorlevel 1 (echo h-0000000000000001& exit /b 0)\necho %*| findstr /r /c:\"volume inspect.* swapped\" >nul\nif not errorlevel 1 (echo ^<no value^>& exit /b 0)",
    );
    // The removal names the id the inspect answered with, and only the workspace's own.
    const HOST: &str = "h-0000000000000001";
    const INSPECT: &str = "{{.Id}}|{{index .Config.Labels `dev.lushly.loam-os.host`}}";
    const VOLUME: &str = "{{index .Labels `dev.lushly.loam-os.host`}}";
    let runtime = runtime(&script, 5000);
    assert!(runtime.remove_container("here", HOST).unwrap());
    assert!(!runtime.remove_container("gone", HOST).unwrap());
    assert!(runtime.remove_container("stuck", HOST).is_err());
    // One by the name with the host's label alone, or another workspace's, is not this one's.
    assert!(!runtime.remove_container("plain", HOST).unwrap());
    assert!(!runtime.remove_container("theirs", HOST).unwrap());
    assert!(!runtime.remove_volume("gone", HOST).unwrap());
    // A runtime that cannot be reached is an error, never "there was none".
    let error = runtime.remove_volume("odd", HOST).unwrap_err();
    assert!(!error.is_missing(), "{error}");
    assert!(runtime.remove_volume("here", HOST).unwrap());
    // A volume another client made under the name since it was listed: asked, and left.
    assert!(!runtime.remove_volume("swapped", HOST).unwrap());
    assert_eq!(
        script.calls(),
        vec![
            format!("container inspect --format {INSPECT} here"),
            "rm --force cid-here".to_owned(),
            format!("container inspect --format {INSPECT} gone"),
            format!("container inspect --format {INSPECT} stuck"),
            "rm --force cid-stuck".to_owned(),
            format!("container inspect --format {INSPECT} plain"),
            format!("container inspect --format {INSPECT} theirs"),
            format!("volume inspect --format {VOLUME} gone"),
            format!("volume inspect --format {VOLUME} odd"),
            format!("volume inspect --format {VOLUME} here"),
            "volume rm here".to_owned(),
            format!("volume inspect --format {VOLUME} swapped"),
        ]
    );
    let unreachable = CliRuntime::new(
        "docker",
        "loam-os-no-such-runtime-program",
        Duration::from_secs(5),
    );
    assert!(unreachable.remove_container("gone", HOST).is_err());
    assert!(unreachable.remove_volume("gone", HOST).is_err());
}

#[test]
fn a_stop_that_fails_names_the_error_past_a_warning() {
    let _spawning = spawning();
    let script = script(
        r#"case "$1" in
  exec) exec sleep 30 ;;
  container) echo 'cid-1|m-1|h-0000000000000001' ;;
  restart) echo 'Flag --time has been deprecated, use --timeout instead' >&2; echo 'Error response from daemon: No such container: loam-os-m-1' >&2; exit 1 ;;
esac"#,
        "if \"%1\"==\"exec\" ping -n 30 127.0.0.1 >nul\nif \"%1\"==\"container\" (echo cid-1^|m-1^|h-0000000000000001& exit /b 0)\nif \"%1\"==\"restart\" (echo Flag --time has been deprecated, use --timeout instead 1>&2& echo Error response from daemon: No such container: loam-os-m-1 1>&2& exit /b 1)",
    );
    let runtime = runtime(&script, 5000);
    // The stop the supervisor makes of a step's container, by its inspected id.
    let stop = stop_container(&runtime, "loam-os-m-1", "h-0000000000000001")
        .unwrap_err()
        .message;
    assert!(
        stop.ends_with("Error response from daemon: No such container: loam-os-m-1"),
        "{stop}"
    );
}

/// A stand-in whose container `cid-1` is this workspace's until `restart` fails with `error`;
/// from then on an inspection answers `after`, as an error when it `fails`.
fn restart_fails(error: &str, after: &str, fails: bool) -> Script {
    let (unix_end, windows_end) = if fails {
        (" >&2; exit 1", " 1>&2& exit /b 1")
    } else {
        ("; exit 0", "& exit /b 0")
    };
    let (unix_after, windows_after) = (format!("echo '{after}'"), after.replace('|', "^|"));
    script(
        &format!(
            r#"restarted="$(dirname "$0")/restarted"
case "$1" in
  container) if [ -e "$restarted" ]; then {unix_after}{unix_end}; fi; echo 'cid-1|m-1|h-0000000000000001' ;;
  restart) : > "$restarted"; echo '{error}' >&2; exit 1 ;;
esac"#
        ),
        &format!(
            "if \"%1\"==\"container\" if exist \"%~dp0restarted\" (echo {windows_after}{windows_end})\nif \"%1\"==\"container\" (echo cid-1^|m-1^|h-0000000000000001& exit /b 0)\nif \"%1\"==\"restart\" (type nul > \"%~dp0restarted\"& echo {error} 1>&2& exit /b 1)"
        ),
    )
}

const NO_CONTAINER: &str = "Error response from daemon: No such container: cid-1";
const NO_OBJECT: &str = "Error: No such object: loam-os-m-1";

#[test]
fn a_stop_of_the_same_container_counts_one_missing_at_its_restart_as_gone() {
    // #6286: its removal finished between the inspection and the restart, which is by its id.
    let _spawning = spawning();
    // Another container is at the name by then: it is not asked about, and changes nothing.
    let script = restart_fails(NO_CONTAINER, "cid-2|m-1|h-0000000000000001", false);
    let stop = |script: &Script| {
        stop_same(
            &runtime(script, 5000),
            "loam-os-m-1",
            "h-0000000000000001",
            "cid-1",
        )
    };
    assert_eq!(stop(&script), Ok(SameStop::Gone));
    let calls = script.calls();
    assert_eq!(calls.len(), 2, "one inspection and one restart: {calls:?}");
    // Any other failure is no evidence, even of a container that is gone by then.
    let script = restart_fails(
        "Error response from daemon: connection reset",
        NO_OBJECT,
        true,
    );
    let error = stop(&script).unwrap_err();
    assert!(
        matches!(&error, StopError::Restart(e) if e.message.contains("connection reset")),
        "{error:?}"
    );
}

#[test]
fn a_stop_by_name_counts_one_missing_at_its_restart_as_stopped_once_the_name_is_missing_too() {
    // #6286: only a second inspection that answers missing confirms it.
    let _spawning = spawning();
    let stop =
        |script: &Script| stop_owned(&runtime(script, 5000), "loam-os-m-1", "h-0000000000000001");
    let script = restart_fails(NO_CONTAINER, NO_OBJECT, true);
    assert_eq!(stop(&script), Ok(None));
    // A container at the name, the same or one made since, and an inspection that fails: the
    // restart's error, not the second inspection's.
    for (after, fails) in [
        ("cid-1|m-1|h-0000000000000001", false),
        ("cid-2|m-1|h-0000000000000001", false),
        ("Error response from daemon: connection reset", true),
    ] {
        let script = restart_fails(NO_CONTAINER, after, fails);
        let error = stop(&script).unwrap_err();
        assert!(
            matches!(&error, StopError::Restart(e) if e.is_missing() && e.message.contains(NO_CONTAINER)),
            "{after}: {error:?}"
        );
        let calls = script.calls();
        assert_eq!(
            calls.len(),
            3,
            "one restart and one more inspection: {calls:?}"
        );
    }
    // Any other failure is no evidence, even of a container that is gone by then.
    let script = restart_fails(
        "Error response from daemon: connection reset",
        NO_OBJECT,
        true,
    );
    let error = stop(&script).unwrap_err();
    assert!(
        matches!(&error, StopError::Restart(e) if e.message.contains("connection reset")),
        "{error:?}"
    );
}

#[test]
fn a_step_runs_as_arguments_and_its_output_goes_to_the_log() {
    let _spawning = spawning();
    let script = script(
        r#"if [ "$1" = exec ]; then echo 'line one'; echo 'line two' >&2; exit 3; fi"#,
        "if \"%1\"==\"exec\" (echo line one& echo line two 1>&2& exit /b 3)",
    );
    let runtime = runtime(&script, 5000);
    let log = script.dir.path().join("validate.log");
    let exit = runtime
        .run_step(
            "loam-os-m-1",
            &step(&["pnpm", "verify", "--keep-going"], 10_000),
            &log,
        )
        .unwrap();
    assert_eq!(exit.code, Some(3));
    assert!(!exit.timed_out);
    let text = std::fs::read_to_string(&log).unwrap();
    assert!(
        text.contains("line one") && text.contains("line two"),
        "{text}"
    );
    assert_eq!(
        script.calls(),
        vec![
            step_inspect("loam-os-m-1"),
            "exec --env CI=1 --workdir /work loam-os-m-1 pnpm verify --keep-going".to_owned()
        ]
    );
}

/// `container inspect`'s call for [`CliRuntime::step_wrapping`].
fn step_inspect(container: &str) -> String {
    format!(
        "container inspect --format {{{{index .Config.Labels `{STEP_EXITS_LABEL}`}}}}|{{{{.Config.User}}}}|{{{{json .HostConfig.CapAdd}}}}|{{{{.Config.WorkingDir}}}} {container}"
    )
}

/// What Docker answers [`step_inspect`] for a container made from an image with the wrapper.
const WRAPPED: &str = r#"1|agent|["CAP_SETUID","CAP_SETGID"]|/home/agent"#;
/// The same for cmd.exe, whose `echo` prints `\"` as it is: the quotes stay bare, and since they
/// pair up, the `^|` outside them still escapes (#4496).
const WRAPPED_CMD: &str = r#"1^|agent^|["CAP_SETUID","CAP_SETGID"]^|/home/agent"#;

#[test]
fn a_step_runs_through_the_wrapper_as_root_in_the_root_directory_with_its_own_as_arguments() {
    let _spawning = spawning();
    let script = script(
        &format!(
            r#"case "$1" in
  container) echo '{WRAPPED}' ;;
  exec) echo 'line one'; exit 3 ;;
esac"#
        ),
        &format!(
            "if \"%1\"==\"container\" (echo {WRAPPED_CMD}& exit /b 0)\nif \"%1\"==\"exec\" (echo line one& exit /b 3)"
        ),
    );
    let runtime = runtime(&script, 5000);
    let log = script.dir.path().join("validate.log");
    let exit = runtime
        .run_step("loam-os-m-1", &step(&["pnpm", "verify"], 10_000), &log)
        .unwrap();
    assert_eq!(exit.code, Some(3));
    assert!(std::fs::read_to_string(&log).unwrap().contains("line one"));
    let mut bare = step(&["pnpm", "test"], 2_000);
    bare.workdir = None;
    runtime.run_step("loam-os-m-1", &bare, &log).unwrap();
    // No `--env`, and root's Node starts in `/`: the step's environment, its timeout and its
    // directory (the container's own when it names none) reach the wrapper as arguments.
    assert_eq!(
        script.calls(),
        vec![
            step_inspect("loam-os-m-1"),
            format!(
                "exec --workdir / --user 0:0 loam-os-m-1 {NODE} {STEP} r-1 validate agent 10000 \
                 /work CI=1 -- pnpm verify"
            ),
            step_inspect("loam-os-m-1"),
            format!(
                "exec --workdir / --user 0:0 loam-os-m-1 {NODE} {STEP} r-1 validate agent 2000 \
                 /home/agent CI=1 -- pnpm test"
            ),
        ]
    );
}

#[test]
fn only_a_container_with_the_wrapper_its_capabilities_and_a_user_not_root_keeps_codes() {
    let caps = r#"["CAP_SETUID","CAP_SETGID"]"#;
    let user = |out: &str| wrapping(out).map(|wrapping| wrapping.user);
    assert_eq!(
        user(&format!("1|agent|{caps}|/home/agent\n")).as_deref(),
        Some("agent")
    );
    assert_eq!(
        user(&format!("1|1000:1000|{caps}|/")).as_deref(),
        Some("1000:1000")
    );
    assert_eq!(
        wrapping(&format!("1|agent|{caps}|"))
            .map(|wrapping| wrapping.workdir)
            .as_deref(),
        Some("/")
    );
    // An older image (Docker's `<no value>`), an older host's container, or root in any spelling.
    assert_eq!(user(&format!("<no value>|agent|{caps}|/")), None);
    assert_eq!(user("1|agent|null|/"), None);
    assert_eq!(user(r#"1|agent|["CAP_SETUID"]|/"#), None);
    for root in [
        "",
        "root",
        "0",
        "00",
        "0:0",
        "00:0",
        "root:agent",
        "000000000000000000000000",
    ] {
        assert_eq!(user(&format!("1|{root}|{caps}|/")), None, "{root}");
    }
    assert_eq!(user(""), None);
}

#[test]
fn podman_never_runs_a_step_through_the_wrapper() {
    let _spawning = spawning();
    let script = script(
        &format!(
            r#"case "$1" in
  container) echo '{WRAPPED}' ;;
  exec) exit 0 ;;
esac"#
        ),
        &format!("if \"%1\"==\"container\" (echo {WRAPPED_CMD}& exit /b 0)\nexit /b 0"),
    );
    let podman = CliRuntime::new(
        "podman",
        script.path.to_string_lossy(),
        Duration::from_millis(5000),
    );
    let log = script.dir.path().join("validate.log");
    podman
        .run_step("loam-os-m-1", &step(&["pnpm", "verify"], 10_000), &log)
        .unwrap();
    assert!(podman.kept_exits("loam-os-m-1", "r-1").unwrap().is_empty());
    assert_eq!(
        script.calls(),
        vec![
            step_inspect("loam-os-m-1"),
            "exec --env CI=1 --workdir /work loam-os-m-1 pnpm verify".to_owned(),
            step_inspect("loam-os-m-1"),
        ]
    );
}

#[test]
fn a_kept_file_is_read_by_label_with_the_last_line_winning() {
    assert_eq!(
        parse_kept(
            "loam-os:checkout\t0\ninstall\t0\nvalidate\t3\nbad line\nx\tnope\n\t1\ninstall\t1\n"
        ),
        BTreeMap::from([
            ("install".to_owned(), 1),
            ("loam-os:checkout".to_owned(), 0),
            ("validate".to_owned(), 3),
        ])
    );
    assert!(valid_run_id("r-0123456789abcdef"));
    assert!(!valid_run_id("../r-1"));
    assert!(!valid_run_id(".hidden"));
    assert!(!valid_run_id(""));
}

/// One tar header of `kind` for an entry `name` holding `size` bytes.
fn tar_header(name: &str, kind: u8, size: usize) -> Vec<u8> {
    let mut header = vec![0_u8; 512];
    header[..name.len()].copy_from_slice(name.as_bytes());
    header[124..136].copy_from_slice(format!("{size:011o}\0").as_bytes());
    header[156] = kind;
    header
}

/// A tar stream of one file, `name`, holding `text`, as `cp <container>:<file> -` answers it,
/// after an extended header whose bytes are not UTF-8 (a binary attribute).
fn tar_of(name: &str, text: &str) -> Vec<u8> {
    let pax: &[u8] = b"30 SCHILY.xattr.user.x=\xff\xfe\x00\x80\n";
    let mut tar = tar_header("PaxHeaders/r-1", b'x', pax.len());
    tar.extend_from_slice(pax);
    tar.resize(tar.len().div_ceil(512) * 512, 0);
    tar.extend(tar_header(name, b'0', text.len()));
    tar.extend_from_slice(text.as_bytes());
    tar.resize(tar.len().div_ceil(512) * 512 + 1024, 0);
    tar
}

#[test]
fn kept_exits_copies_the_runs_file_out_of_the_container_as_bytes() {
    let _spawning = spawning();
    let script = script(
        &format!(
            r#"case "$1" in
  container) echo '{WRAPPED}' ;;
  cp) cat "$(dirname "$0")/kept.tar" ;;
esac"#
        ),
        &format!(
            "if \"%1\"==\"container\" (echo {WRAPPED_CMD}& exit /b 0)\nif \"%1\"==\"cp\" (type \"%~dp0kept.tar\"& exit /b 0)"
        ),
    );
    std::fs::write(
        script.dir.path().join("kept.tar"),
        tar_of("r-1", "install\t0\nvalidate\t3\n"),
    )
    .unwrap();
    let runtime = runtime(&script, 5000);
    assert_eq!(
        runtime.kept_exits("loam-os-m-1", "r-1").unwrap(),
        BTreeMap::from([("install".to_owned(), 0), ("validate".to_owned(), 3)])
    );
    assert_eq!(
        script.calls(),
        vec![
            step_inspect("loam-os-m-1"),
            format!("cp loam-os-m-1:{STEP_EXITS}/r-1 -")
        ]
    );
}

#[test]
fn kept_exits_is_empty_with_no_file_and_without_the_wrapper() {
    let _spawning = spawning();
    // A run none of whose steps has ended with a code: Docker's answer for a missing file.
    let script = script(
        &format!(
            r#"case "$1" in
  container) echo '{WRAPPED}' ;;
  cp) echo "Error response from daemon: Could not find the file /var/lib/loam-os/exits/r-1 in container loam-os-m-1" >&2; exit 1 ;;
esac"#
        ),
        &format!(
            "if \"%1\"==\"container\" (echo {WRAPPED_CMD}& exit /b 0)\nif \"%1\"==\"cp\" (echo Error response from daemon: Could not find the file /var/lib/loam-os/exits/r-1 in container loam-os-m-1 1>&2& exit /b 1)"
        ),
    );
    let docker = runtime(&script, 5000);
    assert!(docker.kept_exits("loam-os-m-1", "r-1").unwrap().is_empty());

    // An image older than the wrapper: nothing is copied.
    let older = script_older();
    let docker = runtime(&older, 5000);
    assert!(docker.kept_exits("loam-os-m-1", "r-1").unwrap().is_empty());
    assert_eq!(older.calls(), vec![step_inspect("loam-os-m-1")]);
}

fn script_older() -> Script {
    script(
        r#"if [ "$1" = container ]; then echo '<no value>|agent|null|/home/agent'; fi"#,
        "if \"%1\"==\"container\" (echo ^<no value^>^|agent^|null^|/home/agent& exit /b 0)",
    )
}

#[test]
fn kept_exits_fails_when_the_runtime_fails_otherwise() {
    let _spawning = spawning();
    let script = script(
        &format!(
            r#"case "$1" in
  container) echo '{WRAPPED}' ;;
  cp) echo "Error response from daemon: i/o timeout" >&2; exit 1 ;;
esac"#
        ),
        &format!(
            "if \"%1\"==\"container\" (echo {WRAPPED_CMD}& exit /b 0)\nif \"%1\"==\"cp\" (echo Error response from daemon: i/o timeout 1>&2& exit /b 1)"
        ),
    );
    let runtime = runtime(&script, 5000);
    assert!(runtime.kept_exits("loam-os-m-1", "r-1").is_err());
}

#[test]
fn a_step_past_its_timeout_ends_its_exec_and_leaves_the_stop_to_its_caller() {
    let _spawning = spawning();
    let script = script(
        r#"if [ "$1" = exec ]; then exec sleep 30; fi
if [ "$1" = container ]; then echo 'cid-1|m-1|h-0000000000000001'; fi"#,
        "if \"%1\"==\"exec\" ping -n 30 127.0.0.1 >nul\nif \"%1\"==\"container\" (echo cid-1^|m-1^|h-0000000000000001& exit /b 0)",
    );
    let runtime = runtime(&script, 5000);
    let log = script.dir.path().join("validate.log");
    let started = Instant::now();
    let exit = runtime
        .run_step("loam-os-m-1", &step(&["pnpm", "verify"], 300), &log)
        .unwrap();
    assert!(exit.timed_out);
    assert_eq!(exit.code, None);
    assert_eq!(exit.stop_error, None);
    assert!(started.elapsed() < Duration::from_secs(10));
    // Only its `exec` ended: the container's one stop is the supervisor's, so the runtime
    // restarts nothing here.
    assert!(
        !script
            .calls()
            .iter()
            .any(|call| call.starts_with("restart")),
        "{:?}",
        script.calls()
    );
}

#[test]
fn a_step_with_no_program_is_refused_before_the_runtime() {
    let runtime = CliRuntime::new("docker", "unused", Duration::from_secs(1));
    let dir = tempfile::tempdir().unwrap();
    let error = runtime
        .run_step("c", &step(&[], 1000), &dir.path().join("log"))
        .unwrap_err();
    assert!(error.message.contains("names no program"), "{error}");
}

#[test]
fn usage_and_disk_are_read_from_the_program() {
    let _spawning = spawning();
    let script = script(
        r#"case "$1" in
  stats) echo '1.5GiB / 16GiB|12.50%' ;;
  system) echo '{"Volumes":[{"Name":"loam-os-m-1-work","Labels":"dev.lushly.loam-os=m-1","Size":"2.5GB"}],"Containers":[]}' ;;
esac"#,
        "if \"%1\"==\"stats\" echo 1.5GiB / 16GiB^|12.50%%\nif \"%1\"==\"system\" echo {\"Volumes\":[{\"Name\":\"loam-os-m-1-work\",\"Labels\":\"dev.lushly.loam-os=m-1\",\"Size\":\"2.5GB\"}],\"Containers\":[]}",
    );
    let runtime = runtime(&script, 5000);
    let usage = runtime.usage("loam-os-m-1").unwrap();
    assert_eq!(usage.memory_bytes, 1_610_612_736);
    assert!((usage.cpu_percent - 12.5).abs() < f64::EPSILON);
    let disk = runtime.disk().unwrap();
    assert_eq!(disk.volumes["loam-os-m-1-work"], 2_500_000_000);
    assert_eq!(disk.total(), 2_500_000_000);
}

#[test]
fn disk_outlives_the_runtimes_call_timeout() {
    let _spawning = spawning();
    let script = script(
        r#"if [ "$1" = system ]; then sleep 1; echo '{"Volumes":[],"Containers":[]}'; fi"#,
        "if \"%1\"==\"system\" (ping -n 2 127.0.0.1 >nul& echo {\"Volumes\":[],\"Containers\":[]})",
    );
    // A call timeout far shorter than the second `system df` takes here.
    let runtime = runtime(&script, 300);
    assert_eq!(runtime.disk().unwrap(), Disk::default());
}

#[test]
fn a_daemon_error_is_named_past_the_programs_warnings() {
    let _spawning = spawning();
    let script = script(
        "echo 'WARNING: Your kernel does not support swap limit capabilities.' >&2; echo 'docker: Error response from daemon: Conflict.' >&2; exit 125",
        "echo WARNING: Your kernel does not support swap limit capabilities. 1>&2\necho docker: Error response from daemon: Conflict. 1>&2\nexit /b 125",
    );
    let error = runtime(&script, 5000).version().unwrap_err();
    assert!(
        error
            .message
            .ends_with("docker: Error response from daemon: Conflict."),
        "{error}"
    );
}

#[test]
fn sizes_read_in_both_unit_families() {
    assert_eq!(parse_size("0B"), Some(0));
    assert_eq!(parse_size("2.784kB"), Some(2784));
    assert_eq!(parse_size("8.44GB"), Some(8_440_000_000));
    assert_eq!(parse_size("512MiB"), Some(536_870_912));
    assert_eq!(parse_size(" 1.5GiB "), Some(1_610_612_736));
    assert_eq!(parse_size("N/A"), None);
    assert_eq!(parse_size("3 parsecs"), None);
    assert_eq!(parse_size("1e+MB"), None);
    assert_eq!(parse_size("1e+03parsecs"), None);
}

#[test]
fn disk_counts_only_what_carries_the_label() {
    let disk = parse_disk(
        r#"{"Volumes":[
            {"Name":"theirs","Labels":"","Size":"9GB"},
            {"Name":"near","Labels":"dev.lushly.loam-os.other=x","Size":"9GB"},
            {"Name":"loam-os-m-1-build","Labels":"a=b,dev.lushly.loam-os=m-1","Size":"48GB"}],
          "Containers":[
            {"Names":"loam-os-m-1","Labels":"dev.lushly.loam-os=m-1","Size":"1.2GB"},
            {"Names":"loam-os-m-2","Labels":"dev.lushly.loam-os=m-2","Size":"1e+03MB"},
            {"Names":"other","Labels":"com.example=1","Size":"8GB"}]}"#,
    )
    .unwrap();
    assert_eq!(
        disk.volumes,
        BTreeMap::from([("loam-os-m-1-build".to_owned(), 48_000_000_000)])
    );
    assert_eq!(
        disk.containers,
        BTreeMap::from([
            ("loam-os-m-1".to_owned(), 1_200_000_000),
            ("loam-os-m-2".to_owned(), 1_000_000_000)
        ])
    );
    assert!(parse_disk("not json").is_err());
    assert!(
        parse_disk(r#"{"Volumes":[{"Name":"v","Labels":"dev.lushly.loam-os=m","Size":"?"}]}"#)
            .is_err()
    );
}

#[test]
fn podman_lists_from_its_json_which_has_no_label_template() {
    let _spawning = spawning();
    // Podman's volume reporter has no `.Label`, so its listings are read as JSON: a container's
    // `Names` is a list, a volume's `Name` a string.
    let script = script(
        r#"case "$1 $2" in
  "ps --all") echo '[{"Names":["loam-os-m-1"],"Labels":{"dev.lushly.loam-os":"m-1","dev.lushly.loam-os.host":"h-0000000000000001"}},{"Names":["loam-os-m-9"],"Labels":{"dev.lushly.loam-os":"m-9"}}]' ;;
  "volume ls") echo '[{"Name":"v1","Labels":{"dev.lushly.loam-os.host":"h-0000000000000001"}},{"Name":"v2","Labels":{"dev.lushly.loam-os.host":"h-ffffffffffffffff"}}]' ;;
esac"#,
        "if \"%1 %2\"==\"ps --all\" (echo [{\"Names\":[\"loam-os-m-1\"],\"Labels\":{\"dev.lushly.loam-os\":\"m-1\",\"dev.lushly.loam-os.host\":\"h-0000000000000001\"}},{\"Names\":[\"loam-os-m-9\"],\"Labels\":{\"dev.lushly.loam-os\":\"m-9\"}}]& exit /b 0)\nif \"%1 %2\"==\"volume ls\" (echo [{\"Name\":\"v1\",\"Labels\":{\"dev.lushly.loam-os.host\":\"h-0000000000000001\"}},{\"Name\":\"v2\",\"Labels\":{\"dev.lushly.loam-os.host\":\"h-ffffffffffffffff\"}}]& exit /b 0)",
    );
    let podman = CliRuntime::new(
        "podman",
        script.path.to_string_lossy(),
        Duration::from_millis(5000),
    );
    assert_eq!(
        podman.labelled("h-0000000000000001").unwrap(),
        Labelled {
            containers: vec!["loam-os-m-1".to_owned()],
            volumes: vec!["v1".to_owned()],
            other_containers: vec!["loam-os-m-9".to_owned()],
            other_volumes: vec!["v2".to_owned()],
            unlabelled_containers: vec!["loam-os-m-9".to_owned()],
        }
    );
    assert_eq!(
        script.calls(),
        vec![
            format!("ps --all --filter label={LABEL} --format json"),
            format!("volume ls --filter label={LABEL} --format json"),
        ]
    );
}

#[test]
fn names_are_the_hosts_own() {
    assert_eq!(container_name("m-01"), "loam-os-m-01");
    assert_eq!(volume_name("m-01", "work"), "loam-os-m-01-work");
    // A cache is the workspace's: its id is in the name.
    assert_eq!(
        cache_volume_name("afd", "h-0000000000000001"),
        "loam-os-cache-h-0000000000000001-afd"
    );
    assert_ne!(
        cache_volume_name("afd", "h-0000000000000001"),
        cache_volume_name("afd", "h-0000000000000002")
    );
    assert_eq!(
        machine_volumes("m-01", "afd", "h-0000000000000001"),
        BTreeMap::from([
            ("build".to_owned(), "loam-os-m-01-build".to_owned()),
            ("downloads".to_owned(), "loam-os-m-01-downloads".to_owned()),
            ("work".to_owned(), "loam-os-m-01-work".to_owned()),
        ])
    );
}

#[test]
fn an_output_is_judged_by_the_images_own_stat_and_never_copied_through_a_link() {
    let _spawning = spawning();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("out");
    // A part of the path is a link: nothing is copied.
    let link = script(
        "echo 'directory|4096'; echo 'symbolic link|5'",
        "echo directory^|4096\necho symbolic link^|5",
    );
    let copied = runtime(&link, 5000)
        .copy_out("loam-os-m-1", "/loam/work", "a/b", &target, 1 << 20)
        .unwrap();
    assert_eq!(
        copied,
        Copied::Omitted {
            reason: Omission::Link,
            bytes: Some(5)
        }
    );
    let calls = link.calls();
    assert_eq!(calls.len(), 1, "{calls:?}");
    assert!(
        calls[0].contains(
            "exec --env LC_ALL=C --env PATH=/usr/local/bin:/usr/bin:/bin loam-os-m-1 /usr/bin/stat"
        ),
        "{calls:?}"
    );
    assert!(
        calls[0].ends_with("/loam/work/a /loam/work/a/b"),
        "{calls:?}"
    );
    assert!(!target.exists());
    // `stat` exits 1 for a part that is missing and still names the parts before it.
    let missing = script(
        "echo 'directory|4096'; echo \"stat: cannot statx '/loam/work/a/b': No such file or directory\" >&2; exit 1",
        "echo directory^|4096\necho stat: cannot statx 1>&2\nexit /b 1",
    );
    let copied = runtime(&missing, 5000)
        .copy_out("loam-os-m-1", "/loam/work", "a/b", &target, 1 << 20)
        .unwrap();
    assert_eq!(
        copied,
        Copied::Omitted {
            reason: Omission::Missing,
            bytes: None
        }
    );
    // GNU's `stat`, run by its path, names itself by that path.
    let gnu = script(
        "echo 'directory|4096'; echo \"/usr/bin/stat: cannot stat '/loam/work/a/b': No such file or directory\" >&2; exit 1",
        "echo directory^|4096\necho /usr/bin/stat: cannot stat 1>&2\nexit /b 1",
    );
    let copied = runtime(&gnu, 5000)
        .copy_out("loam-os-m-1", "/loam/work", "a/b", &target, 1 << 20)
        .unwrap();
    assert_eq!(
        copied,
        Copied::Omitted {
            reason: Omission::Missing,
            bytes: None
        }
    );
    // Anything else that fails is the runtime's, not an omission.
    let gone = script(
        "echo 'Error response from daemon: No such container: loam-os-m-1' >&2; exit 1",
        "echo Error response from daemon: No such container: loam-os-m-1 1>&2\nexit /b 1",
    );
    assert!(
        runtime(&gone, 5000)
            .copy_out("loam-os-m-1", "/loam/work", "a/b", &target, 1 << 20)
            .is_err()
    );
    // Too large for the host: named with its size, and not copied.
    let large = script(
        "echo 'directory|4096'; echo 'regular file|2048'",
        "echo directory^|4096\necho regular file^|2048",
    );
    let copied = runtime(&large, 5000)
        .copy_out("loam-os-m-1", "/loam/work", "a/b", &target, 1024)
        .unwrap();
    assert_eq!(
        copied,
        Copied::Omitted {
            reason: Omission::TooLarge,
            bytes: Some(2048)
        }
    );
    assert_eq!(large.calls().len(), 1);
}

#[test]
fn a_container_without_the_wrapper_keeps_no_steps_code_and_one_gone_says_so() {
    let _spawning = spawning();
    let script = script(
        r#"case "$1 $2" in
  "container inspect") case "$5" in gone) echo 'Error: No such object: gone' >&2; exit 1 ;; esac ;;
esac"#,
        "echo %*| findstr /r /c:\"inspect.*gone\" >nul\nif not errorlevel 1 (echo Error: No such object: gone 1>&2& exit /b 1)",
    );
    let runtime = runtime(&script, 5000);
    // A container whose image has no step wrapper (the script answers no label) kept nothing:
    // a run in flight on it is lost.
    assert!(runtime.kept_exits("here", "r-1").unwrap().is_empty());
    let error = runtime.kept_exits("gone", "r-1").unwrap_err();
    assert!(error.is_missing(), "{error}");
    // Only the container is asked about; nothing is copied out of it.
    assert_eq!(
        script.calls(),
        vec![step_inspect("here"), step_inspect("gone")]
    );
}

/// What the wrapper's `--alive` prints, read: how long the step has run and the relay's port it
/// was told, or nothing for an answer the host cannot trust (#4464).
#[test]
fn a_running_steps_description_is_read_only_as_the_host_wrote_its_proxy() {
    assert_eq!(
        parse_alive(r#"{"elapsedMs":1500,"timeoutMs":60000,"proxy":"http://127.0.0.1:40100"}"#),
        Some(RunningStep {
            elapsed: Duration::from_millis(1500),
            proxy_port: Some(40_100),
        })
    );
    assert_eq!(
        parse_alive("{\"elapsedMs\":0,\"proxy\":null}\n"),
        Some(RunningStep {
            elapsed: Duration::ZERO,
            proxy_port: None,
        })
    );
    for out in [
        r#"{"elapsedMs":1,"proxy":"http://10.0.0.1:40100"}"#,
        r#"{"elapsedMs":1,"proxy":"http://127.0.0.1:99999"}"#,
        r#"{"elapsedMs":-1,"proxy":null}"#,
        // No such step runs.
        "null\n",
        "",
        "not json",
    ] {
        assert_eq!(parse_alive(out), None, "{out}");
    }
}

/// The stand-in tells the step wrapper's inspection from the follow label's by the format, which
/// a batch file cannot read whole (it holds `|`), so this runs on Unix only.
#[cfg(unix)]
#[test]
fn a_step_a_restart_left_running_is_asked_of_and_followed_through_the_wrapper_as_root() {
    let _spawning = spawning();
    let script = script(
        &format!(
            r#"case "$*" in
  *step-wait*) echo 1 ;;
  *State.Status*) echo running ;;
  "container "*) echo '{WRAPPED}' ;;
  *--alive*) echo '{{"elapsedMs":1500,"timeoutMs":60000,"proxy":"http://127.0.0.1:40100"}}' ;;
  *--wait*) echo 'line one' ;;
  "cp "*) cat "$(dirname "$0")/kept.tar" ;;
esac"#
        ),
        "",
    );
    std::fs::write(
        script.dir.path().join("kept.tar"),
        tar_of("r-1", "install\t0\nvalidate\t3\n"),
    )
    .unwrap();
    let runtime = runtime(&script, 5000);
    assert_eq!(
        runtime
            .step_running("loam-os-m-1", "r-1", "validate")
            .unwrap(),
        Some(RunningStep {
            elapsed: Duration::from_millis(1500),
            proxy_port: Some(40_100),
        })
    );
    let log = script.dir.path().join("validate.log");
    let exit = runtime
        .follow_step(
            "loam-os-m-1",
            "r-1",
            "validate",
            &log,
            Duration::from_secs(5),
        )
        .unwrap();
    // Its code is the one its run's file of codes holds, never the follow's own.
    assert_eq!(exit.code, Some(3));
    assert!(!exit.timed_out);
    assert_eq!(std::fs::read_to_string(&log).unwrap(), "line one\n");
    let wait_inspect = format!(
        "container inspect --format {{{{index .Config.Labels `{STEP_WAIT_LABEL}`}}}} loam-os-m-1"
    );
    let as_root =
        format!("exec --workdir / --user 0:0 --env NODE_OPTIONS= loam-os-m-1 {NODE} {STEP}");
    assert_eq!(
        script.calls(),
        vec![
            step_inspect("loam-os-m-1"),
            wait_inspect.clone(),
            "container inspect --format {{.State.Status}} loam-os-m-1".to_owned(),
            format!("{as_root} --alive r-1 validate"),
            step_inspect("loam-os-m-1"),
            wait_inspect,
            format!("{as_root} --wait r-1 validate"),
            step_inspect("loam-os-m-1"),
            format!("cp loam-os-m-1:{STEP_EXITS}/r-1 -"),
        ]
    );
}

/// A container that is not running (stopped, or paused, which refuses an `exec`) has no step to
/// take up and is not asked; one that is, whose `--alive` exits other than 0 (the runtime's own
/// errors exit 1 too), is an error, never "none" (#4464).
#[cfg(unix)]
#[test]
fn a_step_is_asked_of_only_in_a_running_container_and_a_failed_ask_is_an_error() {
    let _spawning = spawning();
    for state in ["paused", "exited"] {
        let script = script(
            &format!(
                r#"case "$*" in
  *step-wait*) echo 1 ;;
  *State.Status*) echo {state} ;;
  "container "*) echo '{WRAPPED}' ;;
  *) exit 9 ;;
esac"#
            ),
            "",
        );
        let runtime = runtime(&script, 5000);
        assert_eq!(
            runtime
                .step_running("loam-os-m-1", "r-1", "validate")
                .unwrap(),
            None,
            "{state}"
        );
        assert!(
            !script.calls().iter().any(|call| call.contains("--alive")),
            "{state}"
        );
    }
    let script = script(
        &format!(
            r#"case "$*" in
  *step-wait*) echo 1 ;;
  *State.Status*) echo running ;;
  "container "*) echo '{WRAPPED}' ;;
  *--alive*) echo 'Error response from daemon: container is restarting' >&2; exit 1 ;;
esac"#
        ),
        "",
    );
    let runtime = runtime(&script, 5000);
    assert!(
        runtime
            .step_running("loam-os-m-1", "r-1", "validate")
            .is_err()
    );
}

/// A container from an image whose wrapper cannot follow a step, or with no wrapper, is never
/// asked: its step is not taken up, and a follow of it is refused (#4464).
#[test]
fn a_container_without_the_follow_label_is_not_asked_of_its_steps() {
    let _spawning = spawning();
    let older = script_older();
    let docker = runtime(&older, 5000);
    assert_eq!(
        docker
            .step_running("loam-os-m-1", "r-1", "validate")
            .unwrap(),
        None
    );
    let log = older.dir.path().join("validate.log");
    assert!(
        docker
            .follow_step(
                "loam-os-m-1",
                "r-1",
                "validate",
                &log,
                Duration::from_secs(5)
            )
            .is_err()
    );
    assert_eq!(
        older.calls(),
        vec![step_inspect("loam-os-m-1"), step_inspect("loam-os-m-1")]
    );
}

#[test]
fn halt_owned_stops_by_inspected_id_and_refuses_foreign_containers() {
    let _spawning = spawning();
    let owned = script(
        r#"case "$1" in
  container) echo "cid-owned-1|m-1|h-1" ;;
  stop) exit 0 ;;
  *) exit 9 ;;
esac"#,
        "if \"%1\"==\"container\" (echo cid-owned-1^|m-1^|h-1& exit /b 0)\nif \"%1\"==\"stop\" exit /b 0\nexit /b 9",
    );
    let docker = runtime(&owned, 5000);
    assert_eq!(halt_owned(&docker, "loam-os-m-1", "h-1").unwrap(), None);
    assert!(
        owned
            .calls()
            .iter()
            .any(|call| call == "stop -t 0 cid-owned-1"),
        "{:?}",
        owned.calls()
    );

    let foreign = script(
        r#"case "$1" in
  container) echo "cid-other-1|m-1|h-2" ;;
  stop) exit 9 ;;
  *) exit 9 ;;
esac"#,
        "if \"%1\"==\"container\" (echo cid-other-1^|m-1^|h-2& exit /b 0)\nexit /b 9",
    );
    let docker = runtime(&foreign, 5000);
    assert_eq!(
        halt_owned(&docker, "loam-os-m-1", "h-1").unwrap(),
        Some(Owner::Workspace("h-2".to_owned()))
    );
    assert!(
        !foreign.calls().iter().any(|call| call.starts_with("stop ")),
        "{:?}",
        foreign.calls()
    );
}

#[test]
fn create_checkpoint_rejects_duplicate_mount_sizes_from_helper() {
    let _spawning = spawning();
    let hex = "a".repeat(64);
    let unix = format!(
        r#"case "$1 $2" in
  "volume inspect") echo "h-1" ;;
  "volume create"|"volume rm"|"rm --force") exit 0 ;;
  "create --name") echo "helper-cid-dup" ;;
  "start --attach") printf 'DIGEST={hex}  -\n1024\t/loam-dst/work\n2048\t/loam-dst/work\n' ;;
  *) exit 2 ;;
esac"#
    );
    let win = format!(
        "if \"%1 %2\"==\"volume inspect\" (echo h-1& exit /b 0)\n\
         if \"%1 %2\"==\"create --name\" (echo helper-cid-dup& exit /b 0)\n\
         if \"%1 %2\"==\"start --attach\" (echo DIGEST={hex}  -& echo 1024 /loam-dst/work& echo 2048 /loam-dst/work& exit /b 0)\n\
         exit /b 0"
    );
    let fake = script(&unix, &win);
    let docker = runtime(&fake, 5000);
    let err = docker
        .create_checkpoint(&CheckpointSpec {
            checkpoint: "c-dup".to_owned(),
            host: "h-1".to_owned(),
            made_by: None,
            image: "img@sha256:0".to_owned(),
            mounts: vec![
                CheckpointMount {
                    mount: "work".to_owned(),
                    source: "loam-os-m-1-work".to_owned(),
                    target: "loam-os-cp-c-dup-work".to_owned(),
                },
                CheckpointMount {
                    mount: "build".to_owned(),
                    source: "loam-os-m-1-build".to_owned(),
                    target: "loam-os-cp-c-dup-build".to_owned(),
                },
            ],
        })
        .unwrap_err();
    assert!(
        err.message.contains("duplicate"),
        "expected duplicate mount rejection: {err:?}"
    );
}

#[test]
fn colima_disk_usage_measures_volumes_with_apparent_bytes() {
    let _spawning = spawning();
    let fake = script(
        r#"case "$1" in
  container) echo 0 ;;
  ssh) case "$5" in
      df) printf 'Used Avail\n1000 5000\n' ;;
      sudo) printf '1000\t/var/lib/docker/volumes/loam-os-m-1-work/_data\n' ;;
    esac ;;
esac"#,
        "if \"%1\"==\"container\" (echo 0& exit /b 0)\nif \"%5\"==\"df\" (echo Used Avail& echo 1000 5000& exit /b 0)\necho 1000\t/var/lib/docker/volumes/loam-os-m-1-work/_data",
    );
    let colima = runtime(&fake, 5000).with_vm(Vm::Colima {
        program: fake.path.to_string_lossy().into_owned(),
        profile: "default".to_owned(),
    });
    let machine = MachineDisk {
        container: "loam-os-m-1".to_owned(),
        volumes: vec!["loam-os-m-1-work".to_owned()],
        baselines: BTreeMap::from([("loam-os-m-1-work".to_owned(), 1000)]),
        probe: "/loam/work".to_owned(),
    };
    let usage = colima.disk_usage(Some(&machine)).unwrap();
    assert_eq!(usage.machine_bytes, Some(0));
    assert!(
        fake.calls()
            .iter()
            .any(|call| call.contains("du -sxb -- /var/lib/docker/volumes/loam-os-m-1-work/_data")),
        "expected apparent-byte `du -sxb` matching checkpoint `du -sb`: {:?}",
        fake.calls()
    );
}
