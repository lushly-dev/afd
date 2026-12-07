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
use std::process::{Command, Output};

use loam_os_host::runtime::{STEP, STEP_EXITS, STEP_EXITS_LABEL};

fn manifest() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// The wrapper, copied with its directory of codes moved to `exits`.
fn wrapper(dir: &Path, exits: &Path) -> PathBuf {
    let text = std::fs::read_to_string(manifest().join("image/step.mjs")).unwrap();
    let fixed = format!("const EXITS = '{STEP_EXITS}';");
    assert!(
        text.contains(&fixed),
        "the wrapper's directory is the host's"
    );
    let path = dir.join("step.mjs");
    std::fs::write(
        &path,
        text.replace(&fixed, &format!("const EXITS = '{}';", exits.display())),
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
}

fn wrapped() -> Wrapped {
    let dir = tempfile::tempdir().unwrap();
    let exits = dir.path().join("exits");
    std::fs::create_dir(&exits).unwrap();
    std::fs::set_permissions(&exits, std::fs::Permissions::from_mode(0o700)).unwrap();
    let step = wrapper(dir.path(), &exits);
    Wrapped {
        _dir: dir,
        step,
        exits,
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
}
