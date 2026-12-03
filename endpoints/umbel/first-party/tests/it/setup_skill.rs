//! The setup skill, `skills/setup-local/SKILL.md`, walked as written on a temporary home (#3700):
//! its `init --plugins memory,context` writes the README's capture instance, the doctor is healthy,
//! the server its `claude mcp add` line runs answers `workspace-show`, its merge, backup and rename
//! put the hooks into an invented settings file that already has a hook of its own, and the
//! committed synthetic session goes through the merged hooks into a recall. Every
//! `umbel-first-party` and `umbel-hook` command in its `sh` blocks is run here, so the skill and
//! this test cannot drift. Every text but the committed transcript is invented.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde_json::{Value, json};

use crate::support::binary::{self, BIN, Bin, Mcp, SESSION, run_in};
use crate::support::readme;

const SKILL: &str = include_str!("../../../skills/setup-local/SKILL.md");
const README: &str = include_str!("../../../README.md");
const IDEAS_README: &str = include_str!("../../../plugins/ideas/README.md");
/// 2026-11-03T00:00:00Z, the day after the fixture's session.
const NOW: i64 = 1_793_664_000_000;
/// The skill's timestamp for a backup, and what this test puts in its place.
const STAMP: (&str, &str) = ("$(date -u +%Y%m%dT%H%M%SZ)", "20261103T000000Z");
/// What the skill's placeholders stand for in the fixture's session.
const PLACEHOLDERS: [(&str, &str); 2] = [
    ("<words from the session>", "INCLUDED-HUMAN"),
    ("<session id>", SESSION),
];
/// An invented settings file with a key and a hook of its own.
const EXISTING: &str = r#"{
  "permissions": {"allow": ["Bash(ls:*)"]},
  "hooks": {"Stop": [{"hooks": [{"type": "command", "command": "notify-done"}]}]}
}
"#;

/// The lines of the skill's `sh` blocks, trimmed.
fn shell_lines() -> Vec<&'static str> {
    SKILL
        .split("```sh\n")
        .skip(1)
        .flat_map(|block| block.split_once("```").unwrap().0.lines())
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect()
}

/// The skill with each ` > <file>` redirect taken off its line, which the README helper does not
/// read, and the redirects' targets in order.
fn without_redirects() -> (String, Vec<&'static str>) {
    let mut targets = Vec::new();
    let text = SKILL
        .lines()
        .map(|line| match line.split_once(" > ") {
            Some((command, target)) => {
                targets.push(target.trim());
                command.to_owned()
            }
            None => line.to_owned(),
        })
        .collect::<Vec<_>>()
        .join("\n");
    (text, targets)
}

/// The commands of `program` in the skill's `sh` blocks, `~/` being `home`.
fn commands(program: &str, home: &Path) -> Vec<Vec<String>> {
    readme::commands(&without_redirects().0, program, home, &[])
}

/// `word` with `~/` as `home` and the backup's timestamp fixed.
fn path(home: &Path, word: &str) -> PathBuf {
    let word = word.replace(STAMP.0, STAMP.1);
    match word.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(word),
    }
}

/// The skill's one `sh` line that starts with `program`.
fn line(program: &str) -> &'static str {
    let found: Vec<_> = shell_lines()
        .into_iter()
        .filter(|line| line.starts_with(&format!("{program} ")))
        .collect();
    assert_eq!(found.len(), 1, "{program}: {found:?}");
    found[0]
}

/// The README's capture instance, as written.
fn readme_instance() -> &'static str {
    let (_, rest) = README
        .split_once("It writes `~/umbel-ws/umbel.toml`:")
        .unwrap();
    let (_, rest) = rest.split_once("```toml\n").unwrap();
    rest.split_once("```").unwrap().0
}

/// One `umbel-first-party` command on the frozen clock, a person at the terminal when `human`:
/// its exit code, stdout and stderr.
fn first_party(words: &[String], human: bool) -> (i32, String, String) {
    let mut command = Command::new(BIN);
    binary::scrub(&mut command);
    command
        .args(words.iter().map(|word| {
            PLACEHOLDERS
                .iter()
                .fold(word.clone(), |word, (from, to)| word.replace(from, to))
        }))
        .env("UMBEL_TEST_CLOCK", NOW.to_string())
        .stdin(Stdio::null());
    if human {
        command.env("UMBEL_TEST_HUMAN_PRESENT", "1");
    }
    let output = command.output().unwrap();
    (
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

/// The JSON result of a command that printed one.
fn json_of(words: &[String], stdout: &str, stderr: &str) -> Value {
    serde_json::from_str(stdout).unwrap_or_else(|_| panic!("{words:?}: {stdout}{stderr}"))
}

/// `umbel-hook` with `words` through its library entry: exit code, stdout and stderr.
fn hook(bin: &Bin, words: &[String]) -> (i32, String, String) {
    let args: Vec<&str> = words.iter().map(String::as_str).collect();
    bin.hook(&args, b"")
}

/// The `umbel-hook` arguments of each Claude Code event's hooks in `settings` that run it.
fn umbel_hooks(settings: &Value, event: &str) -> Vec<Vec<String>> {
    settings["hooks"][event]
        .as_array()
        .unwrap_or_else(|| panic!("{event}: {settings}"))
        .iter()
        .flat_map(|entry| entry["hooks"].as_array().unwrap())
        .filter_map(|hook| hook["command"].as_str())
        .filter_map(|command| command.strip_prefix("umbel-hook "))
        .map(shell_words)
        .collect()
}

/// The words of a command `print-settings` wrote: POSIX single quotes, which it puts around a path
/// with anything but `/ . _ - + , : @ % =` beside letters and digits, with `'` as `'\''`.
fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = command.chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' => words.extend(word.take()),
            '\'' => {
                let current = word.get_or_insert_with(String::new);
                for q in chars.by_ref() {
                    if q == '\'' {
                        break;
                    }
                    current.push(q);
                }
            }
            '\\' => word.get_or_insert_with(String::new).extend(chars.next()),
            other => word.get_or_insert_with(String::new).push(other),
        }
    }
    words.extend(word);
    words
}

#[test]
fn the_skill_sets_up_capture_on_a_temporary_home() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let ws = home.join("umbel-ws");
    let settings = home.join(".claude/settings.json");
    std::fs::create_dir_all(settings.parent().unwrap()).unwrap();
    std::fs::write(&settings, EXISTING).unwrap();
    // The hook's state and its harness's repository, beside a decoy workspace that would refuse
    // every call: the hooks must find the skill's workspace through their own `--workspace`.
    let decoy = tempfile::tempdir().unwrap();
    let bin = Bin::new(decoy.path(), "", NOW);

    let first = commands("umbel-first-party", home);
    let hooks = commands("umbel-hook", home);
    let mut walked: Vec<&Vec<String>> = Vec::new();
    let find = |list: &'static str, all: &[Vec<String>], needle: &str| -> usize {
        all.iter()
            .position(|words| words.iter().any(|w| w.contains(needle)))
            .unwrap_or_else(|| panic!("the skill runs no {list} command with {needle}"))
    };

    // 1. Detect.
    let version = &first[find("umbel-first-party", &first, "--version")];
    let (code, out, err) = first_party(version, false);
    assert_eq!(code, 0, "{err}");
    assert!(out.starts_with("umbel-first-party "), "{out}");
    walked.push(version);

    // 3. Write the workspace: the dry run prints the README's instance and writes nothing; the
    // run writes it.
    let (dry, write) = inits(&first, &ws, "memory,context");
    let (code, out, err) = first_party(dry, false);
    assert_eq!(code, 0, "{out}{err}");
    let printed = json_of(dry, &out, &err);
    assert_eq!(printed["data"]["toml"], readme_instance(), "{printed}");
    assert!(!ws.exists(), "--dry-run wrote {}", ws.display());
    let (code, out, err) = first_party(write, false);
    assert_eq!(code, 0, "{out}{err}");
    assert_eq!(
        std::fs::read_to_string(ws.join("umbel.toml")).unwrap(),
        readme_instance()
    );
    walked.extend([dry, write]);

    // 4. Check.
    let doctor = &first[find("umbel-first-party", &first, "doctor")];
    let (code, out, err) = first_party(doctor, false);
    assert_eq!(code, 0, "{out}{err}");
    assert_eq!(json_of(doctor, &out, &err)["data"]["healthy"], true);
    walked.push(doctor);
    let plugins = &first[find("umbel-first-party", &first, "list")];
    assert_eq!(plugins[2..], ["plugin", "list"], "{plugins:?}");
    let (code, out, err) = first_party(plugins, false);
    assert_eq!(code, 0, "{out}{err}");
    let loaded: Vec<(String, String)> = json_of(plugins, &out, &err)["data"]["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| (p["id"].to_string(), p["status"].to_string()))
        .collect();
    assert_eq!(
        loaded,
        [
            ("\"memory\"".to_owned(), "\"loaded\"".to_owned()),
            ("\"context\"".to_owned(), "\"loaded\"".to_owned()),
        ]
    );
    walked.push(plugins);

    // 5. Connect: the line the harness runs starts the server on the workspace, which answers.
    let add: Vec<&str> = line("claude").split(' ').collect();
    let at = add.iter().position(|w| *w == "--").unwrap();
    assert_eq!(
        add[..at],
        ["claude", "mcp", "add", "--scope", "user", "umbel"]
    );
    assert_eq!(add[at + 1], "umbel-first-party");
    let serve = &first[find("umbel-first-party", &first, "serve")];
    assert_eq!(serve[0], "--workspace", "{serve:?}");
    assert_eq!(Path::new(&serve[1]), ws, "{serve:?}");
    assert_eq!(serve[2..], ["serve", "--stdio"], "{serve:?}");
    let mut mcp = Mcp::in_workspace(&ws);
    assert!(mcp.tool_names().iter().any(|name| name == "workspace-show"));
    let shown = mcp.call("workspace-show", &json!({}));
    assert_eq!(shown["success"], true, "{shown}");
    drop(mcp);
    walked.push(serve);

    // 6. The write, as the skill's lines give it and in their order: a copy that keeps the file's
    // permissions, the merge printed over it, the diff, then on a yes the backup and the rename.
    let lines = shell_lines();
    let at = lines
        .iter()
        .position(|line| line.starts_with("cp -p "))
        .expect("the skill copies the settings file");
    let [copy, merge_line, diff, keep, rename] = &lines[at..at + 5] else {
        unreachable!()
    };
    let words =
        |line: &'static str, n: usize| -> Vec<&'static str> { line.splitn(n, ' ').collect() };
    let (copy, diff, keep, rename) = (
        words(copy, 4),
        words(diff, 4),
        words(keep, 4),
        words(rename, 3),
    );
    let (_, targets) = without_redirects();
    assert_eq!(targets.len(), 1, "{targets:?}");
    let new_at = path(home, targets[0]);
    assert!(merge_line.starts_with("umbel-hook print-settings claude-code "));
    assert!(
        merge_line.ends_with(&format!(" > {}", targets[0])),
        "{merge_line}"
    );
    assert_eq!(
        new_at.parent(),
        settings.parent(),
        "a rename needs one directory"
    );
    assert_eq!(copy[..2], ["cp", "-p"]);
    assert_eq!(
        (path(home, copy[2]), path(home, copy[3])),
        (settings.clone(), new_at.clone())
    );
    assert_eq!(diff[..2], ["diff", "-u"]);
    assert_eq!(
        (path(home, diff[2]), path(home, diff[3])),
        (settings.clone(), new_at.clone())
    );
    assert_eq!(keep[..2], ["cp", "-p"]);
    assert_eq!(path(home, keep[2]), settings);
    assert_eq!(keep[3], format!("{}.umbel-backup-{}", keep[2], STAMP.0));
    assert_eq!(rename[0], "mv");
    assert_eq!(
        (path(home, rename[1]), path(home, rename[2])),
        (new_at.clone(), settings.clone())
    );

    // A settings file only its owner may read stays so through the copy, the backup and the rename.
    #[cfg(unix)]
    let private = |path: &Path| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path).unwrap().permissions().mode() & 0o777
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&settings, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    std::fs::copy(&settings, &new_at).unwrap();
    let merge = &hooks[find("umbel-hook", &hooks, "--merge")];
    assert_eq!(Path::new(merge.last().unwrap()), settings, "{merge:?}");
    let (code, merged, err) = hook(&bin, merge);
    assert_eq!(code, 0, "{err}");
    std::fs::write(&new_at, &merged).unwrap();
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), EXISTING);
    walked.push(merge);
    let backup = path(home, keep[3]);
    std::fs::copy(&settings, &backup).unwrap();
    std::fs::rename(&new_at, &settings).unwrap();
    assert_eq!(std::fs::read_to_string(&backup).unwrap(), EXISTING);
    assert_eq!(std::fs::read_to_string(&settings).unwrap(), merged);
    #[cfg(unix)]
    assert_eq!((private(&settings), private(&backup)), (0o600, 0o600));

    // A file it cannot read is refused with exit 1 and nothing printed, where the skill stops.
    let mut missing = merge.clone();
    *missing.last_mut().unwrap() = home.join("none.json").display().to_string();
    let (code, out, err) = hook(&bin, &missing);
    assert_eq!((code, out.as_str()), (1, ""), "{err}");
    assert!(err.contains("settings-unreadable"), "{err}");

    // The file keeps its own key and hook, gains each of the fragment's hooks (what a no prints)
    // after its own, and a second merge changes nothing.
    let written: Value = serde_json::from_str(&merged).unwrap();
    let fragment = hooks
        .iter()
        .find(|words| words[0] == "print-settings" && !words.iter().any(|w| w == "--merge"))
        .expect("the skill prints the fragment on a no");
    assert_eq!(fragment[..], merge[..merge.len() - 2]);
    let (code, out, err) = hook(&bin, fragment);
    assert_eq!(code, 0, "{err}");
    let printed: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(written["permissions"], json!({"allow": ["Bash(ls:*)"]}));
    assert_eq!(
        written["hooks"]["Stop"][0],
        json!({"hooks": [{"type": "command", "command": "notify-done"}]})
    );
    for (event, entries) in printed["hooks"].as_object().unwrap() {
        assert_eq!(
            written["hooks"][event].as_array().unwrap().last().unwrap(),
            &entries[0],
            "{event}"
        );
    }
    walked.push(fragment);
    let (code, again, err) = hook(&bin, merge);
    assert_eq!((code, again.as_str()), (0, merged.as_str()), "{err}");

    // 7. Confirm: a fact remembered at a terminal starts the next session, whose windows the
    // merged hooks capture.
    let remember = &first[find("umbel-first-party", &first, "memory-remember")];
    let (code, out, err) = first_party(remember, true);
    assert_eq!(code, 0, "{out}{err}");
    walked.push(remember);
    let fact: Value = serde_json::from_str(remember.last().unwrap()).unwrap();
    let fact = fact["text"].as_str().unwrap();
    for event in ["SessionStart", "Stop", "PreCompact", "SessionEnd"] {
        let runs = umbel_hooks(&written, event);
        assert_eq!(runs.len(), 1, "{event}: {runs:?}");
        let args = &runs[0];
        assert_eq!(args[args.len() - 2], "--workspace", "{event}");
        assert_eq!(Path::new(&args[args.len() - 1]), ws, "{event}");
        let mut input = bin.hook_input(event);
        if event == "SessionStart" {
            input["source"] = json!("startup");
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let (code, out, err) = bin.hook(&args, input.to_string().as_bytes());
        assert_eq!(code, 0, "{event}: {err}");
        assert!(bin.last_error().is_none(), "{event}: {err}");
        if event == "SessionStart" {
            assert!(out.contains(fact), "the session start added {out:?}");
        } else {
            assert_eq!(out, "", "{event}");
        }
    }
    let status = &hooks[find("umbel-hook", &hooks, "status")];
    let (code, out, err) = hook(&bin, status);
    assert_eq!(code, 0, "{err}");
    let shown: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(shown["lastError"], Value::Null, "{shown}");
    walked.push(status);

    let recall = &first[find("umbel-first-party", &first, "memory-recall")];
    let (code, out, err) = first_party(recall, false);
    assert_eq!(code, 0, "{out}{err}");
    let recalled = json_of(recall, &out, &err);
    let hits = recalled["data"]["hits"].as_array().unwrap();
    assert!(!hits.is_empty(), "{recalled}");
    for hit in hits {
        assert_eq!(hit["authority"], "transcript", "{hit}");
        assert!(!hit.to_string().contains("CANARY"), "{hit}");
    }
    walked.push(recall);

    // 8. Undo what was captured.
    let forget = &first[find("umbel-first-party", &first, "memory-forget")];
    let (code, out, err) = first_party(forget, true);
    assert_eq!(code, 0, "{out}{err}");
    assert!(
        json_of(forget, &out, &err)["data"]["erased"]
            .as_u64()
            .unwrap()
            >= 1
    );
    let (_, out, _) = first_party(recall, false);
    assert_eq!(json_of(recall, &out, "")["data"]["hits"], json!([]));
    walked.push(forget);

    // Every command of the two binaries in the skill ran above, but those for ideas, which the
    // next test walks; one added must be walked too.
    let without_ideas: Vec<&Vec<String>> = first
        .iter()
        .chain(&hooks)
        .filter(|w| !for_ideas(w))
        .collect();
    for words in &without_ideas {
        assert!(
            walked.contains(words),
            "the skill's command {words:?} is not walked"
        );
    }
    assert_eq!(walked.len(), without_ideas.len(), "{walked:?}");
}

/// Whether a command of the skill is one of its steps for ideas.
fn for_ideas(words: &[String]) -> bool {
    words.iter().any(|word| word.contains("ideas"))
}

/// The skill's two `init` lines for `--plugins <plugins>`, the dry run first, each on `ws`.
fn inits<'a>(
    first: &'a [Vec<String>],
    ws: &Path,
    plugins: &str,
) -> (&'a Vec<String>, &'a Vec<String>) {
    let inits: Vec<&Vec<String>> = first
        .iter()
        .filter(|words| words[0] == "init" && words.windows(2).any(|w| w == ["--plugins", plugins]))
        .collect();
    assert_eq!(inits.len(), 2, "{plugins}: {inits:?}");
    for words in &inits {
        assert_eq!(Path::new(&words[1]), ws, "{words:?}");
    }
    let (dry, write) = (inits[0], inits[1]);
    assert!(dry.iter().any(|w| w == "--dry-run") && !write.iter().any(|w| w == "--dry-run"));
    (dry, write)
}

/// The skill's one TOML block: the lines for ideas that it appends to what `init` writes.
fn ideas_lines() -> &'static str {
    let blocks: Vec<&str> = SKILL
        .split("```toml\n")
        .skip(1)
        .map(|block| block.split_once("```").unwrap().0)
        .collect();
    assert_eq!(blocks.len(), 1, "{blocks:?}");
    blocks[0]
}

/// The skill with ideas, walked as written on a temporary home: the dry run and `init` with
/// `ideas` last, the lines appended by hand into the table `init` writes last, a healthy doctor
/// that warns about the page, all three plugins loaded, the server with the first-class tools,
/// the skill's own checks, then the agent's first use over MCP: a capture of invented statements
/// the person at a terminal reads too, and a match that finds them.
#[test]
fn the_skill_sets_up_ideas_on_a_temporary_home() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path();
    let ws = home.join("umbel-ws");
    let first = commands("umbel-first-party", home);
    let mut walked: Vec<&Vec<String>> = Vec::new();
    let one = |command: &str| -> &Vec<String> {
        let found: Vec<&Vec<String>> = first
            .iter()
            .filter(|words| words.iter().any(|w| w == command))
            .collect();
        assert_eq!(found.len(), 1, "{command}: {found:?}");
        found[0]
    };

    // 3. Write the workspace: the dry run writes nothing and ends in `ideas`' write grant, so
    // the appended lines' first key lands in it; `init` writes the same, and the lines go after.
    let (dry, write) = inits(&first, &ws, "memory,context,ideas");
    let (code, out, err) = first_party(dry, false);
    assert_eq!(code, 0, "{out}{err}");
    let printed = json_of(dry, &out, &err)["data"]["toml"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(
        printed.ends_with("\n[plugins.ideas.grants.records_write]\nallow = [\"main\"]\n"),
        "{printed}"
    );
    assert!(!ws.exists(), "--dry-run wrote {}", ws.display());
    // The skill has the agent check that ending before it appends, since another order puts the
    // line in another plugin's grant (memory's, for `context,ideas,memory`), where it is valid.
    let prose = SKILL.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(
        prose.contains(
            "check the dry run's output ends with the table `[plugins.ideas.grants.records_write]`. If it ends with any other table, stop"
        ),
        "the skill does not check where the appended lines land"
    );
    let (code, out, err) = first_party(write, false);
    assert_eq!(code, 0, "{out}{err}");
    let config = ws.join("umbel.toml");
    assert_eq!(std::fs::read_to_string(&config).unwrap(), printed);
    let lines = ideas_lines();
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(&config)
        .unwrap();
    std::io::Write::write_all(&mut file, lines.as_bytes()).unwrap();
    drop(file);
    let written: toml::Table = std::fs::read_to_string(&config).unwrap().parse().unwrap();
    let grant = &written["plugins"]["ideas"]["grants"]["records_write"];
    assert_eq!(grant["default_access"].as_str(), Some("space"), "{written}");
    assert_eq!(
        written["spaces"]["main"]["person"].as_str(),
        Some("human:local"),
        "the person the local agent acts for: {written}"
    );
    assert_eq!(written["principal"]["on_behalf_of"].as_str(), Some("local"));
    walked.extend([dry, write]);

    // 4. Check: healthy, with the page's warning the skill tells the person about.
    let doctor = one("doctor");
    let (code, out, err) = first_party(doctor, false);
    assert_eq!(code, 0, "{out}{err}");
    let checked = json_of(doctor, &out, &err);
    assert_eq!(checked["data"]["healthy"], true, "{checked}");
    let warned: Vec<&str> = checked["data"]["checks"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|check| check["status"] != "pass")
        .map(|check| check["id"].as_str().unwrap())
        .collect();
    assert_eq!(warned, ["person.local"], "{checked}");
    assert!(SKILL.contains("it also warns `person.local`"));
    let plugins = one("list");
    let (code, out, err) = first_party(plugins, false);
    assert_eq!(code, 0, "{out}{err}");
    let loaded: Vec<(String, String)> = json_of(plugins, &out, &err)["data"]["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| {
            (
                p["id"].as_str().unwrap().to_owned(),
                p["status"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    assert_eq!(
        loaded,
        [
            ("memory".to_owned(), "loaded".to_owned()),
            ("context".to_owned(), "loaded".to_owned()),
            ("ideas".to_owned(), "loaded".to_owned()),
        ]
    );

    // 7. Confirm: the skill's checks answer and save nothing.
    let guide = one("ideas-guide");
    let (code, out, err) = first_party(guide, false);
    assert_eq!(code, 0, "{out}{err}");
    walked.push(guide);
    let matched = one("ideas-match");
    let (code, out, err) = first_party(matched, false);
    assert_eq!(code, 0, "{out}{err}");
    let result = json_of(matched, &out, &err);
    assert_eq!(
        result["data"]["results"][0]["candidates"],
        json!([]),
        "{result}"
    );
    assert_eq!(result["data"]["pending"]["unreviewed"], 0, "{result}");
    walked.push(matched);

    // The next session: the harness's server lists the first-class tools, the agent captures
    // the person's ideas, which every reader of the space sees, and a match finds them.
    let mut mcp = Mcp::in_workspace(&ws);
    let names = mcp.tool_names();
    let first_class: Vec<String> = written["mcp"]["first_class_tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool.as_str().unwrap().to_owned())
        .collect();
    for tool in &first_class {
        assert!(names.contains(tool), "{tool}: {names:?}");
    }
    let captured = mcp.call(
        "ideas-capture",
        &json!({"ideas": [
            {"statement": "Seed trays watered from below grow deeper roots.", "type": "position", "said": "person"},
            {"statement": "Compost needs as much air as it needs water.", "type": "principle", "said": "person"},
        ]}),
    );
    assert_eq!(captured["success"], true, "{captured}");
    assert_eq!(captured["data"]["captured"], 2, "{captured}");
    assert_eq!(
        captured["metadata"]["dev.umbel/provenance"]["access"],
        json!(["space"]),
        "{captured}"
    );
    let near = mcp.call(
        "afd-call",
        &json!({"command": "ideas-match", "input": {"statements": ["Seed trays are watered from below."]}}),
    );
    assert_eq!(near["success"], true, "{near}");
    let candidates = near["data"]["results"][0]["candidates"].as_array().unwrap();
    assert_eq!(
        candidates[0]["statement"], "Seed trays watered from below grow deeper roots.",
        "{near}"
    );
    assert_eq!(candidates[0]["standing"], "seed", "{near}");
    drop(mcp);
    let found = run_in(&ws, &["call", "ideas-find", "{}"]);
    assert_eq!(found.0, 0);
    let found: Value = serde_json::from_slice(&found.1).unwrap();
    assert_eq!(found["data"]["total"], 2, "{found}");

    // Every command for ideas in the skill ran above; one added must be walked too.
    let hooks = commands("umbel-hook", home);
    let for_ideas: Vec<&Vec<String>> = first
        .iter()
        .chain(&hooks)
        .filter(|w| for_ideas(w))
        .collect();
    assert_eq!(walked.len(), for_ideas.len(), "{walked:?}");
    for words in for_ideas {
        assert!(
            walked.contains(&words),
            "the skill's command {words:?} is not walked"
        );
    }
}

/// Both copies of the settings file keep its permissions (`cp -p`), so a file only its owner may
/// read is not left readable by others, and the skill says what to do for a symbolic link, which
/// the rename would otherwise replace with a file.
#[test]
fn the_settings_write_keeps_the_file_s_permissions() {
    let copies: Vec<&str> = shell_lines()
        .into_iter()
        .filter(|line| line.starts_with("cp "))
        .collect();
    assert_eq!(copies.len(), 2, "the new file and the backup: {copies:?}");
    for copy in copies {
        assert!(copy.starts_with("cp -p ~/"), "{copy}");
    }
    let prose = SKILL.split_whitespace().collect::<Vec<_>>().join(" ");
    assert!(prose.contains("If the file is a symbolic link, use the path it points to"));
}

/// The README sections the skill links or names exist, and the README names the skill.
#[test]
fn the_skill_and_the_readme_point_at_each_other() {
    let slug = |heading: &str| -> String {
        heading
            .to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric() || *c == ' ' || *c == '-')
            .map(|c| if c == ' ' { '-' } else { c })
            .collect()
    };
    for (readme, path) in [
        (README, "../../README.md"),
        (IDEAS_README, "../../plugins/ideas/README.md"),
    ] {
        let anchors: Vec<String> = readme
            .lines()
            .filter_map(|line| line.strip_prefix("## "))
            .map(slug)
            .collect();
        let links: Vec<&str> = SKILL
            .split(&format!("]({path}#"))
            .skip(1)
            .map(|rest| rest.split_once(')').unwrap().0)
            .collect();
        assert!(!links.is_empty(), "{path}");
        for anchor in links {
            assert!(
                anchors.iter().any(|a| a == anchor),
                "no {path} section #{anchor}"
            );
        }
    }
    for named in [
        "What is captured, and what never is",
        "Turning capture off",
        "A harness with no profile of its own",
    ] {
        assert!(SKILL.contains(&format!("\"{named}\"")), "{named}");
        assert!(README.contains(&format!("**{named}.**")), "{named}");
    }
    assert!(README.contains("](skills/setup-local/SKILL.md)"));
    assert!(IDEAS_README.contains("](../../skills/setup-local/SKILL.md)"));
}
