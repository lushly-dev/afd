//! The session image's step wrapper (`image/step.mjs`, #3262), run by Node: the step's code passed
//! through and kept, its environment and directory taken from the arguments and never the
//! wrapper's own, no code kept past its timeout, and its refusals. Its directory is the test's,
//! so these show what it does with a step's end; `real_kept_exits` shows on a real runtime that a
//! step cannot write a code. A runner that is root runs the steps as `nobody`, since the wrapper
//! refuses a root step.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use loam_os_host::runtime::{STEP, STEP_EXITS, STEP_EXITS_LABEL, STEP_OUTPUTS, STEP_WAIT_LABEL};

fn manifest() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// The wrapper, copied with its directories of codes and of output moved to `exits` and `steps`.
fn wrapper(dir: &Path, exits: &Path, steps: &Path) -> PathBuf {
    let text = std::fs::read_to_string(manifest().join("image/step.mjs")).unwrap();
    let fixed = format!("const EXITS = '{STEP_EXITS}';");
    let outputs = format!("const STEPS = '{STEP_OUTPUTS}';");
    assert!(
        text.contains(&fixed) && text.contains(&outputs),
        "the wrapper's directories are the host's"
    );
    let path = dir.join("step.mjs");
    std::fs::write(
        &path,
        text.replace(&fixed, &format!("const EXITS = '{}';", exits.display()))
            .replace(&outputs, &format!("const STEPS = '{}';", steps.display())),
    )
    .unwrap();
    path
}

fn id(flag: &str) -> String {
    let out = Command::new("id").arg(flag).output().unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

fn root() -> bool {
    id("-u") == "0"
}

/// The user the steps run as: the runner, or `nobody` when the runner is root.
fn user() -> String {
    if root() {
        "65534:65534".to_owned()
    } else {
        format!("{}:{}", id("-u"), id("-g"))
    }
}

struct Wrapped {
    _dir: tempfile::TempDir,
    step: PathBuf,
    exits: PathBuf,
    steps: PathBuf,
}

fn wrapped() -> Wrapped {
    let dir = tempfile::tempdir().unwrap();
    let exits = dir.path().join("exits");
    let steps = dir.path().join("steps");
    for made in [&exits, &steps] {
        std::fs::create_dir(made).unwrap();
        std::fs::set_permissions(made, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let step = wrapper(dir.path(), &exits, &steps);
    Wrapped {
        _dir: dir,
        step,
        exits,
        steps,
    }
}

impl Wrapped {
    fn run(&self, args: &[&str]) -> Output {
        Command::new("node")
            .arg(&self.step)
            .args(args)
            .current_dir("/")
            .output()
            .expect("node, to run image/step.mjs")
    }

    /// The step `line`, run by `sh -c` as [`user`] in `/`, labelled `label`, with `env` before it.
    fn sh(&self, label: &str, timeout_ms: &str, env: &[&str], line: &str) -> Output {
        let user = user();
        let mut args = vec!["r-1", label, user.as_str(), timeout_ms, "/"];
        args.extend(env);
        args.extend(["--", "sh", "-c", line]);
        self.run(&args)
    }

    fn kept(&self, run: &str) -> Option<String> {
        std::fs::read_to_string(self.exits.join(run)).ok()
    }

    /// The output the wrapper kept of the step `file` (its label, URL-encoded) of `r-1`.
    fn output(&self, file: &str) -> Option<String> {
        std::fs::read_to_string(self.steps.join("r-1").join(format!("{file}.log"))).ok()
    }

    /// [`Self::sh`], started and left running.
    fn start(&self, label: &str, env: &[&str], line: &str) -> std::process::Child {
        let user = user();
        let mut args = vec!["r-1", label, user.as_str(), "60000", "/"];
        args.extend(env);
        args.extend(["--", "sh", "-c", line]);
        Command::new("node")
            .arg(&self.step)
            .args(&args)
            .current_dir("/")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }
}

#[test]
fn the_wrapper_passes_the_steps_code_through_and_keeps_it() {
    let wrapped = wrapped();
    // `NODE_OPTIONS` among the step's variables reaches the step alone: in the wrapper's own
    // environment it would make Node fail to start. An explicit `HOME` and `__proto__` are kept.
    let out = wrapped.sh(
        "install",
        "60000",
        &[
            "NODE_OPTIONS=--require=/no/such/file.cjs",
            "GREETING=hello there",
            "HOME=/root",
            "__proto__=kept",
        ],
        "echo \"$GREETING|$NODE_OPTIONS|$HOME|$(env | grep -c '^__proto__=kept$')|$(pwd)\"; exit 3",
    );
    assert_eq!(out.status.code(), Some(3), "{out:?}");
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "hello there|--require=/no/such/file.cjs|/root|1|/\n"
    );
    let out = wrapped.sh("validate", "60000", &[], "true");
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(
        wrapped.kept("r-1").as_deref(),
        Some("install\t3\nvalidate\t0\n")
    );
    let mode = std::fs::metadata(wrapped.exits.join("r-1"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o077, 0, "{mode:o}");
}

/// A step that ends past its timeout (as one does while its host is down) keeps no code, so a
/// host that restarts never settles it as passed.
#[test]
fn a_step_that_ends_past_its_timeout_keeps_no_code() {
    let wrapped = wrapped();
    // Within the timeout, but inside its last 10 s, as the host's clock may already have passed.
    let out = wrapped.sh("validate", "10500", &[], "sleep 1; exit 0");
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("of its timeout or past it"),
        "{out:?}"
    );
    assert_eq!(wrapped.kept("r-1"), None);
}

#[test]
fn the_step_runs_in_the_directory_it_names() {
    let wrapped = wrapped();
    let user = user();
    let out = wrapped.run(&["r-1", "validate", &user, "60000", "/usr", "--", "pwd"]);
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "/usr");
    // One it cannot enter, as the step's user, ends the step with 125.
    let out = wrapped.run(&[
        "r-1",
        "nowhere",
        &user,
        "60000",
        "/no/such/dir",
        "--",
        "pwd",
    ]);
    assert_eq!(out.status.code(), Some(125), "{out:?}");
}

#[test]
fn a_step_killed_by_a_signal_keeps_no_code_and_the_wrapper_ends_the_same_way() {
    let wrapped = wrapped();
    let out = wrapped.sh("validate", "60000", &[], "kill -TERM $$");
    assert_eq!(out.status.signal(), Some(15), "{out:?}");
    assert_eq!(wrapped.kept("r-1"), None);
}

#[test]
fn the_wrapper_refuses_what_the_host_would_not_send_and_a_root_step() {
    let wrapped = wrapped();
    let user = user();
    let u = user.as_str();
    for args in [
        vec!["../r-1", "validate", u, "60000", "/", "--", "true"],
        vec![
            "r-1",
            "validate",
            "no-such-user-here",
            "60000",
            "/",
            "--",
            "true",
        ],
        vec!["r-1", "validate", u, "soon", "/", "--", "true"],
        vec!["r-1", "validate", u, "60000", "relative", "--", "true"],
        vec![
            "r-1",
            "validate",
            u,
            "60000",
            "/",
            "NOT AN ASSIGNMENT",
            "--",
            "true",
        ],
        vec!["r-1", "validate", u, "60000", "/", "true"],
        vec!["r-1", "validate", u, "--", "true"],
        vec!["r-1", "validate", u, "60000", "/", "--"],
        // Root in any spelling: a root step could write its own code.
        vec!["r-1", "validate", "0", "60000", "/", "--", "true"],
        vec!["r-1", "validate", "00:0", "60000", "/", "--", "true"],
        vec!["r-1", "validate", "root", "60000", "/", "--", "true"],
    ] {
        let out = wrapped.run(&args);
        assert_eq!(out.status.code(), Some(125), "{args:?}: {out:?}");
        assert!(
            String::from_utf8_lossy(&out.stderr).starts_with("loam-os step: "),
            "{out:?}"
        );
    }
    // A user it cannot switch to, as a runner that is not root cannot: refused, not a crash.
    if !root() {
        let out = wrapped.run(&["r-1", "validate", "65534:65534", "60000", "/", "--", "true"]);
        assert_eq!(out.status.code(), Some(125), "{out:?}");
    }
    assert_eq!(wrapped.kept("r-1"), None);
    // A program that is not there exits as the shell's `exec` does, as the step's code. The image
    // is Linux, whose `/bin/sh` exits 127; macOS's (bash 3.2 as `sh`) exits 126 with "cannot
    // execute" (#4529). The wrapper takes the code from the shell, so elsewhere only a refusal
    // code from the shell is expected, kept as the step's.
    let out = wrapped.run(&["r-1", "missing", u, "60000", "/", "--", "/no/such/program"]);
    let code = out.status.code();
    if cfg!(target_os = "linux") {
        assert_eq!(code, Some(127), "{out:?}");
    } else {
        assert!(matches!(code, Some(126 | 127)), "{out:?}");
    }
    assert_eq!(
        wrapped.kept("r-1"),
        Some(format!("missing\t{}\n", code.unwrap()))
    );
}

#[test]
fn a_directory_others_can_use_keeps_nothing_but_the_step_still_ends_as_it_did() {
    let wrapped = wrapped();
    std::fs::set_permissions(&wrapped.exits, std::fs::Permissions::from_mode(0o755)).unwrap();
    let out = wrapped.sh("validate", "60000", &[], "exit 4");
    assert_eq!(out.status.code(), Some(4), "{out:?}");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("was not kept"),
        "{out:?}"
    );
    assert_eq!(wrapped.kept("r-1"), None);
}

/// The image installs the wrapper where the host runs it, makes its directory root's alone, and
/// says it has it with the label the host looks for.
#[test]
fn the_image_installs_the_wrapper_where_the_host_looks() {
    let containerfile = std::fs::read_to_string(manifest().join("image/Containerfile")).unwrap();
    assert!(containerfile.contains(&format!("COPY step.mjs {STEP}")));
    assert!(containerfile.contains(&format!("/usr/local/bin/node --check {STEP}")));
    assert!(containerfile.contains(&format!("install -d -o root -g root -m 0700 {STEP_EXITS}")));
    assert!(containerfile.contains(&format!("{STEP_EXITS_LABEL}=\"1\"")));
    assert!(containerfile.contains(&format!(
        "install -d -o root -g root -m 0700 {STEP_OUTPUTS}"
    )));
    assert!(containerfile.contains(&format!("{STEP_WAIT_LABEL}=\"1\"")));
}

/// The step's output and errors reach the host and its file in the machine in the order written,
/// and `--wait` gives the file back once the step has ended (#4464).
#[test]
fn the_steps_output_is_kept_in_the_machine_as_the_host_saw_it() {
    let wrapped = wrapped();
    let out = wrapped.sh(
        "loam-os:checkout",
        "60000",
        &[],
        "echo one; echo two >&2; echo three; exit 2",
    );
    assert_eq!(out.status.code(), Some(2), "{out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout), "one\ntwo\nthree\n");
    // The label is URL-encoded for the file's name.
    assert_eq!(
        wrapped.output("loam-os%3Acheckout").as_deref(),
        Some("one\ntwo\nthree\n")
    );
    let mode = std::fs::metadata(wrapped.steps.join("r-1"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o077, 0, "{mode:o}");
    let waited = wrapped.run(&["--wait", "r-1", "loam-os:checkout"]);
    assert_eq!(waited.status.code(), Some(0), "{waited:?}");
    assert_eq!(String::from_utf8_lossy(&waited.stdout), "one\ntwo\nthree\n");
    // It has ended: `--alive` says so.
    let alive = wrapped.run(&["--alive", "r-1", "loam-os:checkout"]);
    assert_eq!(alive.status.code(), Some(0), "{alive:?}");
    assert_eq!(String::from_utf8_lossy(&alive.stdout), "null\n");
    // A step it knows nothing of.
    let none = wrapped.run(&["--wait", "r-1", "never"]);
    assert_eq!(none.status.code(), Some(3), "{none:?}");
}

/// A host that stops reading takes nothing from the step: it runs on, its file gets everything and
/// its code is kept.
#[test]
fn a_host_that_stops_reading_leaves_the_step_and_its_file_whole() {
    let wrapped = wrapped();
    let user = user();
    let mut child = Command::new("node")
        .arg(&wrapped.step)
        .args([
            "r-1",
            "validate",
            user.as_str(),
            "60000",
            "/",
            "--",
            "sh",
            "-c",
            "sleep 1; i=0; while [ $i -lt 2000 ]; do echo line $i; i=$((i+1)); done; exit 5",
        ])
        .current_dir("/")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    // The host goes before the step writes anything.
    drop(child.stdout.take());
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(5));
    let kept = wrapped.output("validate").unwrap();
    assert_eq!(kept.lines().count(), 2000);
    assert!(kept.ends_with("line 1999\n"), "{kept}");
    assert_eq!(wrapped.kept("r-1").as_deref(), Some("validate\t5\n"));
}

/// A host that stays but reads nothing pauses the step once its copy is full (1 MiB); a step whose
/// last bytes fit in the paused pipe ends there, and still has all of its output kept, its end
/// included, and its code.
#[test]
fn a_host_that_reads_nothing_still_leaves_the_end_of_the_output_kept() {
    let wrapped = wrapped();
    let user = user();
    let mut child = Command::new("node")
        .arg(&wrapped.step)
        .args([
            "r-1",
            "validate",
            user.as_str(),
            "60000",
            "/",
            "--",
            "sh",
            "-c",
            "head -c 1175000 /dev/zero | tr '\\0' x; echo; echo last line; exit 3",
        ])
        .current_dir("/")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    // Held open and never read until the wrapper has ended.
    let held = child.stdout.take();
    let status = child.wait().unwrap();
    drop(held);
    assert_eq!(status.code(), Some(3));
    let kept = wrapped.output("validate").unwrap();
    assert_eq!(kept.len(), 1_175_000 + 1 + "last line\n".len());
    assert!(kept.ends_with("x\nlast line\n"));
    assert_eq!(wrapped.kept("r-1").as_deref(), Some("validate\t3\n"));
}

/// A restarted host asks whether a step still runs, and follows it: `--alive` names how long it
/// has run and the proxy it was told, and `--wait` copies what it wrote before and after, ending
/// only when the wrapper does (#4464).
/// `--alive` reads `/proc`, which only Linux has; the machines are Linux.
#[cfg(target_os = "linux")]
#[test]
fn a_running_step_is_found_and_followed_to_its_end() {
    let wrapped = wrapped();
    let mut child = wrapped.start(
        "validate",
        &["HTTPS_PROXY=http://127.0.0.1:40100"],
        "echo before; sleep 2; echo after; exit 4",
    );
    std::thread::sleep(std::time::Duration::from_millis(700));
    let alive = wrapped.run(&["--alive", "r-1", "validate"]);
    assert_eq!(alive.status.code(), Some(0), "{alive:?}");
    let said: serde_json::Value = serde_json::from_slice(&alive.stdout).unwrap();
    assert_eq!(said["proxy"], "http://127.0.0.1:40100", "{said}");
    assert_eq!(said["timeoutMs"], 60_000, "{said}");
    let elapsed = said["elapsedMs"].as_u64().unwrap();
    assert!((300..10_000).contains(&elapsed), "{said}");
    // Another step of the run, or another run, is not this one.
    let other = wrapped.run(&["--alive", "r-2", "validate"]);
    assert_eq!(other.status.code(), Some(0), "{other:?}");
    assert_eq!(String::from_utf8_lossy(&other.stdout), "null\n");
    let waited = wrapped.run(&["--wait", "r-1", "validate"]);
    assert_eq!(waited.status.code(), Some(0), "{waited:?}");
    assert_eq!(String::from_utf8_lossy(&waited.stdout), "before\nafter\n");
    // The wait ended with the wrapper, which kept the code.
    assert_eq!(child.wait().unwrap().code(), Some(4));
    assert_eq!(wrapped.kept("r-1").as_deref(), Some("validate\t4\n"));
}

#[test]
fn the_wrappers_modes_refuse_what_the_host_would_not_send() {
    let wrapped = wrapped();
    for args in [
        vec!["--alive", "../r-1", "validate"],
        vec!["--alive", "r-1"],
        vec!["--wait", "r-1", "validate", "extra"],
        vec!["--wait", "r-1", "two\tparts"],
    ] {
        let out = wrapped.run(&args);
        assert_eq!(out.status.code(), Some(125), "{args:?}: {out:?}");
    }
}

/// A directory of output others could use keeps nothing, and the step runs as it would have.
#[test]
fn an_output_directory_others_can_use_keeps_no_output_but_the_step_runs() {
    let wrapped = wrapped();
    std::fs::set_permissions(&wrapped.steps, std::fs::Permissions::from_mode(0o755)).unwrap();
    let out = wrapped.sh("validate", "60000", &[], "echo hi; exit 0");
    assert_eq!(out.status.code(), Some(0), "{out:?}");
    assert_eq!(String::from_utf8_lossy(&out.stdout), "hi\n");
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("output is not kept"),
        "{out:?}"
    );
    assert_eq!(wrapped.output("validate"), None);
    assert_eq!(wrapped.kept("r-1").as_deref(), Some("validate\t0\n"));
}
