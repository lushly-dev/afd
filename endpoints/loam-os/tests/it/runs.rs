//! The run commands and the supervisor (M1 step 4, #2916): the checkout against real `git`, a
//! later run's replaced `work` volume, `run-settle` on no surface, a refused secret written
//! nowhere, the journal's kept keys, timeouts and a stop from outside.
use std::collections::BTreeMap;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use afd::CommandResult;
use loam_os_host::records::Records;
use loam_os_host::source::{GitMirror, Source, checkout_commands, commit_ref};
use loam_os_host::{LoamOs, MANIFEST, REQUIRED_KEEP_ALLOWED};
use serde_json::{Value, json};
use umbel::plugins::{JournalMode, Manifest};
use umbel::testkit::mcp::Http;

use crate::support::call_as;
use crate::support::fakes::tree_of;
use crate::support::fixture::{self, Seeded};

const PASSES: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";
const NEW_HEAD: &str = "6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d";
const MAIN: &str = "0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f";
const SECRET: &str = "EXAMPLE-SECRET-12345";

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "runs", name, input).await
}

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call(host, name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

async fn machine(seeded: &Seeded, branch: &str) -> String {
    let data = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "example-repo", "for": branch }),
    )
    .await;
    data["machine"]["id"].as_str().unwrap().to_owned()
}

fn validate(head: &str, machine: &str) -> Value {
    json!({
        "machine": machine,
        "head": head,
        "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
    })
}

/// Start a run, let its steps go and wait for its end.
async fn run_to_end(seeded: &Seeded, input: Value) -> Value {
    let started = ok(&seeded.host, "run-start", input).await;
    seeded.runtime.release_steps();
    let id = started["run"]["id"].clone();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": id, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], false, "{waited}");
    waited["run"].clone()
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_AUTHOR_NAME", "t")
        .env("GIT_AUTHOR_EMAIL", "t@example.invalid")
        .env("GIT_COMMITTER_NAME", "t")
        .env("GIT_COMMITTER_EMAIL", "t@example.invalid")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn commit(dir: &Path, file: &str, text: &str) -> String {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "--quiet", "-m", file]);
    git(dir, &["rev-parse", "HEAD"])
}

fn set(lines: &str) -> std::collections::BTreeSet<String> {
    lines.lines().map(str::to_owned).collect()
}

fn checkout(work: &Path, bundle: &Path, head: &str, base: &str) {
    std::fs::create_dir_all(work).unwrap();
    let work_path = work.to_string_lossy().into_owned();
    let bundle_path = bundle.to_string_lossy().into_owned();
    for args in checkout_commands(&work_path, &bundle_path, head, base, "main") {
        let output = Command::new(&args[0])
            .args(&args[1..])
            .env(
                "GIT_CONFIG_GLOBAL",
                if cfg!(windows) { "NUL" } else { "/dev/null" },
            )
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}

#[test]
fn the_checkout_holds_only_the_two_histories_and_base_release_tags() {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("lane");
    std::fs::create_dir_all(&source).unwrap();
    git(&source, &["init", "--quiet", "--initial-branch=main"]);
    let first = commit(&source, "a.txt", "a");
    let base = commit(&source, "b.txt", "b");
    // Another branch's work, which no run of this one may read.
    git(&source, &["switch", "--quiet", "-c", "fix/other"]);
    let other = commit(&source, "other.txt", "another branch's secret");
    // The lane folds the branch on `main` in its slot: a commit no branch of the source names.
    git(&source, &["switch", "--quiet", "--detach", &base]);
    let head = commit(&source, "c.txt", "c");
    git(&source, &["update-ref", "refs/lane/slot", &head]);
    git(&source, &["switch", "--quiet", "main"]);
    // `main` moves on after the lane's base: the run is bound to the base it was given.
    let later = commit(&source, "later.txt", "later");

    // Only the pinned base determines eligibility, even if the source branch has advanced.
    git(&source, &["tag", "botcore-v1.0.0", &first]);
    git(&source, &["tag", "-am", "release", "botcore-v1.1.0", &base]);
    let annotated = git(&source, &["rev-parse", "botcore-v1.1.0"]);
    for (name, target) in [
        ("botcore-v1.2.0", &head),
        ("botcore-v1.3.0", &other),
        ("botcore-v1.4.0", &later),
        ("botcore-vdraft", &base),
        ("other-v1.0.0", &base),
    ] {
        git(&source, &["tag", name, target]);
    }

    let mirror = GitMirror::new(
        dir.path().join("mirrors"),
        BTreeMap::from([("lane".to_owned(), source.to_string_lossy().into_owned())]),
        Arc::new(Mutex::new(())),
    );
    assert!(mirror.contains("lane", &head).unwrap());
    assert!(!mirror.contains("lane", &"e".repeat(40)).unwrap());
    assert_eq!(
        mirror.branch_head("lane", "main").unwrap(),
        Some(later.clone())
    );
    assert_eq!(mirror.branch_head("lane", "gone").unwrap(), None);

    let bundle = dir.path().join("run.bundle");
    let prepared = mirror
        .prepare("lane", &head, &base, "main", &bundle)
        .unwrap();
    assert_eq!(
        prepared.tree,
        git(&source, &["rev-parse", &format!("{head}^{{tree}}")])
    );
    // And once fetched, the mirror gives that tree again, as a restarted host reads it (#4464).
    assert_eq!(mirror.tree("lane", &head).unwrap(), prepared.tree);
    assert!(mirror.tree("other", &head).is_err());
    // The mirror keeps both commits under refs of its own and fetched the base branch.
    let mirror_dir = mirror.mirror("lane");
    git(&mirror_dir, &["rev-parse", "--verify", &commit_ref(&head)]);
    assert_eq!(git(&mirror_dir, &["rev-parse", "refs/heads/main"]), later);

    // What the machine runs, here in a directory standing in for its fresh `work` volume.
    let work = dir.path().join("work");
    // A checkout refspec can hide an extra advertised ref, so inspect the bundle too.
    assert_eq!(
        set(&git(dir.path(), &["bundle", "list-heads", "run.bundle"])),
        std::collections::BTreeSet::from([
            format!("{head} {}", commit_ref(&head)),
            format!("{base} {}", commit_ref(&base)),
            format!("{first} refs/loam/releases/botcore-v1.0.0"),
            format!("{annotated} refs/loam/releases/botcore-v1.1.0"),
        ])
    );
    checkout(&work, &bundle, &head, &base);
    assert_eq!(git(&work, &["tag"]), "botcore-v1.0.0\nbotcore-v1.1.0");
    assert_eq!(git(&work, &["rev-parse", "botcore-v1.0.0"]), first);
    assert_eq!(git(&work, &["rev-parse", "botcore-v1.1.0"]), annotated);
    assert_eq!(git(&work, &["rev-parse", "HEAD"]), head);
    assert_eq!(git(&work, &["rev-parse", "refs/heads/main"]), base);
    assert_eq!(git(&work, &["rev-parse", "refs/remotes/origin/main"]), base);
    assert_eq!(git(&work, &["status", "--porcelain"]), "");
    // The annotation is the only extra object beyond the two histories.
    let held = set(&git(
        &work,
        &[
            "cat-file",
            "--batch-all-objects",
            "--batch-check=%(objectname)",
        ],
    ));
    let reached = set(&git(
        &source,
        &["rev-list", "--objects", &head, &base, &annotated],
    )
    .lines()
    .map(|line| line.split(' ').next().unwrap().to_owned())
    .collect::<Vec<_>>()
    .join("\n"));
    assert!(!held.is_empty());
    assert!(
        held.is_subset(&reached),
        "{:?}",
        held.difference(&reached).collect::<Vec<_>>()
    );
    for absent in [&other, &later] {
        let found = Command::new("git")
            .arg("-C")
            .arg(&work)
            .args(["cat-file", "-e", absent])
            .output()
            .unwrap();
        assert!(!found.status.success(), "{absent} is in the checkout");
    }

    // Reuse the mirror after the source removes its releases. Even with head == base
    // and the requested branch missing, neither cached nor mirror-local tags may leak.
    git(&source, &["tag", "-d", "botcore-v1.0.0", "botcore-v1.1.0"]);
    git(&mirror_dir, &["tag", "botcore-v1.5.0", &base]);
    let next = dir.path().join("next.bundle");
    mirror.prepare("lane", &base, &base, "gone", &next).unwrap();
    assert_eq!(
        git(dir.path(), &["bundle", "list-heads", "next.bundle"]),
        format!("{base} {}", commit_ref(&base))
    );
    let fresh = dir.path().join("fresh");
    checkout(&fresh, &next, &base, &base);
    assert_eq!(git(&fresh, &["tag"]), "");
    assert_eq!(git(&fresh, &["rev-parse", "HEAD"]), base);
}

#[tokio::test]
async fn a_second_run_starts_from_a_replaced_work_volume_and_container() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/tokens").await;
    let container = loam_os_host::runtime::container_name(&id);
    let work = loam_os_host::runtime::volume_name(&id, "work");
    let build = loam_os_host::runtime::volume_name(&id, "build");
    // The first run's branch writes git hooks into its checkout and git settings into the
    // container's home; the fake fails any later checkout that would run them.
    seeded.runtime.script(
        &container,
        [crate::support::fakes::StepScript {
            plants: true,
            ..Default::default()
        }],
    );
    let first = run_to_end(&seeded, validate(PASSES, &id)).await;
    assert_eq!(first["state"], "passed", "{first}");
    assert_eq!(first["tree"], tree_of(PASSES));
    // The first run checks out into the volume machine-create made.
    assert_eq!(seeded.runtime.made(&work), 1);
    assert_eq!(seeded.runtime.specs().len(), 1);

    // Its branch may have written hooks and settings into the checkout's git directory and the
    // container's home: the next run gets a new work volume and a new container, and keeps the
    // build output.
    let second = run_to_end(&seeded, validate(NEW_HEAD, &id)).await;
    // Its checkout ran none of what the first run planted: it passed, and it did not fail as
    // the host's trouble.
    assert_eq!(second["state"], "passed", "{second}");
    assert_eq!(
        seeded.runtime.made(&work),
        2,
        "the work volume is made again"
    );
    assert_eq!(seeded.runtime.made(&build), 1, "the build volume stays");
    let specs = seeded.runtime.specs();
    assert_eq!(specs.len(), 2, "the container is made again");
    assert_eq!(specs[0], specs[1], "as machine-create made it");
    // Each checkout starts from `git init` in the empty volume, before any step.
    let checkouts = seeded.runtime.checkouts(&container);
    let inits: Vec<usize> = checkouts
        .iter()
        .enumerate()
        .filter(|(_, args)| args.iter().any(|arg| arg == "init"))
        .map(|(index, _)| index)
        .collect();
    assert_eq!(inits, [0, 5], "{checkouts:?}");
    assert!(checkouts[7].contains(&NEW_HEAD.to_owned()), "{checkouts:?}");
    assert_eq!(
        seeded.runtime.copied_in(),
        [
            (
                container.clone(),
                loam_os_host::supervisor::BUNDLE_IN_MACHINE.to_owned()
            ),
            (
                container,
                loam_os_host::supervisor::BUNDLE_IN_MACHINE.to_owned()
            ),
        ]
    );
    // The base defaulted to the head of the repository's base branch, as the mirror fetched it.
    assert_eq!(
        seeded.source.prepared(),
        [
            (
                "example-repo".to_owned(),
                PASSES.to_owned(),
                MAIN.to_owned()
            ),
            (
                "example-repo".to_owned(),
                NEW_HEAD.to_owned(),
                MAIN.to_owned()
            ),
        ]
    );
}

#[tokio::test]
async fn run_settle_is_on_no_surface_and_only_the_supervisor_settles() {
    let seeded = seeded();
    // Not listed over MCP, nor discovered, and refused when called there.
    let http = Http::new(&seeded.host);
    let tools = http.modern("tools/list", json!({})).await;
    assert!(!tools.to_string().contains("run-settle"), "{tools}");
    let discovered = http
        .modern(
            "tools/call",
            json!({ "name": "afd-discover", "arguments": { "limit": 200 } }),
        )
        .await;
    assert!(
        !discovered.to_string().contains("run-settle"),
        "{discovered}"
    );
    let called = http
        .modern(
            "tools/call",
            json!({ "name": "run-settle", "arguments": { "id": "r-1", "state": "passed" } }),
        )
        .await;
    assert!(!called.to_string().contains("\"success\":true"), "{called}");
    let piped = http
        .modern(
            "tools/call",
            json!({ "name": "afd-call", "arguments": { "command": "run-settle", "input": { "id": "r-1", "state": "passed" } } }),
        )
        .await;
    assert!(
        !piped.to_string().contains("\\\"success\\\":true"),
        "{piped}"
    );

    // Nor on the command line.
    let mut environment = umbel::cli::Environment::from_process();
    environment.cwd = seeded.root.clone();
    environment.workspace = None;
    let mut out = Vec::new();
    let code = umbel::cli::run(
        [
            "loam-os",
            "call",
            "run-settle",
            r#"{"id":"r-1","state":"passed"}"#,
        ],
        &environment,
        &mut out,
        |builder| {
            loam_os_host::install(builder, LoamOs::default(), loam_os_host::journal_policies())
        },
    )
    .await;
    let out = String::from_utf8(out).unwrap();
    assert_eq!(code, 1, "{out}");
    assert!(
        out.contains("COMMAND_NOT_EXPOSED") || out.contains("NOT_FOUND"),
        "{out}"
    );

    // An embedder's call that is not the supervisor's is refused too.
    let error = call(
        &seeded.host,
        "run-settle",
        json!({ "id": "r-1", "state": "passed" }),
    )
    .await
    .error
    .unwrap();
    assert_eq!(error.code, "FORBIDDEN");
    let manifest = Manifest::parse(MANIFEST, "manifests/compiled.toml").unwrap();
    let settle = manifest
        .commands
        .iter()
        .find(|command| command.name == "run-settle")
        .unwrap();
    assert!(
        !settle.expose.mcp && !settle.expose.agent && !settle.expose.cli && !settle.expose.palette
    );
}

#[tokio::test]
async fn the_supervisor_settles_as_a_service_through_the_registry() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/tokens").await;
    let run = run_to_end(&seeded, validate(PASSES, &id)).await;
    // The journal recorder wrote the settle with the supervisor as its actor: it went through
    // `registry.execute`, which gives it a dispatch id (Umbel D221).
    // The run's record is final once run-settle's handler has written it; its journal entry
    // follows when the call returns.
    let path = seeded.root.join("state").join("journal.jsonl");
    let mut found = None;
    let mut journal = String::new();
    for _ in 0..100 {
        journal = std::fs::read_to_string(&path).unwrap_or_default();
        found = journal
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|entry| entry["command"] == "run-settle");
        if found.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let entry = found.unwrap_or_else(|| panic!("no run-settle entry in {journal}"));
    let text = entry.to_string();
    assert!(
        text.contains("\"service\"") && text.contains("\"supervisor\""),
        "{entry}"
    );
    assert!(text.contains(run["id"].as_str().unwrap()), "{entry}");
}

#[tokio::test]
async fn a_refused_secret_is_written_nowhere_and_an_intent_keeps_only_the_commits() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/tokens").await;
    for place in [
        json!({ "env": { "GH_TOKEN": SECRET } }),
        json!({ "args": ["pnpm", "verify", format!("--token={SECRET}")] }),
        json!({ "passLine": format!("[verify] {SECRET}") }),
    ] {
        let mut input = validate(PASSES, &id);
        for (key, value) in place.as_object().unwrap() {
            input["steps"][0][key] = value.clone();
        }
        let result = call(&seeded.host, "run-start", input).await;
        let error = result.error.clone().unwrap();
        assert_eq!(error.code, "SECRET_IN_INPUT", "{result:?}");
        assert!(error.suggestion.unwrap().contains("credential"));
        assert!(!serde_json::to_string(&result).unwrap().contains(SECRET));
    }
    let journal = std::fs::read_to_string(seeded.root.join("state").join("journal.jsonl"))
        .unwrap_or_default();
    let ahead = serde_json::to_string(&seeded.storage.ahead()).unwrap();
    for (name, text) in [("journal", &journal), ("write-ahead", &ahead)] {
        assert!(!text.contains(SECRET), "{name}: {text}");
        assert!(
            !text.contains("pnpm"),
            "{name} holds a refused step: {text}"
        );
    }
    assert!(seeded.records.runs().unwrap().is_empty());
    assert!(seeded.runtime.ran().is_empty());

    // An accepted run's intent keeps only its commits (`head`, `base`), and no machine or step.
    let mut accepted = validate(PASSES, &id);
    accepted["base"] = json!(MAIN);
    let started = ok(&seeded.host, "run-start", accepted).await;
    let run_id = started["run"]["id"].as_str().unwrap();
    let intent = seeded
        .storage
        .ahead()
        .into_iter()
        .find(|record| {
            record["kind"] == "intent"
                && record["command"] == "run-start"
                && record["dispatchId"].as_str().is_some_and(|dispatch| {
                    loam_os_host::records::run_of_dispatch(seeded.records.as_ref(), dispatch)
                        .unwrap()
                        .is_some_and(|run| run.id == run_id)
                })
        })
        .unwrap();
    assert_eq!(
        intent["input"],
        json!({ "head": PASSES, "base": MAIN }),
        "{intent}"
    );
}

#[tokio::test]
async fn each_run_names_the_call_that_made_it_so_an_intent_finds_its_run() {
    // Two machines run the same commits: the intents, which keep only the commits, cannot tell
    // the runs apart; the dispatch id each run's record keeps can.
    let seeded = seeded();
    let first = machine(&seeded, "fix/one").await;
    let second = machine(&seeded, "fix/two").await;
    let runs: Vec<String> = {
        let mut ids = Vec::new();
        for machine in [&first, &second] {
            let started = ok(&seeded.host, "run-start", validate(PASSES, machine)).await;
            ids.push(started["run"]["id"].as_str().unwrap().to_owned());
        }
        ids
    };
    let intents: Vec<Value> = seeded
        .storage
        .ahead()
        .into_iter()
        .filter(|record| record["kind"] == "intent" && record["command"] == "run-start")
        .collect();
    assert_eq!(intents.len(), 2, "{intents:?}");
    assert_eq!(intents[0]["input"], intents[1]["input"], "the same commits");
    for ((intent, run), machine) in intents.iter().zip(&runs).zip([&first, &second]) {
        let dispatch = intent["dispatchId"].as_str().unwrap();
        let found = loam_os_host::records::run_of_dispatch(seeded.records.as_ref(), dispatch)
            .unwrap()
            .unwrap_or_else(|| panic!("no run for {dispatch}"));
        assert_eq!(&found.id, run);
        assert_eq!(&found.machine, machine);
        assert_eq!(found.dispatch_id.as_deref(), Some(dispatch));
    }
    assert_ne!(intents[0]["dispatchId"], intents[1]["dispatchId"]);
    assert!(
        loam_os_host::records::run_of_dispatch(seeded.records.as_ref(), "no-such-dispatch")
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn a_log_for_an_id_no_run_can_have_is_refused_before_any_path_is_made() {
    let seeded = seeded();
    for id in [
        "../../journal",
        "r-1/../../x",
        "r-1\\..\\x",
        "..",
        "/etc/passwd",
    ] {
        let error = call(
            &seeded.host,
            "run-log",
            json!({ "id": id, "step": "validate" }),
        )
        .await
        .error
        .unwrap();
        assert_eq!(error.code, "NOT_FOUND", "{id}");
    }
}

#[test]
fn the_keys_a_required_intent_may_keep_are_pinned() {
    // Each is a value of a fixed shape no caller can write words into: a whole number, or a
    // commit of 40 hexadecimal digits by the schema (D224). Not a branch (#3166), a name or an id,
    // which the intent would keep even when the handler refuses them. A key added here needs that
    // argument.
    assert_eq!(REQUIRED_KEEP_ALLOWED, ["ttlMinutes", "head", "base"]);
    let manifest = Manifest::parse(MANIFEST, "manifests/compiled.toml").unwrap();
    let keep = |name: &str| {
        let journal = manifest
            .commands
            .iter()
            .find(|command| command.name == name)
            .and_then(|command| command.journal.clone())
            .unwrap();
        assert_eq!(journal.mode, JournalMode::Digest, "{name}");
        journal.keep
    };
    assert_eq!(keep("run-start"), ["head", "base"]);
    // What returns a machine's log lines or outputs keeps no result in the journal.
    for name in ["run-get", "run-wait", "run-log", "run-stop", "run-settle"] {
        assert_eq!(keep(name), ["id"], "{name}");
    }
}

#[tokio::test]
async fn a_step_may_not_outlast_the_hosts_longest_and_one_that_names_none_gets_it() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/tokens").await;
    let mut input = validate(PASSES, &id);
    // host.json's steps.maxTimeoutSeconds is 18000 (raised in M2 step 2 to cover build).
    input["steps"][0]["timeoutSeconds"] = json!(18001);
    let error = call(&seeded.host, "run-start", input.clone())
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "VALIDATION_ERROR");
    assert!(error.suggestion.unwrap().contains("18000"));
    input["steps"][0]
        .as_object_mut()
        .unwrap()
        .remove("timeoutSeconds");
    run_to_end(&seeded, input).await;
    let ran = seeded.runtime.ran();
    assert_eq!(ran.len(), 1);
    assert_eq!(ran[0].2, Duration::from_secs(18000));
}

#[test]
fn the_hosts_longest_step_is_six_hours_by_default() {
    let config = loam_os_host::config::Config::from_value(json!({})).unwrap();
    assert_eq!(config.steps.max_timeout_seconds, 6 * 60 * 60);
    assert_eq!(config.outputs.max_bytes, 100 << 20);
}

#[tokio::test]
async fn a_stop_kills_the_steps_from_outside_and_frees_the_machine() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/slow").await;
    let started = ok(
        &seeded.host,
        "run-start",
        validate("9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d", &id),
    )
    .await;
    seeded.runtime.release_steps();
    let run = started["run"]["id"].clone();
    // The step hangs; a short wait says so.
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 300 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], true);
    assert_eq!(waited["run"]["state"], "running");
    let busy = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(busy["machine"]["state"], "busy");
    let stopped = ok(&seeded.host, "run-stop", json!({ "id": run })).await;
    assert_eq!(stopped["run"]["state"], "cancelled");
    let container = loam_os_host::runtime::container_name(&id);
    assert!(seeded.runtime.stopped().contains(&container));
    let ready = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(ready["machine"]["state"], "ready");
    // The supervisor's settle after the stop changes nothing: the run stays cancelled.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let read = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(read["run"]["state"], "cancelled", "{read}");
    assert!(read["run"].get("fault").is_none());
}

#[tokio::test]
async fn a_forced_destroy_ends_its_run_and_wakes_its_waiter() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/slow").await;
    let started = ok(
        &seeded.host,
        "run-start",
        validate("9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d", &id),
    )
    .await;
    seeded.runtime.release_steps();
    let run = started["run"]["id"].clone();
    let host = Arc::clone(&seeded.host);
    let waiting = {
        let run = run.clone();
        tokio::spawn(async move {
            let began = std::time::Instant::now();
            let waited = call_as(
                &host,
                "runs",
                "run-wait",
                json!({ "id": run, "timeoutMs": 15_000 }),
            )
            .await;
            (waited, began.elapsed())
        })
    };
    tokio::time::sleep(Duration::from_millis(300)).await;
    ok(
        &seeded.host,
        "machine-destroy",
        json!({ "id": id, "force": true }),
    )
    .await;
    let (waited, took) = waiting.await.unwrap();
    let waited = waited.data.unwrap();
    assert_eq!(waited["waitExpired"], false, "{waited}");
    assert_eq!(waited["run"]["state"], "cancelled");
    assert!(
        took < Duration::from_secs(10),
        "the waiter was not woken: {took:?}"
    );
}

#[tokio::test]
async fn a_pass_whose_last_stop_was_not_confirmed_says_so_and_copies_nothing() {
    // #4276: the verdict stands, but the machine is held and no output was copied, so a lane
    // that needs one (the verify record) can tell why.
    let seeded = seeded();
    let id = machine(&seeded, "fix/held").await;
    let mut input = validate(PASSES, &id);
    input["outputs"] = json!([{ "name": "report", "path": "report.txt" }]);
    let started = ok(&seeded.host, "run-start", input).await;
    let run = started["run"]["id"].clone();
    // Every stop is refused from here, the run's last one included.
    seeded
        .runtime
        .fail_stops(Some("the engine refused the restart"));
    seeded.runtime.release_steps();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": run, "timeoutMs": 10_000 }),
    )
    .await;
    let ended = &waited["run"];
    assert_eq!(ended["state"], "passed", "{ended}");
    assert!(ended.get("fault").is_none(), "{ended}");
    assert_eq!(ended["stopUnconfirmed"], true, "{ended}");
    assert_eq!(ended["outputs"][0]["omitted"], "not-collected", "{ended}");
    let got = ok(&seeded.host, "run-get", json!({ "id": run })).await;
    assert_eq!(got["run"]["stopUnconfirmed"], true, "{got}");
    let held = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(held["machine"]["held"], true, "{held}");
    seeded.runtime.fail_stops(None);

    // A pass whose stop took says nothing of it.
    let other = machine(&seeded, "fix/quiet").await;
    let passed = run_to_end(&seeded, validate(PASSES, &other)).await;
    assert_eq!(passed["state"], "passed", "{passed}");
    assert!(passed.get("stopUnconfirmed").is_none(), "{passed}");
}

#[tokio::test]
async fn waits_leave_run_settle_a_compiled_call_turn() {
    // Two turns: one wait may hold one, and the other is left for run-settle and other calls.
    let mut fixture = fixture::load("fixtures/host.json", None);
    fixture["umbel"] = json!("[limits]\ncompiled_calls = 2\n");
    let seeded = fixture::seed(&fixture);
    let busy = |result: &CommandResult<Value>| {
        result
            .warnings
            .iter()
            .flatten()
            .any(|warning| warning.code == loam_os_host::WAITS_BUSY)
    };
    let id = machine(&seeded, "fix/slow").await;
    // The step waits to be let go, so the run is running until the test says.
    let started = ok(&seeded.host, "run-start", validate(PASSES, &id)).await;
    let run = started["run"]["id"].clone();

    // The first wait: called again until it is the one that waits, whichever call got the
    // place first on a loaded machine.
    let first = {
        let host = Arc::clone(&seeded.host);
        let run = run.clone();
        tokio::spawn(async move {
            loop {
                let waited = call_as(
                    &host,
                    "runs",
                    "run-wait",
                    json!({ "id": run, "timeoutMs": 15_000 }),
                )
                .await;
                if !waited
                    .warnings
                    .iter()
                    .flatten()
                    .any(|warning| warning.code == loam_os_host::WAITS_BUSY)
                {
                    return waited;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
    };
    // Once it waits, another wait would take the last turn: it answers at once, the run as it
    // stands. Without the bound this never comes, since every probe gets a turn and waits.
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let refused = loop {
        let probe = call(
            &seeded.host,
            "run-wait",
            // Long enough that the probe reaches the bound before its own time is up: a refused
            // probe answers at once, whatever it asked for.
            json!({ "id": run, "timeoutMs": 1_000 }),
        )
        .await;
        assert!(probe.success, "{probe:?}");
        if busy(&probe) {
            break probe;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no wait was refused: every wait took a turn"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    };
    let warning = refused
        .warnings
        .iter()
        .flatten()
        .find(|warning| warning.code == loam_os_host::WAITS_BUSY)
        .expect("the refusal says why");
    let details = warning
        .details
        .as_ref()
        .expect("the refusal says when to call again");
    assert_eq!(details["waiting"], 1, "{details:?}");
    // The pause the README and the cell brief name.
    assert_eq!(details["retryAfterMs"], 2_000, "{details:?}");
    let data = refused.data.unwrap();
    assert_eq!(data["waitExpired"], true, "{data}");
    assert_eq!(data["run"]["state"], "running");

    // The step ends: the supervisor's run-settle gets the turn the waits left while the first
    // still waits, and the first wait sees the end well before its 15 s.
    let began = std::time::Instant::now();
    seeded.runtime.release_steps();
    let first = first.await.unwrap();
    assert!(first.success, "{first:?}");
    let first = first.data.unwrap();
    assert_eq!(first["waitExpired"], false, "{first}");
    assert_eq!(first["run"]["state"], "passed", "{first}");
    assert!(
        began.elapsed() < Duration::from_secs(10),
        "the settle waited for a wait to give its turn back: {:?}",
        began.elapsed()
    );

    // Its place is given back: a wait on another running run (one whose step hangs) waits
    // again.
    let other = machine(&seeded, "fix/other").await;
    let next = ok(
        &seeded.host,
        "run-start",
        validate("9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d", &other),
    )
    .await;
    let next = next["run"]["id"].clone();
    let waited = call(
        &seeded.host,
        "run-wait",
        json!({ "id": next, "timeoutMs": 300 }),
    )
    .await;
    assert!(waited.success, "{waited:?}");
    assert!(!busy(&waited), "the first wait kept its place: {waited:?}");
    let waited = waited.data.unwrap();
    assert_eq!(waited["waitExpired"], true, "{waited}");
    assert_eq!(waited["run"]["state"], "running", "{waited}");
    ok(&seeded.host, "run-stop", json!({ "id": next })).await;
}

#[tokio::test]
async fn a_process_without_a_supervisor_starts_no_run() {
    let fixture = fixture::load("fixtures/host.json", None);
    // As an embedder's process may build the plugin: no supervision.
    let seeded = fixture::seed_with(&fixture, |plugin| plugin.without_supervision());
    let id = machine(&seeded, "fix/tokens").await;
    let error = call(&seeded.host, "run-start", validate(PASSES, &id))
        .await
        .error
        .unwrap();
    assert_eq!(error.code, "SERVICE_UNAVAILABLE");
    assert!(error.suggestion.unwrap().contains("serve"));
    assert!(seeded.records.runs().unwrap().is_empty());
}

#[tokio::test]
async fn results_are_bounded_and_say_their_totals() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/parser").await;
    // Thirty lines from a failing step: the result carries the last twenty.
    seeded.runtime.script(
        &loam_os_host::runtime::container_name(&id),
        [crate::support::fakes::StepScript {
            code: Some(1),
            log: (1..=30).map(|n| format!("line {n}")).collect(),
            ..Default::default()
        }],
    );
    let run = run_to_end(&seeded, validate(PASSES, &id)).await;
    assert_eq!(run["state"], "failed");
    assert_eq!(run["fault"], "branch");
    let tail = run["log"]["tail"].as_array().unwrap();
    assert_eq!(tail.len(), loam_os_host::TAIL_LINES);
    assert_eq!(tail[0], "line 11");
    assert_eq!(run["stepsTotal"], 1);
    assert_eq!(run["log"]["trust"], "content");
    let page = ok(
        &seeded.host,
        "run-log",
        json!({ "id": run["id"], "limit": 25 }),
    )
    .await;
    assert_eq!(page["lines"].as_array().unwrap().len(), 25);
    let rest = ok(
        &seeded.host,
        "run-log",
        json!({ "id": run["id"], "cursor": page["nextCursor"] }),
    )
    .await;
    assert_eq!(rest["lines"].as_array().unwrap().len(), 5);
    assert!(rest.get("nextCursor").is_none());
}

#[tokio::test]
async fn a_late_stop_never_touches_the_next_run_in_its_machine() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/slow").await;
    let container = loam_os_host::runtime::container_name(&id);
    let first = run_to_end(&seeded, validate(PASSES, &id)).await;
    assert_eq!(first["state"], "passed");
    let next = ok(
        &seeded.host,
        "run-start",
        validate("9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d", &id),
    )
    .await;
    let stops = seeded.runtime.stopped().len();
    // A stop for the run that has ended changes nothing, and stops nothing in the machine.
    let late = ok(&seeded.host, "run-stop", json!({ "id": first["id"] })).await;
    assert_eq!(late["changed"], false);
    assert_eq!(late["run"]["state"], "passed");
    assert_eq!(
        seeded.runtime.stopped().len(),
        stops,
        "the next run's steps were stopped"
    );
    let read = ok(&seeded.host, "run-get", json!({ "id": next["run"]["id"] })).await;
    assert_eq!(read["run"]["state"], "running");
    let busy = ok(&seeded.host, "machine-get", json!({ "id": id })).await;
    assert_eq!(busy["machine"]["state"], "busy");
    assert!(
        seeded
            .runtime
            .stopped()
            .iter()
            .all(|name| name == &container)
    );
}

#[tokio::test]
async fn a_run_leaves_nothing_of_its_steps_running() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/tokens").await;
    let container = loam_os_host::runtime::container_name(&id);
    run_to_end(&seeded, validate(PASSES, &id)).await;
    // With no outputs named, what the steps left running is stopped before the run ends.
    assert_eq!(seeded.runtime.stopped(), [container]);
}

#[tokio::test]
async fn steps_need_labels_of_their_own_and_environment_names() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/tokens").await;
    let mut twice = validate(PASSES, &id);
    let step = twice["steps"][0].clone();
    twice["steps"] = json!([step.clone(), step]);
    let error = call(&seeded.host, "run-start", twice).await.error.unwrap();
    assert_eq!(error.code, "VALIDATION_ERROR");
    assert!(error.message.contains("labelled"), "{error:?}");
    for name in ["A=B", "1ST", "", "X Y"] {
        let mut input = validate(PASSES, &id);
        input["steps"][0]["env"] = json!({ name: "1" });
        let error = call(&seeded.host, "run-start", input).await.error.unwrap();
        assert_eq!(error.code, "VALIDATION_ERROR", "{name}");
    }
    assert!(seeded.records.runs().unwrap().is_empty());
}

#[tokio::test]
async fn a_kept_key_holds_only_an_ids_shape_so_a_secret_there_is_refused_before_the_journal() {
    let seeded = seeded();
    for input in [
        json!({ "machine": SECRET, "head": PASSES, "steps": [{ "label": "v", "args": ["x"], "network": "none" }] }),
        json!({ "machine": "m-1", "head": SECRET, "steps": [{ "label": "v", "args": ["x"], "network": "none" }] }),
        json!({ "machine": "m-1", "head": PASSES, "base": SECRET, "steps": [{ "label": "v", "args": ["x"], "network": "none" }] }),
    ] {
        let error = call(&seeded.host, "run-start", input).await.error.unwrap();
        assert_eq!(error.code, "VALIDATION_ERROR", "{error:?}");
    }
    let ahead = serde_json::to_string(&seeded.storage.ahead()).unwrap();
    assert!(!ahead.contains(SECRET), "{ahead}");
}

/// A run whose `validate` step names `[verify] summary` as its pass line, and plays `scripts`.
async fn with_pass_line(scripts: Vec<crate::support::fakes::StepScript>, steps: Value) -> Value {
    let seeded = seeded();
    let id = machine(&seeded, "fix/pass-line").await;
    let container = loam_os_host::runtime::container_name(&id);
    seeded.runtime.script(&container, scripts);
    run_to_end(
        &seeded,
        json!({ "machine": id, "head": PASSES, "steps": steps }),
    )
    .await
}

fn script(log: &[&str]) -> crate::support::fakes::StepScript {
    crate::support::fakes::StepScript {
        log: log.iter().map(|line| (*line).to_owned()).collect(),
        ..Default::default()
    }
}

#[tokio::test]
async fn a_step_that_exits_0_without_its_pass_line_fails_as_the_branchs() {
    // #3475: a validate step exited 0 having printed only verify's plan. With a pass line, the
    // host does not take that exit for a pass.
    let run = with_pass_line(
        vec![script(&["[verify] check (ci.yml): all 66 packages"])],
        json!([{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "passLine": "[verify] summary" }]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run}");
    assert_eq!(run["fault"], "branch", "{run}");
    assert_eq!(run["failed"], "validate", "{run}");
    assert_eq!(run["steps"][0]["code"], 0, "{run}");
    assert_eq!(run["steps"][0]["passLine"], "[verify] summary", "{run}");
    let reason = run["reason"].as_str().unwrap_or_default();
    assert!(reason.contains("[verify] summary"), "{run}");
}

#[tokio::test]
async fn a_step_that_prints_its_pass_line_and_exits_0_passes() {
    let run = with_pass_line(
        vec![script(&["[verify] plan", "", "[verify] summary", "  pass  1s  check (ci.yml)"])],
        json!([{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "passLine": "[verify] summary" }]),
    )
    .await;
    assert_eq!(run["state"], "passed", "{run}");
}

#[tokio::test]
async fn a_pass_line_printed_by_an_earlier_step_does_not_count() {
    let run = with_pass_line(
        vec![script(&["[verify] summary"]), script(&["nothing else"])],
        json!([
            { "label": "install", "args": ["pnpm", "install"], "network": "none" },
            { "label": "validate", "args": ["pnpm", "verify"], "network": "none", "passLine": "[verify] summary" },
        ]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run}");
    assert_eq!(run["failed"], "validate", "{run}");
}

#[tokio::test]
async fn an_empty_or_multi_line_pass_line_is_refused() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/pass-line").await;
    let long = "x".repeat(201);
    for line in ["", "   ", "a\nb", "a\rb", long.as_str()] {
        let result = call(
            &seeded.host,
            "run-start",
            json!({
                "machine": id,
                "head": PASSES,
                "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "passLine": line }],
            }),
        )
        .await;
        assert!(!result.success, "{line:?}: {result:?}");
        assert_eq!(result.error.unwrap().code, "VALIDATION_ERROR", "{line:?}");
    }
}

#[tokio::test]
async fn warm_first_run_rebuilds_git_metadata_without_leaving_checkpoint_objects() {
    let seeded = fixture::seed(&fixture::load("fixtures/warm.json", Some("host.json")));
    seeded.started().await;
    seeded.runtime.release_steps();
    let made = ok(
        &seeded.host,
        "machine-create",
        json!({
            "repository": "example-repo",
            "for": "fix/clean-git",
            "checkpoint": "current",
        }),
    )
    .await;
    let id = made["machine"]["id"].as_str().unwrap().to_owned();
    let run_id = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": id,
            "head": PASSES,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "none", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let done = ok(&seeded.host, "run-wait", json!({ "id": run_id })).await;
    assert_eq!(done["run"]["state"], "passed", "{done}");
    let cmds = seeded
        .runtime
        .checkouts(&loam_os_host::runtime::container_name(&id));
    assert_eq!(
        cmds.first().map(Vec::as_slice),
        Some(
            ["rm", "-rf", "/loam/work/.git"]
                .map(str::to_owned)
                .as_slice()
        ),
        "warm first run must discard checkpoint .git metadata before fetching: {cmds:?}"
    );
}
