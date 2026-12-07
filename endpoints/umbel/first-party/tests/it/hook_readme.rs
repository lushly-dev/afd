//! Umbel's README section "Capture sessions with umbel-hook", walked as written (#3699): its
//! workspace is what its `init --plugins` commands print and write (#3700); the
//! settings it shows are what `umbel-hook print-settings claude-code` prints; its workspace, with
//! and without `context`, takes the synthetic session through every hook those settings name, as
//! the section says it does; its `print-settings --merge` keeps an invented settings file's own
//! hook; and every `umbel-first-party` and `umbel-hook` command in its `sh` blocks parses through
//! the binaries' own argument parsers. The only transcript is the committed
//! fixture, and every other text is invented.
use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use crate::support::binary::{BIN, Bin, SESSION};
use crate::support::readme;

const README: &str = include_str!("../../../README.md");
const HEADING: &str = "## Capture sessions with umbel-hook";
/// 2026-11-03T00:00:00Z, the day after the fixture's session.
const NOW: i64 = 1_793_664_000_000;
/// What the README's placeholders stand for in the fixture's session.
const PLACEHOLDERS: [(&str, &str); 3] = [
    ("<words from the session>", "INCLUDED-HUMAN"),
    ("<session id>", SESSION),
    ("<repository name>", "example"),
];

/// The section, from its heading to the next `## ` heading.
fn section() -> &'static str {
    let (_, rest) = README
        .split_once(HEADING)
        .expect("the README has the section");
    rest.split_once("\n## ")
        .map_or(rest, |(section, _)| section)
}

/// The body of the first block fenced as `lang` after `marker` in the section.
fn block_after(marker: &str, lang: &str) -> &'static str {
    let (_, rest) = section()
        .split_once(marker)
        .unwrap_or_else(|| panic!("the section has {marker:?}"));
    let (_, rest) = rest.split_once(&format!("```{lang}\n")).unwrap();
    rest.split_once("```").unwrap().0
}

/// The section's workspace, as written.
fn instance() -> &'static str {
    block_after("It writes `~/umbel-ws/umbel.toml`:", "toml")
}

/// The section's `umbel-first-party init` commands, `~/` being `home`.
fn inits(home: &Path) -> Vec<Vec<String>> {
    commands("umbel-first-party", home)
        .into_iter()
        .filter(|words| words.first().map(String::as_str) == Some("init"))
        .collect()
}

/// `umbel-first-party` with `words`, in no workspace; its exit code and its one JSON result.
fn first_party(words: &[String]) -> (i32, Value) {
    let output = Command::new(BIN)
        .args(words)
        .env_remove("UMBEL_WORKSPACE")
        .env_remove("UMBEL_LOG")
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let value = result(
        words,
        &output.stdout,
        &String::from_utf8_lossy(&output.stderr),
    );
    (output.status.code().unwrap(), value)
}

/// The settings the section says `print-settings` prints, as written.
fn printed_settings() -> &'static str {
    block_after("It prints:", "json")
}

/// The commands of `program` in the section's `sh` blocks, `~/` being `home`.
fn commands(program: &str, home: &Path) -> Vec<Vec<String>> {
    readme::commands(section(), program, home, &[])
}

/// The section's `umbel-first-party` command whose words include `verb` and `needle`.
fn command(home: &Path, verb: &str, needle: &str) -> Vec<String> {
    commands("umbel-first-party", home)
        .into_iter()
        .find(|words| words.iter().any(|w| w == verb) && words.iter().any(|w| w.contains(needle)))
        .unwrap_or_else(|| panic!("the section runs {verb} with {needle}"))
}

/// A README command's words after its `--workspace ~/umbel-ws`, which is checked, with each
/// placeholder replaced by what it stands for here.
fn on_bin(bin: &Bin, words: &[String]) -> Vec<String> {
    assert_eq!(words[0], "--workspace", "{words:?}");
    assert_eq!(
        Path::new(&words[1]),
        bin.root.join("umbel-ws"),
        "the section's workspace is ~/umbel-ws"
    );
    words[2..]
        .iter()
        .map(|word| {
            PLACEHOLDERS
                .iter()
                .fold(word.clone(), |word, (from, to)| word.replace(from, to))
        })
        .collect()
}

/// The first JSON value of `stdout`.
fn result(words: &[String], stdout: &[u8], stderr: &str) -> Value {
    serde_json::Deserializer::from_slice(stdout)
        .into_iter::<Value>()
        .next()
        .and_then(Result::ok)
        .unwrap_or_else(|| panic!("{words:?}: {}{stderr}", String::from_utf8_lossy(stdout)))
}

/// A README command run on `bin`'s workspace, a person at the terminal when `human`.
fn on_workspace(bin: &Bin, words: &[String], human: bool) -> (i32, Value, String) {
    let words = on_bin(bin, words);
    let args: Vec<&str> = words.iter().map(String::as_str).collect();
    let (code, stdout, stderr) = bin.output(&args, human);
    (code, result(&words, &stdout, &stderr), stderr)
}

/// The doctor's `stores.capture` check, from the section's doctor command, with the hook's state
/// directory under `XDG_STATE_HOME`.
fn capture_check(bin: &Bin) -> Value {
    let words = on_bin(bin, &command(&bin.root, "workspace", "doctor"));
    let output = Command::new(BIN)
        .arg("--workspace")
        .arg(&bin.ws)
        .args(&words)
        .env_remove("UMBEL_WORKSPACE")
        .env_remove("UMBEL_TEST_HUMAN_PRESENT")
        .env("UMBEL_TEST_CLOCK", bin.clock.to_string())
        .env("XDG_STATE_HOME", bin.root.join("state"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    let doctor = result(
        &words,
        &output.stdout,
        &String::from_utf8_lossy(&output.stderr),
    );
    doctor["data"]["checks"]
        .as_array()
        .unwrap_or_else(|| panic!("{doctor}"))
        .iter()
        .find(|check| check["id"] == "stores.capture")
        .cloned()
        .unwrap_or_else(|| panic!("{doctor}"))
}

/// `umbel-hook status`, as the section runs it.
fn status(bin: &Bin) -> Value {
    let status = commands("umbel-hook", &bin.root)
        .into_iter()
        .find(|words| words == &["status"])
        .expect("the section runs umbel-hook status");
    let args: Vec<&str> = status.iter().map(String::as_str).collect();
    let (code, out, err) = bin.hook(&args, b"");
    assert_eq!(code, 0, "{err}");
    serde_json::from_str(&out).unwrap()
}

/// Each hook the section's settings name, in Claude Code's event order: the event and the
/// `umbel-hook` arguments.
fn hooks() -> Vec<(&'static str, Vec<String>)> {
    let settings: Value = serde_json::from_str(printed_settings()).unwrap();
    ["SessionStart", "Stop", "PreCompact", "SessionEnd"]
        .into_iter()
        .map(|event| {
            let entries = settings["hooks"][event]
                .as_array()
                .unwrap_or_else(|| panic!("the settings name {event}"));
            assert_eq!(entries.len(), 1, "{event}");
            let hooks = entries[0]["hooks"].as_array().unwrap();
            assert_eq!(hooks.len(), 1, "{event}");
            assert_eq!(hooks[0]["type"], "command");
            let words: Vec<String> = hooks[0]["command"]
                .as_str()
                .unwrap()
                .split_whitespace()
                .map(str::to_owned)
                .collect();
            assert_eq!(words[0], "umbel-hook", "{event}");
            (event, words[1..].to_vec())
        })
        .collect()
}

/// Run the hook for `event` with the fixture's session, as Claude Code would.
fn fire(bin: &Bin, event: &str, args: &[String]) -> (i32, String, String) {
    let mut input = bin.hook_input(event);
    if event == "SessionStart" {
        input["source"] = json!("startup");
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    bin.hook(&args, input.to_string().as_bytes())
}

/// The section's workspace without `context`, as its paragraph on that case describes.
fn without_context() -> String {
    let config = instance();
    let enabled = "enabled = [\"memory\", \"context\"]\n";
    let table = "\n[plugins.context]\nsource = \"compiled:context\"\n";
    assert!(
        config.contains(enabled) && config.contains(table),
        "{config}"
    );
    config
        .replace(enabled, "enabled = [\"memory\"]\n")
        .replace(table, "\n")
}

#[test]
fn the_printed_settings_are_the_readme_s() {
    let mut out = Vec::new();
    let mut err = Vec::new();
    let environment = umbel_hook::Environment {
        bin: "umbel-first-party".into(),
        workspace: None,
        state_dir: None,
        task: None,
    };
    let args: Vec<OsString> = ["print-settings", "claude-code"]
        .iter()
        .map(OsString::from)
        .collect();
    let code = umbel_hook::run(&args, &environment, &mut &b""[..], &mut out, &mut err);
    assert_eq!(code, 0);
    assert_eq!(
        String::from_utf8(out).unwrap().trim_end(),
        printed_settings().trim_end(),
        "the README's settings differ from what print-settings prints"
    );
    // It prints and never writes: the README says to run it as is.
    assert!(
        commands("umbel-hook", Path::new("/nonexistent"))
            .iter()
            .any(|words| words == &["print-settings", "claude-code"])
    );
}

#[test]
fn the_readme_instance_starts_captures_recalls_and_forgets() {
    let root = tempfile::tempdir().unwrap();
    let hooks = hooks();
    let fire_event = |bin: &Bin, event: &str| {
        let (_, args) = hooks.iter().find(|(e, _)| *e == event).unwrap();
        fire(bin, event, args)
    };

    // Without `context`: a fact remembered at a terminal, then a session start that fails open
    // with the code the section names, shown by `status` and the doctor.
    let bin = Bin::new(root.path(), &without_context(), NOW);
    let remember = command(root.path(), "call", "memory-remember");
    let (code, remembered, stderr) = on_workspace(&bin, &remember, true);
    assert_eq!(
        (code, &remembered["success"]),
        (0, &json!(true)),
        "{remembered}{stderr}"
    );
    let fact: Value = serde_json::from_str(remember.last().unwrap()).unwrap();
    let fact = fact["text"].as_str().unwrap();

    let (code, out, err) = fire_event(&bin, "SessionStart");
    assert_eq!((code, out.as_str()), (0, ""), "{err}");
    let shown = status(&bin);
    let written: Value = serde_json::from_str(block_after("never any text:", "json")).unwrap();
    let keys =
        |value: &Value| -> Vec<String> { value.as_object().unwrap().keys().cloned().collect() };
    assert_eq!(keys(&shown), keys(&written), "{shown}");
    assert_eq!(
        keys(&shown["lastError"]),
        keys(&written["lastError"]),
        "{shown}"
    );
    assert_eq!(shown["lastError"]["event"], "session-start", "{shown}");
    assert_eq!(shown["lastError"]["profile"], "claude-code", "{shown}");
    let code = shown["lastError"]["code"].as_str().unwrap();
    assert_eq!(code, written["lastError"]["code"], "{shown}");
    let prose = section().split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(
        prose.contains(&format!("the event `session-start` with the code `{code}`")),
        "the section names another code than {code}"
    );
    let check = capture_check(&bin);
    assert_eq!(check["status"], "warn", "{check}");
    assert!(check["message"].as_str().unwrap().contains(code), "{check}");

    // Capture still works, and the event that succeeds clears the failure.
    let (code, out, err) = fire_event(&bin, "Stop");
    assert_eq!((code, out.as_str()), (0, ""), "{err}");
    assert_eq!(status(&bin)["lastError"], Value::Null, "{err}");
    assert_eq!(capture_check(&bin)["status"], "pass");

    // The section's workspace: the session start adds the fact, and no captured episode.
    bin.configure(instance());
    let (code, out, err) = fire_event(&bin, "SessionStart");
    assert_eq!(code, 0, "{err}");
    assert!(bin.last_error().is_none(), "{err}");
    let output: Value = serde_json::from_str(out.trim())
        .unwrap_or_else(|_| panic!("the session start added nothing: {out:?} {err}"));
    let context = output["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .unwrap();
    assert!(context.contains(fact), "{context}");
    assert!(!context.contains("INCLUDED-"), "{context}");
    for event in ["Stop", "PreCompact", "SessionEnd"] {
        let (code, out, err) = fire_event(&bin, event);
        assert_eq!((code, out.as_str()), (0, ""), "{event}: {err}");
        assert!(bin.last_error().is_none(), "{event}: {err}");
    }

    // Recall: private transcript episodes, of the user's and assistant's text only.
    let recall = command(root.path(), "call", "memory-recall");
    let (code, recalled, stderr) = on_workspace(&bin, &recall, false);
    assert_eq!(code, 0, "{recalled}{stderr}");
    let hits = recalled["data"]["hits"].as_array().unwrap();
    assert!(!hits.is_empty(), "{recalled}");
    for hit in hits {
        assert_eq!(hit["authority"], "transcript", "{hit}");
        assert_eq!(hit["class"], "episodic", "{hit}");
        assert_eq!(hit["shared"], false, "{hit}");
        assert_eq!(hit["project"], "example", "{hit}");
        // "a recalled episode's subject names it"
        assert!(hit["subject"].as_str().unwrap().contains(SESSION), "{hit}");
        assert!(!hit.to_string().contains("CANARY"), "{hit}");
        // Thirty days from when it was recorded.
        assert!(
            hit["expiresAt"].as_str().unwrap().starts_with("2026-12-03"),
            "{hit}"
        );
    }

    // Forget the session, then the project, at a terminal.
    let forget = command(root.path(), "memory-forget", "<session id>");
    let (code, forgot, stderr) = on_workspace(&bin, &forget, true);
    assert_eq!(code, 0, "{forgot}{stderr}");
    assert!(forgot["data"]["erased"].as_u64().unwrap() >= 1, "{forgot}");
    let (_, recalled, _) = on_workspace(&bin, &recall, false);
    assert_eq!(recalled["data"]["hits"], json!([]), "{recalled}");
    let forget = command(root.path(), "memory-forget", "<repository name>");
    let (code, forgot, stderr) = on_workspace(&bin, &forget, true);
    assert_eq!(code, 0, "{forgot}{stderr}");

    // Each of the section's `umbel-first-party` commands ran above: remember, doctor, recall and
    // the two forgets, besides the two `init`s that `the_readme_init_writes_the_readme_instance`
    // runs. One added to the section must be walked here too.
    assert_eq!(
        commands("umbel-first-party", root.path()).len() - inits(root.path()).len(),
        5,
        "a command in the section that this test does not run"
    );
}

/// The section's `init --plugins memory,context --dry-run` prints the section's workspace and
/// writes nothing; without `--dry-run` it writes exactly that file, which opens healthy with
/// memory's write grant held; and run again it refuses `ALREADY_EXISTS` and leaves the file as it
/// is (#3700).
#[test]
fn the_readme_init_writes_the_readme_instance() {
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    let inits = inits(home.path());
    assert_eq!(inits.len(), 2, "{inits:?}");
    let (dry, write) = (&inits[0], &inits[1]);
    assert!(dry.iter().any(|w| w == "--dry-run"), "{dry:?}");
    assert!(!write.iter().any(|w| w == "--dry-run"), "{write:?}");
    for words in &inits {
        assert_eq!(Path::new(&words[1]), ws, "{words:?}");
        let at = words.iter().position(|w| w == "--plugins").unwrap();
        assert_eq!(words[at + 1], "memory,context", "{words:?}");
    }

    let (code, printed) = first_party(dry);
    assert_eq!(code, 0, "{printed}");
    assert_eq!(printed["data"]["dryRun"], true, "{printed}");
    assert_eq!(
        printed["data"]["toml"].as_str().unwrap(),
        instance(),
        "the README's workspace differs from what init --dry-run prints"
    );
    assert_eq!(
        printed["data"]["plugins"][0]["grants"],
        json!([{"name": "memory_write", "allow": ["main"]}]),
        "{printed}"
    );
    assert!(!ws.exists(), "--dry-run wrote {}", ws.display());

    let (code, written) = first_party(write);
    assert_eq!(code, 0, "{written}");
    let text = std::fs::read_to_string(ws.join("umbel.toml")).unwrap();
    assert_eq!(
        text,
        instance(),
        "the README's workspace differs from what init writes"
    );
    let words = vec!["--workspace".to_owned(), ws.display().to_string()];
    for (check, path) in [
        (["workspace", "doctor"], "/data/healthy"),
        (["plugin", "list"], "/data/plugins"),
    ] {
        let mut args = words.clone();
        args.extend(check.iter().map(|w| (*w).to_owned()));
        let (code, value) = first_party(&args);
        assert_eq!(code, 0, "{value}");
        let found = value.pointer(path).unwrap();
        if check[0] == "workspace" {
            assert_eq!(found, &json!(true), "{value}");
        } else {
            let loaded: Vec<(&str, &str)> = found
                .as_array()
                .unwrap()
                .iter()
                .map(|p| (p["id"].as_str().unwrap(), p["status"].as_str().unwrap()))
                .collect();
            assert_eq!(
                loaded,
                [("memory", "loaded"), ("context", "loaded")],
                "{value}"
            );
        }
    }

    let (code, again) = first_party(write);
    assert_eq!(code, 1, "{again}");
    assert_eq!(again["error"]["code"], "ALREADY_EXISTS", "{again}");
    assert!(
        again["error"]["suggestion"]
            .as_str()
            .unwrap()
            .contains("workspace doctor"),
        "{again}"
    );
    assert_eq!(
        std::fs::read_to_string(ws.join("umbel.toml")).unwrap(),
        text
    );
}

/// `init --plugins` refuses a name this binary does not compile in, and a name given twice, with
/// a suggestion naming the plugins it has, and writes nothing (#3700).
#[test]
fn init_refuses_a_plugin_the_binary_lacks() {
    let home = tempfile::tempdir().unwrap();
    let ws = home.path().join("umbel-ws");
    let at = |plugins: &str| {
        vec![
            "init".to_owned(),
            ws.display().to_string(),
            "--plugins".to_owned(),
            plugins.to_owned(),
        ]
    };
    let (code, refused) = first_party(&at("memory,compost"));
    assert_eq!(code, 1, "{refused}");
    assert_eq!(refused["error"]["code"], "PLUGIN_NOT_FOUND", "{refused}");
    assert!(
        refused["error"]["message"]
            .as_str()
            .unwrap()
            .contains("compost"),
        "{refused}"
    );
    let suggestion = refused["error"]["suggestion"].as_str().unwrap();
    for id in ["memory", "context", "ideas", "knowledge"] {
        assert!(suggestion.contains(id), "{suggestion}");
    }
    let (code, twice) = first_party(&at("memory,memory"));
    assert_eq!(code, 1, "{twice}");
    assert_eq!(twice["error"]["code"], "INVALID_INPUT", "{twice}");
    assert!(twice["error"]["suggestion"].is_string(), "{twice}");
    assert!(!ws.exists(), "a refused init wrote {}", ws.display());
}

/// Every `umbel-first-party` command in the section reaches the workspace lookup (so its words
/// parse) and is refused `WORKSPACE_NOT_FOUND` on a home with no `umbel-ws` (the doctor reports it
/// as its failed `workspace.found`); every `umbel-hook`
/// command is one the hook's parser takes; every `cargo install` path is the crate of the binary
/// it names.
#[test]
fn every_readme_command_parses_as_written() {
    let empty = tempfile::tempdir().unwrap();
    let first_party = commands("umbel-first-party", empty.path());
    assert!(first_party.len() >= 5, "{first_party:?}");
    // The `init`s create the workspace, so they run in `the_readme_init_writes_the_readme_instance`.
    for words in first_party.iter().filter(|words| words[0] != "init") {
        let output = Command::new(BIN)
            .args(words)
            .env_remove("UMBEL_WORKSPACE")
            .env_remove("UMBEL_LOG")
            .stdin(Stdio::null())
            .output()
            .unwrap();
        let text = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            !text.contains("INVALID_INPUT")
                && (text.contains("WORKSPACE_NOT_FOUND")
                    || text.contains("holds no umbel.toml (workspace.found)")),
            "the README's `umbel-first-party {}` does not parse: {text}",
            words.join(" ")
        );
    }

    let hook = commands("umbel-hook", empty.path());
    assert!(hook.len() >= 5, "{hook:?}");
    // The settings file the section's merge names, invented, with a hook of its own.
    let settings = empty.path().join(".claude/settings.json");
    std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
    let existing =
        r#"{"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "notify-done"}]}]}}"#;
    std::fs::write(&settings, existing).unwrap();
    let environment = umbel_hook::Environment {
        bin: empty.path().join("no-such-binary").into_os_string(),
        workspace: None,
        state_dir: Some(empty.path().join("state/umbel-hook")),
        task: None,
    };
    for words in &hook {
        let args: Vec<OsString> = words.iter().map(OsString::from).collect();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let code = umbel_hook::run(&args, &environment, &mut &b""[..], &mut out, &mut err);
        let err = String::from_utf8(err).unwrap();
        assert!(
            code == 0 && !err.contains("invalid-arguments") && !err.contains("usage:"),
            "the README's `umbel-hook {}` does not parse: {err}",
            words.join(" ")
        );
    }
    // The merge keeps the file's hook, adds the section's with the instance's workspace, and
    // leaves the file as it was.
    let merge = hook
        .iter()
        .find(|words| words.iter().any(|w| w == "--merge"))
        .expect("the section merges into a settings file");
    let args: Vec<OsString> = merge.iter().map(OsString::from).collect();
    let mut out = Vec::new();
    let code = umbel_hook::run(
        &args,
        &environment,
        &mut &b""[..],
        &mut out,
        &mut Vec::new(),
    );
    assert_eq!(code, 0);
    let merged: Value = serde_json::from_slice(&out).unwrap();
    // The added entry is what print-settings prints for the instance's workspace, quoted as it
    // quotes it. The workspace is the merge's own word, as `~/umbel-ws` expands: on Windows
    // `empty.path().join("umbel-ws")` names the same folder but is spelled with `\` where the
    // expansion has `/`, and the commands compare as text (#4130).
    let at = merge.iter().position(|w| w == "--workspace").unwrap();
    let workspace = &merge[at + 1];
    assert_eq!(Path::new(workspace), empty.path().join("umbel-ws"));
    let args: Vec<OsString> = vec![
        "print-settings".into(),
        "claude-code".into(),
        "--workspace".into(),
        workspace.into(),
    ];
    let mut out = Vec::new();
    let code = umbel_hook::run(
        &args,
        &environment,
        &mut &b""[..],
        &mut out,
        &mut Vec::new(),
    );
    assert_eq!(code, 0);
    let fragment: Value = serde_json::from_slice(&out).unwrap();
    assert_eq!(
        merged["hooks"]["Stop"],
        json!([
            {"hooks": [{"type": "command", "command": "notify-done"}]},
            fragment["hooks"]["Stop"][0],
        ])
    );
    let command = fragment["hooks"]["Stop"][0]["hooks"][0]["command"]
        .as_str()
        .unwrap();
    assert!(
        command.starts_with("umbel-hook claude-code stop --workspace ")
            && command.contains(workspace.as_str()),
        "{command}"
    );
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), existing);

    let repository = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let installs = readme::commands(section(), "cargo", empty.path(), &[]);
    let mut built = Vec::new();
    for words in &installs {
        assert_eq!(
            words.first().map(String::as_str),
            Some("install"),
            "{words:?}"
        );
        assert!(words.iter().any(|w| w == "--locked"), "{words:?}");
        let at = words.iter().position(|w| w == "--path").unwrap();
        let manifest = std::fs::read_to_string(repository.join(&words[at + 1]).join("Cargo.toml"))
            .unwrap_or_else(|_| panic!("{words:?}: no crate there"));
        for bin in ["umbel-first-party", "umbel-hook"] {
            if manifest.contains(&format!("[[bin]]\nname = \"{bin}\"")) {
                built.push(bin);
            }
        }
    }
    built.sort_unstable();
    assert_eq!(built, ["umbel-first-party", "umbel-hook"], "{installs:?}");
}

/// The variables the section's table names are the ones the hook reads, and its `export` names
/// the instance's workspace.
#[test]
fn the_readme_variables_are_the_hook_s() {
    let hook = include_str!("../../../adapters/hook/src/lib.rs");
    let (_, table) = section()
        .split_once("| Variable | What it is | When unset |")
        .expect("the section has the variables' table");
    let named: Vec<&str> = table
        .lines()
        .skip(2)
        .take_while(|line| line.starts_with('|'))
        .map(|line| line.split('`').nth(1).unwrap())
        .collect();
    assert_eq!(
        named,
        [
            "UMBEL_WORKSPACE",
            "UMBEL_BIN",
            "UMBEL_TASK",
            "XDG_STATE_HOME"
        ],
        "{table}"
    );
    for name in &named {
        assert!(
            hook.contains(&format!("set(\"{name}\")")),
            "umbel-hook does not read {name}"
        );
    }
    assert!(
        section().contains("export UMBEL_WORKSPACE=\"$HOME/umbel-ws\"\n"),
        "the export names another workspace than the instance's ~/umbel-ws"
    );
}

/// The section is linked from the Ideas plugin's local instance.
#[test]
fn the_ideas_readme_links_the_section() {
    let ideas = include_str!("../../../plugins/ideas/README.md");
    assert!(ideas.contains("../../README.md#capture-sessions-with-umbel-hook"));
}
