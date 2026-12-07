//! `umbel-hook print-settings claude-code --merge <file>` and `--workspace <dir>` (#3700, slice 2):
//! a merge keeps every key and hook of the file, in its order, and adds each of the fragment's
//! entries only where no hook already runs its command, so a second run prints its input
//! unchanged; a file that is not a JSON object, or cannot be read, is refused with a suggestion;
//! the file is never written. `--workspace` goes into each hook's command, quoted for a shell
//! where it must be, and an event's own `--workspace` takes precedence over `UMBEL_WORKSPACE`.
//! Every settings file here is invented.
use crate::support;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use support::{FIXTURE, Fx, Ran};

/// A settings file with an unrelated hook on one of the fragment's events and on another, and keys
/// in an order no sorted map would keep.
const EXISTING: &str = r#"{
  "permissions": {
    "allow": ["Bash(ls:*)"]
  },
  "model": "claude-synthetic-1",
  "hooks": {
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "notify-done --quiet"
          }
        ]
      }
    ],
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "check-shell"
          }
        ]
      }
    ]
  },
  "env": {
    "EXAMPLE_FLAG": "1"
  }
}
"#;

fn write(fx: &Fx, name: &str, text: &str) -> PathBuf {
    let path = fx.dir.path().join(name);
    std::fs::write(&path, text).unwrap();
    path
}

fn print(fx: &Fx, extra: &[&str]) -> Ran {
    let mut args = vec!["print-settings", "claude-code"];
    args.extend_from_slice(extra);
    fx.run_with(&fx.environment(), &args, b"")
}

fn merge(fx: &Fx, file: &Path) -> Ran {
    print(fx, &["--merge", file.to_str().unwrap()])
}

/// The commands of `event`'s hooks, in order.
fn commands(settings: &Value, event: &str) -> Vec<String> {
    settings["hooks"][event]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|group| group["hooks"].as_array().unwrap().clone())
        .map(|hook| hook["command"].as_str().unwrap().to_owned())
        .collect()
}

/// `path`, a POSIX absolute path, made absolute on this platform too: Windows reads a path as
/// absolute only with its drive, and `--workspace` refuses one that is not (#4130). `:` needs no
/// quoting, so each command's quoting is the same on every platform.
fn absolute(path: &str) -> String {
    if cfg!(windows) {
        format!("C:{path}")
    } else {
        path.to_owned()
    }
}

#[test]
fn a_merge_keeps_what_the_file_has_and_adds_the_hooks() {
    let fx = Fx::new();
    let file = write(&fx, "settings.json", EXISTING);
    let ran = merge(&fx, &file);
    assert_eq!((ran.code, ran.stderr.as_str()), (0, ""));
    let merged: Value = serde_json::from_str(&ran.stdout).unwrap();

    // Every key the file had, with its value, and nothing else outside "hooks".
    let before: Value = serde_json::from_str(EXISTING).unwrap();
    for key in ["permissions", "model", "env"] {
        assert_eq!(merged[key], before[key], "{key}");
    }
    assert_eq!(merged.as_object().unwrap().len(), 4);
    // The unrelated hooks are kept: the one on Stop first, then the hook's own.
    assert_eq!(merged["hooks"]["PreToolUse"], before["hooks"]["PreToolUse"]);
    assert_eq!(
        commands(&merged, "Stop"),
        ["notify-done --quiet", "umbel-hook claude-code stop"]
    );
    assert_eq!(merged["hooks"]["Stop"][1]["hooks"][0]["async"], true);
    for (event, command) in [
        ("SessionStart", "umbel-hook claude-code session-start"),
        ("PreCompact", "umbel-hook claude-code pre-compact"),
        ("SessionEnd", "umbel-hook claude-code session-end"),
    ] {
        assert_eq!(commands(&merged, event), [command], "{event}");
    }
    // Each added entry is the fragment's own.
    let fragment: Value = serde_json::from_str(&print(&fx, &[]).stdout).unwrap();
    for event in ["SessionStart", "PreCompact", "SessionEnd"] {
        assert_eq!(merged["hooks"][event], fragment["hooks"][event], "{event}");
    }
    assert_eq!(merged["hooks"]["Stop"][1], fragment["hooks"]["Stop"][0]);

    // The file's key order is kept, and new events follow the file's own.
    let order = |text: &str, keys: &[&str]| {
        let at: Vec<usize> = keys
            .iter()
            .map(|key| text.find(&format!("\"{key}\"")).unwrap())
            .collect();
        assert!(at.windows(2).all(|w| w[0] < w[1]), "{keys:?} in {text}");
    };
    order(&ran.stdout, &["permissions", "model", "hooks", "env"]);
    order(
        &ran.stdout,
        &[
            "Stop",
            "PreToolUse",
            "SessionStart",
            "PreCompact",
            "SessionEnd",
        ],
    );

    // It wrote nothing: the file is as it was, and nothing else appeared beside it.
    assert_eq!(std::fs::read_to_string(&file).unwrap(), EXISTING);
    let mut names: Vec<String> = std::fs::read_dir(fx.dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert_eq!(names, ["example", "settings.json", "ws"]);
    assert!(!fx.state().exists());
    assert!(fx.calls().is_empty());
}

#[test]
fn a_second_merge_prints_its_input_unchanged() {
    let fx = Fx::new();
    for (name, text) in [
        ("existing.json", EXISTING),
        ("empty.json", "{}"),
        ("no-hooks.json", "{\"model\": \"claude-synthetic-1\"}\n"),
    ] {
        let file = write(&fx, name, text);
        let first = merge(&fx, &file);
        assert_eq!(first.code, 0, "{name}: {}", first.stderr);
        let once = write(&fx, &format!("once-{name}"), &first.stdout);
        let second = merge(&fx, &once);
        assert_eq!(second.code, 0, "{name}: {}", second.stderr);
        assert_eq!(second.stdout, first.stdout, "{name}");
    }
    // The same holds with --workspace, and a hook with another workspace is a different command.
    let file = write(&fx, "settings.json", EXISTING);
    let path = file.to_str().unwrap();
    let ws = absolute("/srv/umbel ws");
    let first = print(&fx, &["--workspace", &ws, "--merge", path]);
    let once = write(&fx, "once.json", &first.stdout);
    let second = print(
        &fx,
        &["--merge", once.to_str().unwrap(), "--workspace", &ws],
    );
    assert_eq!((second.code, &second.stdout), (0, &first.stdout));
    let other = print(
        &fx,
        &[
            "--merge",
            once.to_str().unwrap(),
            "--workspace",
            &absolute("/srv/other"),
        ],
    );
    let other: Value = serde_json::from_str(&other.stdout).unwrap();
    assert_eq!(
        commands(&other, "SessionEnd"),
        [
            format!("umbel-hook claude-code session-end --workspace '{ws}'"),
            format!(
                "umbel-hook claude-code session-end --workspace {}",
                absolute("/srv/other")
            ),
        ]
    );
}

#[test]
fn a_file_that_is_not_a_json_object_is_refused_with_a_suggestion() {
    let fx = Fx::new();
    for (name, text, message) in [
        ("array.json", "[]", "is not a JSON object"),
        ("string.json", "\"hooks\"", "is not a JSON object"),
        ("null.json", "null", "is not a JSON object"),
        ("empty.json", "", "is not JSON"),
        ("broken.json", "{\"hooks\": {", "is not JSON"),
        (
            "hooks.json",
            "{\"hooks\": []}",
            "\"hooks\" is not an object",
        ),
        ("event.json", "{\"hooks\": {\"Stop\": {}}}", "is not a list"),
        (
            "other-event.json",
            "{\"hooks\": {\"PreToolUse\": {}}}",
            "is not a list",
        ),
    ] {
        let file = write(&fx, name, text);
        let ran = merge(&fx, &file);
        assert_eq!((ran.code, ran.stdout.as_str()), (1, ""), "{name}");
        assert!(
            ran.stderr.starts_with("umbel-hook: settings-invalid: ")
                && ran.stderr.contains(message),
            "{name}: {}",
            ran.stderr
        );
        assert!(
            ran.stderr.contains("without --merge"),
            "{name}: no suggestion in {}",
            ran.stderr
        );
        // Neither the file's text nor its path reaches stderr.
        assert!(!ran.stderr.contains(name), "{}", ran.stderr);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text, "{name}");
    }
    // Bytes that are not UTF-8 are not JSON either.
    let latin1 = fx.dir.path().join("latin1.json");
    std::fs::write(&latin1, b"{\"model\": \"caf\xe9\"}").unwrap();
    let ran = merge(&fx, &latin1);
    assert_eq!(ran.code, 1);
    assert!(
        ran.stderr
            .starts_with("umbel-hook: settings-invalid: the settings file is not JSON"),
        "{}",
        ran.stderr
    );
}

#[test]
fn an_unreadable_file_is_refused_with_a_suggestion() {
    let fx = Fx::new();
    let missing = fx.dir.path().join("no-such-settings.json");
    for path in [missing.as_path(), fx.workspace().as_path()] {
        let ran = merge(&fx, path);
        assert_eq!(
            (ran.code, ran.stdout.as_str()),
            (1, ""),
            "{}",
            path.display()
        );
        assert!(
            ran.stderr.starts_with("umbel-hook: settings-unreadable: ")
                && ran.stderr.contains("Check the path"),
            "{}",
            ran.stderr
        );
        assert!(!ran.stderr.contains(&*fx.dir.path().to_string_lossy()));
    }
    assert!(!missing.exists());
    assert!(!fx.state().exists());
}

#[test]
fn print_settings_refuses_a_bad_option() {
    let fx = Fx::new();
    for args in [
        &["--merge"][..],
        &["--workspace"],
        &["--workspace", "umbel-ws"],
        &["--workspace", "/a", "--workspace", "/b"],
        &["--merge", "a.json", "--merge", "b.json"],
        &["--write"],
    ] {
        let ran = print(&fx, args);
        assert_eq!((ran.code, ran.stdout.as_str()), (2, ""), "{args:?}");
        assert!(
            ran.stderr.starts_with("umbel-hook: invalid-arguments: ")
                && ran.stderr.contains("usage:"),
            "{args:?}: {}",
            ran.stderr
        );
    }
}

#[test]
fn print_settings_workspace_goes_into_each_command() {
    let fx = Fx::new();
    let ws = absolute("/home/example/umbel-ws");
    let ran = print(&fx, &["--workspace", &ws]);
    assert_eq!(ran.code, 0, "{}", ran.stderr);
    let settings: Value = serde_json::from_str(&ran.stdout).unwrap();
    for (event, word) in [
        ("SessionStart", "session-start"),
        ("Stop", "stop"),
        ("PreCompact", "pre-compact"),
        ("SessionEnd", "session-end"),
    ] {
        assert_eq!(
            commands(&settings, event),
            [format!("umbel-hook claude-code {word} --workspace {ws}")]
        );
    }
    // A path with a space, or a quote, is one shell word.
    let ran = print(
        &fx,
        &["--workspace", &absolute("/home/example/My Umbel's ws")],
    );
    let settings: Value = serde_json::from_str(&ran.stdout).unwrap();
    assert_eq!(
        commands(&settings, "Stop"),
        [format!(
            r"umbel-hook claude-code stop --workspace '{}/home/example/My Umbel'\''s ws'",
            if cfg!(windows) { "C:" } else { "" }
        )]
    );
}

/// The command a hook runs, through `sh -c` as Claude Code runs it, reaches the hook with the
/// workspace as one argument.
#[cfg(unix)]
#[test]
fn a_quoted_workspace_reaches_the_hook_as_one_argument() {
    let fx = Fx::new();
    let spaced = fx.dir.path().join("My Umbel's ws");
    std::fs::create_dir_all(&spaced).unwrap();
    let ran = print(&fx, &["--workspace", spaced.to_str().unwrap()]);
    let settings: Value = serde_json::from_str(&ran.stdout).unwrap();
    let command = &commands(&settings, "SessionStart")[0];
    // `umbel-hook` here prints its arguments, one per line, instead of running.
    let shown = command.replacen("umbel-hook", "printf '%s\\n'", 1);
    let output = std::process::Command::new("sh")
        .arg("-c")
        .arg(&shown)
        .output()
        .unwrap();
    let words: Vec<String> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        words,
        [
            "claude-code",
            "session-start",
            "--workspace",
            spaced.to_str().unwrap()
        ]
    );
}

#[test]
fn an_event_s_workspace_takes_precedence_over_the_environment() {
    let fx = Fx::new();
    let transcript = fx.transcript("session.jsonl", FIXTURE);
    // UMBEL_WORKSPACE names a decoy; the flag names the fixture's workspace.
    let decoy = fx.dir.path().join("decoy");
    std::fs::create_dir_all(&decoy).unwrap();
    let mut environment = fx.environment();
    environment.workspace = Some(decoy.clone().into_os_string());
    let workspace = fx.workspace();
    let flag = workspace.to_str().unwrap();
    for (event, hook) in [("Stop", "stop"), ("SessionEnd", "session-end")] {
        let stdin = fx.stdin(event, &transcript);
        let ran = fx.run_with(
            &environment,
            &["claude-code", hook, "--workspace", flag],
            stdin.to_string().as_bytes(),
        );
        assert_eq!(ran.code, 0, "{}", ran.stderr);
        assert!(!ran.stderr.contains("invalid-arguments"), "{}", ran.stderr);
    }
    let calls = fx.calls();
    assert!(!calls.is_empty());
    for call in &calls {
        let args = call["args"].as_array().unwrap();
        assert_eq!(args[0], "--workspace");
        assert_eq!(args[1], json!(flag));
    }
    assert!(!decoy.join("calls.jsonl").exists());

    // With --sweep, in either order, and on the generic profile too.
    let stdin = fx.stdin("SessionEnd", &transcript);
    let ran = fx.run_with(
        &environment,
        &["claude-code", "session-end", "--sweep", "--workspace", flag],
        stdin.to_string().as_bytes(),
    );
    assert!(!ran.stderr.contains("invalid-arguments"), "{}", ran.stderr);
    let before = fx.calls().len();
    let ran = fx.run_with(
        &environment,
        &["generic", "session-start", "--workspace", flag],
        b"{}",
    );
    assert_eq!(ran.code, 0, "{}", ran.stderr);
    assert!(fx.calls().len() > before);
    assert!(!decoy.join("calls.jsonl").exists());

    // Without the flag, UMBEL_WORKSPACE still names the workspace.
    let ran = fx.run_with(&fx.environment(), &["generic", "session-start"], b"{}");
    assert_eq!(ran.code, 0, "{}", ran.stderr);
    let last = fx.calls().pop().unwrap();
    assert_eq!(last["args"][1], json!(flag));
}

#[test]
fn an_event_refuses_a_bad_workspace_option_and_fails_open() {
    let fx = Fx::new();
    for args in [
        &["claude-code", "stop", "--workspace"][..],
        &["claude-code", "stop", "--workspace", ""],
        &[
            "claude-code",
            "stop",
            "--workspace",
            "/a",
            "--workspace",
            "/b",
        ],
        &["claude-code", "stop", "--other"],
    ] {
        let ran = fx.run_with(&fx.environment(), args, b"{}");
        assert_eq!((ran.code, ran.stdout.as_str()), (0, ""), "{args:?}");
        assert!(
            ran.stderr.contains("invalid-arguments"),
            "{args:?}: {}",
            ran.stderr
        );
    }
    assert!(fx.calls().is_empty());
}
