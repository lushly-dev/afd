//! `CliRuntime` against stand-in runtime programs: scripts that answer as a real runtime's
//! command line would.

use super::*;
use std::sync::Mutex;

/// Held by every test that starts a program. On Linux a script written by one thread and
/// run while another thread forks can fail with `ETXTBSY` (rust-lang/rust#114554), because
/// the fork briefly inherits the open write handle; one test at a time avoids it.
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
            format!("#!/bin/sh\necho \"$@\" >> \"$(dirname \"$0\")/args.txt\"\n{unix}\n"),
        )
        .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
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

#[test]
fn podman_keeps_a_volume_that_exists_as_docker_does() {
    let _spawning = spawning();
    let script = script("exit 0", "exit /b 0");
    let podman = CliRuntime::new(
        "podman",
        script.path.to_string_lossy(),
        Duration::from_millis(5000),
    );
    podman
        .create_volume("loam-os-cache-afd", CACHE_LABEL, None)
        .unwrap();
    runtime(&script, 5000)
        .create_volume("loam-os-cache-afd", CACHE_LABEL, None)
        .unwrap();
    assert_eq!(
        script.calls(),
        vec![
            format!("volume create --ignore --label {LABEL}=cache loam-os-cache-afd"),
            format!("volume create --label {LABEL}=cache loam-os-cache-afd"),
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
    let script = script(
        r#"case "$1" in
  version) echo "29.9.3" ;;
  ps) printf 'loam-os-m-2\nloam-os-m-1\n\n' ;;
  volume) printf 'v1\nv2\nv3\n' ;;
esac"#,
        "if \"%1\"==\"version\" echo 29.9.3\nif \"%1\"==\"ps\" (echo loam-os-m-2& echo loam-os-m-1)\nif \"%1\"==\"volume\" (echo v1& echo v2& echo v3)",
    );
    let runtime = runtime(&script, 5000);
    assert_eq!(runtime.version().unwrap(), "29.9.3");
    assert_eq!(
        runtime.labelled().unwrap(),
        Labelled {
            containers: vec!["loam-os-m-1".to_owned(), "loam-os-m-2".to_owned()],
            volumes: vec!["v1".to_owned(), "v2".to_owned(), "v3".to_owned()],
        }
    );
    let calls = script.calls();
    assert!(
        calls.contains(&format!(
            "ps --all --filter label={LABEL} --format {{{{.Names}}}}"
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
    assert!(runtime.labelled().is_err());
}

#[test]
fn a_machine_is_made_labelled_idle_with_no_network_and_no_core_files() {
    let _spawning = spawning();
    let script = script("exit 0", "exit /b 0");
    let runtime = runtime(&script, 5000);
    runtime
        .create_volume("loam-os-m-1-work", "m-1", Some("d-1"))
        .unwrap();
    runtime
        .create_container(&ContainerSpec {
            name: container_name("m-1"),
            machine: "m-1".to_owned(),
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
    runtime.made_by("d-1").unwrap();
    assert_eq!(
        script.calls(),
        vec![
            format!(
                "volume create --label {LABEL}=m-1 --label {MADE_BY_LABEL}=d-1 loam-os-m-1-work"
            ),
            format!(
                "run --detach --name loam-os-m-1 --label {LABEL}=m-1 --network none --cpus 6 \
                 --memory 16384m --memory-swap 16384m --ulimit core=0 --cap-drop ALL \
                 --security-opt no-new-privileges --init --shm-size 2g --pull never \
                 --label {MADE_BY_LABEL}=d-1 --user 1000:1000 \
                 --mount type=volume,source=loam-os-m-1-work,target=/work \
                 --entrypoint /usr/bin/sleep session@sha256:abc infinity"
            ),
            format!("ps --all --filter label={MADE_BY_LABEL}=d-1 --format {{{{.Names}}}}"),
            format!("volume ls --filter label={MADE_BY_LABEL}=d-1 --format {{{{.Name}}}}"),
        ]
    );
}

#[test]
fn removing_what_is_not_there_is_false_and_any_other_failure_an_error() {
    let _spawning = spawning();
    // As Docker 29.9.3 answers (2026-11-27): `rm --force` of a missing name exits 0, so the
    // host asks with `container inspect` first, which answers "No such object".
    let script = script(
        r#"case "$1 $2" in
  "container inspect") case "$5" in gone) echo 'Error: No such object: gone' >&2; exit 1 ;; esac ;;
  "rm --force") case "$3" in stuck) echo 'Error response from daemon: device or resource busy' >&2; exit 1 ;; esac ;;
  "volume rm") case "$3" in
  gone) echo 'Error response from daemon: get gone: no such volume' >&2; exit 1 ;;
  odd) echo 'Cannot connect: dial unix /var/run/docker.sock: connect: No such file or directory' >&2; exit 1 ;;
esac ;;
esac"#,
        "echo %*| findstr /r /c:\"inspect.*gone\" >nul\nif not errorlevel 1 (echo Error: No such object: gone 1>&2& exit /b 1)\necho %*| findstr /c:\"rm --force stuck\" >nul\nif not errorlevel 1 (echo Error response from daemon: device or resource busy 1>&2& exit /b 1)\necho %*| findstr /c:\"volume rm gone\" >nul\nif not errorlevel 1 (echo Error response from daemon: get gone: no such volume 1>&2& exit /b 1)\necho %*| findstr /c:\"volume rm odd\" >nul\nif not errorlevel 1 (echo Cannot connect: dial unix /var/run/docker.sock: connect: No such file or directory 1>&2& exit /b 1)",
    );
    let runtime = runtime(&script, 5000);
    assert!(runtime.remove_container("here").unwrap());
    assert!(!runtime.remove_container("gone").unwrap());
    assert!(runtime.remove_container("stuck").is_err());
    assert!(!runtime.remove_volume("gone").unwrap());
    // A runtime that cannot be reached is an error, never "there was none".
    let error = runtime.remove_volume("odd").unwrap_err();
    assert!(!error.is_missing(), "{error}");
    assert!(runtime.remove_volume("here").unwrap());
    assert_eq!(
        script.calls(),
        vec![
            "container inspect --format {{.Id}} here",
            "rm --force here",
            "container inspect --format {{.Id}} gone",
            "container inspect --format {{.Id}} stuck",
            "rm --force stuck",
            "volume rm gone",
            "volume rm odd",
            "volume rm here",
        ]
    );
    let unreachable = CliRuntime::new(
        "docker",
        "loam-os-no-such-runtime-program",
        Duration::from_secs(5),
    );
    assert!(unreachable.remove_container("gone").is_err());
    assert!(unreachable.remove_volume("gone").is_err());
}

#[test]
fn a_stop_that_fails_names_the_error_past_a_warning_and_keeps_the_timeout() {
    let _spawning = spawning();
    let script = script(
        r#"case "$1" in
  exec) exec sleep 30 ;;
  restart) echo 'Flag --time has been deprecated, use --timeout instead' >&2; echo 'Error response from daemon: No such container: loam-os-m-1' >&2; exit 1 ;;
esac"#,
        "if \"%1\"==\"exec\" ping -n 30 127.0.0.1 >nul\nif \"%1\"==\"restart\" (echo Flag --time has been deprecated, use --timeout instead 1>&2& echo Error response from daemon: No such container: loam-os-m-1 1>&2& exit /b 1)",
    );
    let runtime = runtime(&script, 5000);
    let log = script.dir.path().join("validate.log");
    let exit = runtime
        .run_step("loam-os-m-1", &step(&["pnpm", "verify"], 300), &log)
        .unwrap();
    assert!(exit.timed_out);
    let stop = exit.stop_error.unwrap();
    assert!(
        stop.ends_with("Error response from daemon: No such container: loam-os-m-1"),
        "{stop}"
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
        vec!["exec --env CI=1 --workdir /work loam-os-m-1 pnpm verify --keep-going"]
    );
}

#[test]
fn a_step_past_its_timeout_is_killed_from_outside() {
    let _spawning = spawning();
    let script = script(
        r#"if [ "$1" = exec ]; then exec sleep 30; fi"#,
        "if \"%1\"==\"exec\" ping -n 30 127.0.0.1 >nul",
    );
    let runtime = runtime(&script, 5000);
    let log = script.dir.path().join("validate.log");
    let started = Instant::now();
    let exit = runtime
        .run_step("loam-os-m-1", &step(&["pnpm", "verify"], 300), &log)
        .unwrap();
    assert!(exit.timed_out);
    assert_eq!(exit.code, None);
    assert!(started.elapsed() < Duration::from_secs(10));
    assert_eq!(
        script.calls().last().map(String::as_str),
        Some("restart -t 0 loam-os-m-1")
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
            {"Names":"other","Labels":"com.example=1","Size":"8GB"}]}"#,
    )
    .unwrap();
    assert_eq!(
        disk.volumes,
        BTreeMap::from([("loam-os-m-1-build".to_owned(), 48_000_000_000)])
    );
    assert_eq!(
        disk.containers,
        BTreeMap::from([("loam-os-m-1".to_owned(), 1_200_000_000)])
    );
    assert!(parse_disk("not json").is_err());
    assert!(
        parse_disk(r#"{"Volumes":[{"Name":"v","Labels":"dev.lushly.loam-os=m","Size":"?"}]}"#)
            .is_err()
    );
}

#[test]
fn names_are_the_hosts_own() {
    assert_eq!(container_name("m-01"), "loam-os-m-01");
    assert_eq!(volume_name("m-01", "work"), "loam-os-m-01-work");
    assert_eq!(cache_volume_name("afd"), "loam-os-cache-afd");
    assert_eq!(
        machine_volumes("m-01", "afd"),
        BTreeMap::from([
            ("build".to_owned(), "loam-os-m-01-build".to_owned()),
            ("downloads".to_owned(), "loam-os-cache-afd".to_owned()),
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
fn a_docker_or_podman_runtime_keeps_no_steps_code_and_says_when_its_container_is_gone() {
    let _spawning = spawning();
    let script = script(
        r#"case "$1 $2" in
  "container inspect") case "$5" in gone) echo 'Error: No such object: gone' >&2; exit 1 ;; esac ;;
esac"#,
        "echo %*| findstr /r /c:\"inspect.*gone\" >nul\nif not errorlevel 1 (echo Error: No such object: gone 1>&2& exit /b 1)",
    );
    let runtime = runtime(&script, 5000);
    // Nothing of a step's end outlives the host's process on them: a run in flight is lost.
    assert!(runtime.kept_exits("here", "r-1").unwrap().is_empty());
    let error = runtime.kept_exits("gone", "r-1").unwrap_err();
    assert!(error.is_missing(), "{error}");
    // Only the container is asked about; nothing runs in it.
    assert_eq!(
        script.calls(),
        vec![
            "container inspect --format {{.Id}} here",
            "container inspect --format {{.Id}} gone",
        ]
    );
}
