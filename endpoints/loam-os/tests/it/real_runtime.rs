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

/// A workspace whose host drives the real runtime on `LOAM_OS_TRIAL_IMAGE`, with a repository of
/// two commits (`base`, then `head` adding `out/record.json`), machines of `size` (a TOML table's
/// body) and the supervisor measuring a running step's machine every `every`.
struct Trial {
    _dir: tempfile::TempDir,
    host: Arc<umbel::Host>,
    source: std::path::PathBuf,
    head: String,
    base: String,
}

fn trial(size: &str, every: std::time::Duration) -> Trial {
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
{size}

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
    let (supervision, supervisor) = loam_os_host::supervisor::supervision_measuring_every(every);
    let host = Arc::new(crate::support::host(
        &root,
        loam_os_host::plugin().with_supervision(supervision),
        None,
        None,
    ));
    supervise(&host, supervisor);
    Trial {
        _dir: dir,
        host,
        source,
        head,
        base,
    }
}

#[tokio::test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE"]
async fn real_runtime() {
    let trial = trial(
        "cpus = 2\nmemory_gb = 2\ndisk_gb = 10",
        loam_os_host::supervisor::DEFAULT_MEASURE_EVERY,
    );
    let (host, source, head, base) = (trial.host.as_ref(), &trial.source, &trial.head, &trial.base);
    let machine = ok(
        host,
        "machine-create",
        json!({ "repository": "trial", "for": "fix/trial" }),
    )
    .await;
    let id = machine["machine"]["id"].as_str().unwrap().to_owned();
    eprintln!("machine {id}");

    // The first run checks out `head` with `main` and `origin/main` at `base`, then plants what
    // would run in a later checkout if the host reused anything of this one.
    let first = finish(
        host,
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
        git(source, &["rev-parse", &format!("{head}^{{tree}}")])
    );
    let lines = ok(
        host,
        "run-log",
        json!({ "id": first["id"], "step": "refs" }),
    )
    .await;
    assert_eq!(lines["lines"], json!([head, base, base]), "{lines}");
    let count = ok(
        host,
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
        host,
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
        host,
        "run-start",
        json!({ "machine": id, "head": head, "steps": [step("hang", &["sleep", "600"])] }),
    )
    .await;
    let run = started["run"]["id"].clone();
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    let stopped = ok(host, "run-stop", json!({ "id": run })).await;
    assert_eq!(stopped["run"]["state"], "cancelled", "{stopped:#}");
    let destroyed = ok(host, "machine-destroy", json!({ "id": id, "force": true })).await;
    eprintln!("destroyed: {destroyed:#}");
}

/// The limits against the real runtime (M1 step 5), run by hand as [`real_runtime`] is:
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-trial@sha256:<hex> cargo test --test it real_limits -- --ignored --nocapture
/// ```
///
/// A machine of 1 processor, 1 GB and 2 GB of disk: the runtime holds its processors and memory;
/// the host measures its disk once and prints it; a step that holds 2 GB in memory is killed by
/// the kernel and is over its memory; a step that writes 3 GB into `build` is over its disk; and
/// the machine is idle afterwards.
#[tokio::test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE"]
async fn real_limits() {
    use loam_os_host::runtime::{CliRuntime, MachineDisk, Runtime};

    let trial = trial(
        "cpus = 1\nmemory_gb = 1\ndisk_gb = 2",
        std::time::Duration::from_secs(2),
    );
    let host = trial.host.as_ref();
    let machine = ok(
        host,
        "machine-create",
        json!({ "repository": "trial", "for": "fix/limits" }),
    )
    .await;
    let id = machine["machine"]["id"].as_str().unwrap().to_owned();
    let container = loam_os_host::runtime::container_name(&id);
    eprintln!("machine {id}");

    // The runtime holds the size's processors and memory.
    let inspected = Command::new("docker")
        .args([
            "container",
            "inspect",
            "--format",
            "{{.HostConfig.NanoCpus}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}",
            &container,
        ])
        .output()
        .unwrap();
    let limits = String::from_utf8_lossy(&inspected.stdout).trim().to_owned();
    eprintln!("runtime limits: {limits}");
    assert_eq!(limits, "1000000000 1073741824 1073741824");

    // One measure of the idle machine, as the supervisor takes it.
    let runtime = CliRuntime::new("docker", "docker", std::time::Duration::from_secs(30));
    let volumes: Vec<String> = machine["machine"]["mounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|mount| match mount["name"].as_str().unwrap() {
            "downloads" => loam_os_host::runtime::cache_volume_name("trial"),
            other => loam_os_host::runtime::volume_name(&id, other),
        })
        .collect();
    let disk = MachineDisk {
        container: container.clone(),
        volumes,
        probe: "/loam/work".to_owned(),
    };
    let started = std::time::Instant::now();
    let measured = runtime.disk_usage(Some(&disk)).unwrap();
    eprintln!(
        "idle machine's disk, measured in {:?}: {measured:?}",
        started.elapsed()
    );
    eprintln!("its memory: {:?}", runtime.memory(&container).unwrap());
    eprintln!(
        "its processes: {}",
        runtime.process_count(&container).unwrap()
    );
    eprintln!("the whole disk: {:?}", runtime.disk_usage(None).unwrap());

    let head = &trial.head;
    let over_memory = finish(
        host,
        json!({
            "machine": id,
            "head": head,
            "steps": [step("hold", &["sh", "-c", "head -c 2000000000 /dev/zero | tail"])],
        }),
    )
    .await;
    eprintln!("over its memory: {over_memory:#}");
    assert_eq!(over_memory["state"], "over-limit", "{over_memory:#}");
    assert_eq!(over_memory["limit"], "memory");

    // The machine's `build` keeps what this writes, so a later run of it is over its disk too.
    let started = std::time::Instant::now();
    let over_disk = finish(
        host,
        json!({
            "machine": id,
            "head": head,
            "steps": [step("fill", &["dd", "if=/dev/zero", "of=/loam/build/fill", "bs=1M", "count=3000"])],
        }),
    )
    .await;
    eprintln!("over its disk in {:?}: {over_disk:#}", started.elapsed());
    assert_eq!(over_disk["state"], "over-limit", "{over_disk:#}");
    assert_eq!(over_disk["limit"], "disk");
    assert_eq!(over_disk["fault"], "branch");

    let got = ok(host, "machine-get", json!({ "id": id })).await;
    eprintln!("machine-get: {got:#}");
    assert_eq!(got["machine"]["state"], "ready");
    assert_eq!(got["machine"]["processCount"], 0);
    let status = ok(host, "host-status", json!({})).await;
    eprintln!("host-status capacity: {}", status["capacity"]);
    let destroyed = ok(host, "machine-destroy", json!({ "id": id, "force": true })).await;
    eprintln!("destroyed: {destroyed:#}");
}
