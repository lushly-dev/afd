//! One run against a real container runtime, not run by default: the host as the binary builds
//! it, with `CliRuntime` and `GitMirror`, the supervisor beside it, and a small repository of its
//! own. Run it by hand where Docker answers and an image with the session image's mount paths is
//! present, naming that image by digest:
//!
//! ```sh
//! LOAM_OS_TRIAL_IMAGE=loam-os-trial@sha256:<hex> cargo test --test it real_runtime -- --ignored --nocapture
//! ```
//!
//! Its first run checks the checkout, names a file, a link and a directory as outputs (the last
//! two come back omitted), and plants a `post-checkout` hook, a `core.fsmonitor` setting and a
//! global git setting that would each write a marker; its second run checks that the checkout
//! ran none of them; its third is stopped from outside.
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::support::{call_as, supervise, workspace};

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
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

async fn ok(host: &umbel::Host, name: &str, input: Value) -> Value {
    let result = call_as(host, "trial", name, input).await;
    assert!(result.success, "{name}: {result:?}");
    result.data.unwrap()
}

async fn finish(host: &umbel::Host, input: Value) -> Value {
    let started = ok(host, "run-start", input).await;
    let id = started["run"]["id"].clone();
    for _ in 0..30 {
        let waited = ok(host, "run-wait", json!({ "id": id, "timeoutMs": 20_000 })).await;
        if waited["waitExpired"] == false {
            return waited["run"].clone();
        }
    }
    panic!("run {id} did not end in ten minutes");
}

fn step(label: &str, args: &[&str]) -> Value {
    json!({ "label": label, "args": args, "network": "none", "timeoutSeconds": 300 })
}

#[tokio::test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE"]
async fn real_runtime() {
    let image =
        std::env::var("LOAM_OS_TRIAL_IMAGE").expect("LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex>");
    let (dir, root) = workspace("");
    let source = dir.path().join("source");
    std::fs::create_dir_all(&source).unwrap();
    git(&source, &["init", "--quiet", "--initial-branch=main"]);
    std::fs::write(source.join("README.md"), "trial\n").unwrap();
    git(&source, &["add", "README.md"]);
    git(&source, &["commit", "--quiet", "-m", "base"]);
    let base = git(&source, &["rev-parse", "HEAD"]);
    std::fs::create_dir_all(source.join("out")).unwrap();
    std::fs::write(source.join("out/record.json"), "{\"ok\":true}\n").unwrap();
    git(&source, &["add", "out/record.json"]);
    git(&source, &["commit", "--quiet", "-m", "head"]);
    let head = git(&source, &["rev-parse", "HEAD"]);
    git(&source, &["update-ref", "refs/heads/main", &base]);

    let source_path = source.to_string_lossy().replace('\\', "/");
    let config = format!(
        r#"config_version = 7
default_space = "main"

[spaces.main]

[plugins]
enabled = ["loamos"]

[plugins.loamos]
source = "compiled:loamos"

[plugins.loamos.config]
secret_patterns = ["EXAMPLE-SECRET-[0-9]+"]

[plugins.loamos.config.runtime]
kind = "docker"
timeout_ms = 30000

[plugins.loamos.config.images.trial]
reference = "{image}"

[plugins.loamos.config.sizes.small]
cpus = 2
memory_gb = 2
disk_gb = 10

[plugins.loamos.config.policies.none]
hosts = []

[plugins.loamos.config.repositories.trial]
source = "{source_path}"
image = "trial"
size = "small"

[plugins.loamos.config.capacity]
machines = 2
"#
    );
    std::fs::write(root.join("umbel.toml"), config).unwrap();
    let (supervision, supervisor) = loam_os_host::supervisor::supervision();
    let host = Arc::new(crate::support::host(
        &root,
        loam_os_host::plugin().with_supervision(supervision),
        None,
        None,
    ));
    supervise(&host, supervisor);

    let machine = ok(
        &host,
        "machine-create",
        json!({ "repository": "trial", "for": "fix/trial" }),
    )
    .await;
    let id = machine["machine"]["id"].as_str().unwrap().to_owned();
    eprintln!("machine {id}");

    // The first run checks out `head` with `main` and `origin/main` at `base`, then plants what
    // would run in a later checkout if the host reused anything of this one.
    let first = finish(
        &host,
        json!({
            "machine": id,
            "head": head,
            "base": base,
            "steps": [
                step("refs", &["git", "rev-parse", "HEAD", "main", "origin/main"]),
                step("objects", &["git", "rev-list", "--all", "--count"]),
                step("plant-hook", &["cp", "/usr/bin/touch", ".git/hooks/post-checkout"]),
                step("plant-setting", &["git", "config", "core.fsmonitor", "touch /loam/build/fsmonitor-ran"]),
                step("plant-global", &["git", "config", "--global", "core.fsmonitor", "touch /loam/build/global-ran"]),
                step("link", &["ln", "-s", "/etc/hostname", "out/link"]),
            ],
            "outputs": [
                { "name": "record", "path": "out/record.json" },
                { "name": "link", "path": "out/link" },
                { "name": "dir", "path": "out" },
            ],
        }),
    )
    .await;
    eprintln!("first run: {first:#}");
    assert_eq!(first["state"], "passed", "{first:#}");
    assert_eq!(
        first["tree"],
        git(&source, &["rev-parse", &format!("{head}^{{tree}}")])
    );
    let lines = ok(
        &host,
        "run-log",
        json!({ "id": first["id"], "step": "refs" }),
    )
    .await;
    assert_eq!(lines["lines"], json!([head, base, base]), "{lines}");
    let count = ok(
        &host,
        "run-log",
        json!({ "id": first["id"], "step": "objects" }),
    )
    .await;
    assert_eq!(count["lines"], json!(["2"]), "{count}");
    let outputs = first["outputs"].as_array().unwrap();
    assert_eq!(outputs[0]["bytes"], 12, "{outputs:?}");
    assert!(
        outputs[0]["sha256"]
            .as_str()
            .is_some_and(|sha| sha.len() == 64)
    );
    assert_eq!(outputs[1]["omitted"], "link");
    assert_eq!(outputs[2]["omitted"], "not-a-file");
    let copied = outputs[0]["location"]["path"].as_str().unwrap();
    assert_eq!(std::fs::read_to_string(copied).unwrap(), "{\"ok\":true}\n");

    // The second run starts from a new container and work volume: nothing planted ran.
    let second = finish(
        &host,
        json!({
            "machine": id,
            "head": head,
            "base": base,
            "steps": [
                step("hook", &["test", "!", "-e", ".git/hooks/post-checkout"]),
                step("setting", &["sh", "-c", "! git config core.fsmonitor && ! git config --global core.fsmonitor"]),
                step("markers", &["sh", "-c", "! ls /loam/build/fsmonitor-ran /loam/build/global-ran"]),
                step("clean", &["sh", "-c", "test -z \"$(git status --porcelain)\""]),
            ],
        }),
    )
    .await;
    eprintln!("second run: {second:#}");
    assert_eq!(second["state"], "passed", "{second:#}");

    // A run that never ends is stopped from outside.
    let started = ok(
        &host,
        "run-start",
        json!({ "machine": id, "head": head, "steps": [step("hang", &["sleep", "600"])] }),
    )
    .await;
    let run = started["run"]["id"].clone();
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    let stopped = ok(&host, "run-stop", json!({ "id": run })).await;
    assert_eq!(stopped["run"]["state"], "cancelled", "{stopped:#}");
    let destroyed = ok(&host, "machine-destroy", json!({ "id": id, "force": true })).await;
    eprintln!("destroyed: {destroyed:#}");
}
