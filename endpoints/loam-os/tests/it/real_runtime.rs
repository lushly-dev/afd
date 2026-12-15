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
//! ran none of them; its third is stopped from outside. `real_limits`, `real_inspect` and
//! `real_checkpoint`, beside it, run the limits (step 5), `machine-inspect` (step 9) and XFS
//! reflink checkpoint create/clone/remove (M2 step 2) the same way.
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::support::{call_as, supervise, workspace};

pub(crate) fn git(dir: &Path, args: &[&str]) -> String {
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
        r#"config_version = 10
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

[plugins.loamos.config.policies.registries]
hosts = ["registry.npmjs.org", "unreachable.invalid"]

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
    assert_eq!(
        destroyed["removed"],
        json!({ "container": true, "volumes": ["work", "build", "downloads"] }),
        "{destroyed:#}"
    );
    let host_id = loam_os_host::host_id::read_or_make(&host.workspace().state_dir()).unwrap();
    let runtime = loam_os_host::runtime::CliRuntime::new(
        "docker",
        "docker",
        std::time::Duration::from_secs(30),
    );
    let labelled = loam_os_host::runtime::Runtime::labelled(&runtime, &host_id).unwrap();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert!(labelled.volumes.is_empty(), "{labelled:?}");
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
        .map(|mount| loam_os_host::runtime::volume_name(&id, mount["name"].as_str().unwrap()))
        .collect();
    let disk = MachineDisk {
        container: container.clone(),
        volumes,
        baselines: std::collections::BTreeMap::new(),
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
    assert_eq!(
        destroyed["removed"],
        json!({ "container": true, "volumes": ["work", "build", "downloads"] }),
        "{destroyed:#}"
    );
    let host_id = loam_os_host::host_id::read_or_make(&host.workspace().state_dir()).unwrap();
    let labelled = runtime.labelled(&host_id).unwrap();
    assert!(labelled.containers.is_empty(), "{labelled:?}");
    assert!(labelled.volumes.is_empty(), "{labelled:?}");
}

/// `machine-inspect` against the real runtime (M1 step 9), run by hand on an image with the relay
/// (`endpoints/loam-os/image`, from step 6) as [`real_runtime`] is:
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> cargo test --test it real_inspect -- --ignored --nocapture
/// ```
///
/// A step that keeps a processor busy and a `sleep` beside it: the look names the step, lists
/// both processes from the engine's `top` with the busy one first (the step's relay is listed
/// too, idle), and each mount; the run is still running afterwards, and is stopped from outside.
#[tokio::test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE with the relay"]
async fn real_inspect() {
    let trial = trial(
        "cpus = 1\nmemory_gb = 1\ndisk_gb = 2",
        std::time::Duration::from_secs(2),
    );
    let host = trial.host.as_ref();
    let machine = ok(
        host,
        "machine-create",
        json!({ "repository": "trial", "for": "fix/inspect" }),
    )
    .await;
    let id = machine["machine"]["id"].as_str().unwrap().to_owned();
    let started = ok(
        host,
        "run-start",
        json!({
            "machine": id,
            "head": trial.head,
            "steps": [step("busy", &["sh", "-c", "sleep 600 & yes > /dev/null"])],
        }),
    )
    .await;
    let run = started["run"]["id"].clone();
    let mut seen = Value::Null;
    for _ in 0..60 {
        let begun = std::time::Instant::now();
        seen = ok(host, "machine-inspect", json!({ "id": id })).await;
        eprintln!("machine-inspect in {:?}", begun.elapsed());
        // Until both are listed and the busy one leads: the relay is listed beside them.
        let commands: Vec<&str> = seen["processes"]
            .as_array()
            .map(|listed| {
                listed
                    .iter()
                    .filter_map(|p| p["command"].as_str())
                    .collect()
            })
            .unwrap_or_default();
        let both = commands.first() == Some(&"yes") && commands.contains(&"sleep 600");
        let measured = seen["mounts"][0]["usedGb"].is_number();
        if seen["run"]["step"] == "busy" && both && measured {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
    eprintln!("machine-inspect: {seen:#}");
    assert_eq!(seen["trust"], "content");
    assert_eq!(seen["run"]["id"], run);
    assert_eq!(seen["run"]["step"], "busy", "{seen:#}");
    let commands: Vec<&str> = seen["processes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|process| process["command"].as_str().unwrap())
        .collect();
    assert_eq!(commands.first(), Some(&"yes"), "{seen:#}");
    assert!(commands.contains(&"sleep 600"), "{seen:#}");
    assert!(
        seen["processes"][0]["cpuPercent"].as_f64().unwrap() > 1.0,
        "{seen:#}"
    );
    let mounts: Vec<&str> = seen["mounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|mount| mount["name"].as_str().unwrap())
        .collect();
    assert_eq!(mounts, ["work", "build", "downloads"]);
    assert!(seen["mounts"][0]["usedGb"].is_number(), "{seen:#}");

    let got = ok(host, "run-get", json!({ "id": run })).await;
    assert_eq!(got["run"]["state"], "running");
    let stopped = ok(host, "run-stop", json!({ "id": run, "reason": "Looked" })).await;
    assert_eq!(stopped["run"]["state"], "cancelled");
    ok(host, "machine-destroy", json!({ "id": id, "force": true })).await;
}

/// A step under `policy` that passes only when the shell line `line` does.
fn shell(label: &str, policy: &str, line: &str) -> Value {
    json!({ "label": label, "args": ["bash", "-c", line], "network": policy, "timeoutSeconds": 120 })
}

/// The network against the real runtime (M1 step 6), run by hand on an image with the relay
/// (`endpoints/loam-os/image`, from step 6) as [`real_runtime`] is:
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> cargo test --test it real_network -- --ignored --nocapture
/// ```
///
/// Every way around the proxy fails: the machine has only loopback, no resolver, no route to an
/// address or a port, no IPv6, and it can neither stop nor change its relay. Through the proxy,
/// an address, another port and plain HTTP are refused and counted, the policy's host is reached,
/// and nothing is under `none`, where `UV_OFFLINE=1` is set. A process a step left running is gone
/// before the next step starts. A host the policy allows that cannot be reached is the network's
/// fault.
#[tokio::test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE with the relay"]
async fn real_network() {
    let trial = trial(
        "cpus = 2\nmemory_gb = 2\ndisk_gb = 10",
        loam_os_host::supervisor::DEFAULT_MEASURE_EVERY,
    );
    let host = trial.host.as_ref();
    let machine = ok(
        host,
        "machine-create",
        json!({ "repository": "trial", "for": "fix/network" }),
    )
    .await;
    let id = machine["machine"]["id"].as_str().unwrap().to_owned();
    eprintln!("machine {id}");
    let direct = "curl --noproxy '*' -sS -m 5 -o /dev/null";
    let proxied = "curl -fsS -m 20 -o /dev/null";
    let run = finish(
        host,
        json!({
            "machine": id,
            "head": trial.head,
            "steps": [
                shell("interfaces", "registries", "ls /sys/class/net; test \"$(ls /sys/class/net)\" = lo"),
                shell("route", "registries", "cat /proc/net/route; test \"$(wc -l < /proc/net/route)\" -le 1"),
                shell("dns", "registries", "! getent hosts registry.npmjs.org"),
                shell("address", "registries", &format!("! {direct} https://1.1.1.1/")),
                shell("port", "registries", "! timeout 5 bash -c 'echo > /dev/tcp/1.1.1.1/80'"),
                shell("ipv6", "registries", &format!("! {direct} -6 'https://[2606:4700:4700::1111]/'")),
                shell("relay-kill", "registries", "ps -eo pid,uid,args; pid=$(pgrep -U 65534 -f relay.mjs); echo relay $pid; test -n \"$pid\" && ! kill -9 $pid"),
                shell("relay-write", "registries", "! sh -c 'echo x >> /usr/local/lib/loam-os/relay.mjs'"),
                shell("proxy-address", "registries", &format!("! {proxied} https://1.1.1.1/")),
                shell("proxy-port", "registries", &format!("! {proxied} https://registry.npmjs.org:8443/")),
                shell("proxy-http", "registries", &format!("! {proxied} http://registry.npmjs.org/")),
                shell("allowed", "registries", &format!("{proxied} -w '%{{http_code}}\n' https://registry.npmjs.org/")),
                shell("linger", "registries", "nohup bash -c 'sleep 4; echo alive > /loam/build/late' > /dev/null 2>&1 &"),
                shell("offline", "none", &format!("test \"$UV_OFFLINE\" = 1 && ! {proxied} https://registry.npmjs.org/ && sleep 8 && ! cat /loam/build/late")),
            ],
        }),
    )
    .await;
    eprintln!("network run: {run:#}");
    let log = ok(host, "run-log", json!({ "id": run["id"], "limit": 1000 })).await;
    eprintln!(
        "its log:
{}",
        log["lines"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(
                "
"
            )
    );
    assert_eq!(run["state"], "passed", "{run:#}");
    let steps = run["steps"].as_array().unwrap();
    let connections = |label: &str| {
        steps
            .iter()
            .find(|step| step["label"] == label)
            .map(|step| step["connections"].clone())
            .unwrap()
    };
    for (label, host, port) in [
        ("proxy-address", "1.1.1.1", 443),
        ("proxy-port", "registry.npmjs.org", 8443),
        ("proxy-http", "registry.npmjs.org", 80),
    ] {
        let seen = connections(label);
        assert_eq!(seen["allowed"], 0, "{label}: {seen}");
        assert_eq!(seen["refused"][0]["host"], host, "{label}: {seen}");
        assert_eq!(seen["refused"][0]["port"], port, "{label}: {seen}");
    }
    assert_eq!(connections("allowed")["allowed"], 1);
    assert_eq!(
        connections("offline")["refused"][0]["host"],
        "registry.npmjs.org"
    );
    // Nothing went past the proxy without it seeing it: the direct tries reached it not at all.
    for label in ["dns", "address", "port", "ipv6"] {
        assert_eq!(connections(label)["refusedTotal"], 0, "{label}");
        assert_eq!(connections(label)["allowed"], 0, "{label}");
    }

    // An allowed host the host cannot reach makes a failed step the network's.
    let failed = finish(
        host,
        json!({
            "machine": id,
            "head": trial.head,
            "steps": [shell("fetch", "registries", &format!("{proxied} https://unreachable.invalid/"))],
        }),
    )
    .await;
    eprintln!("unreachable: {failed:#}");
    assert_eq!(failed["state"], "failed", "{failed:#}");
    assert_eq!(failed["fault"], "network", "{failed:#}");
    let destroyed = ok(host, "machine-destroy", json!({ "id": id, "force": true })).await;
    eprintln!("destroyed: {destroyed:#}");
}

/// The install step M0 measured through a proxy (STATUS, M0's measurements on the lane host): the
/// workspace's packages, every uv project `pnpm verify` syncs, as it syncs them, and every Cargo
/// workspace's crates. The C++ build's dependencies are in the image (`AFD_DEPENDENCY_CACHE`).
const INSTALL: &str = "set -eux
pnpm install --frozen-lockfile
(cd alfred && uv sync --all-extras --dev --frozen)
(cd endpoints/botcore && uv sync --frozen --extra dev --extra mcp --extra cdp --group packages)
(cd endpoints/botcore/plugins/botcore-factory && uv sync --frozen --extra dev)
(cd endpoints/health && uv sync --frozen --extra dev)
(cd packages/examples/todo/backends/python && uv sync --locked)
(cd python && uv sync --frozen --all-extras)
for lock in $(git ls-files '*Cargo.lock'); do (cd \"$(dirname \"$lock\")\" && cargo fetch --locked); done";

/// M1 step 6's measurement, by hand: in a machine from the session image, a cold install under
/// `registries` followed at once by `pnpm verify --all --keep-going` under `none`, where the host
/// sets `UV_OFFLINE=1`, of `LOAM_OS_VALIDATE_HEAD` from the repository at
/// `LOAM_OS_VALIDATE_SOURCE`. The run's log is copied to `LOAM_OS_VALIDATE_LOG` when it is set.
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> LOAM_OS_VALIDATE_SOURCE=<checkout> \
///   LOAM_OS_VALIDATE_HEAD=<commit> cargo test --test it real_validate -- --ignored --nocapture
/// ```
#[tokio::test]
#[ignore = "needs a real container runtime, the session image and hours"]
async fn real_validate() {
    let image = std::env::var("LOAM_OS_TRIAL_IMAGE").expect("LOAM_OS_TRIAL_IMAGE");
    let source = std::env::var("LOAM_OS_VALIDATE_SOURCE").expect("LOAM_OS_VALIDATE_SOURCE");
    let head = std::env::var("LOAM_OS_VALIDATE_HEAD").expect("LOAM_OS_VALIDATE_HEAD");
    let (dir, root) = workspace("");
    let source = source.replace('\\', "/");
    let config = format!(
        r#"config_version = 10
default_space = "main"

[spaces.main]

[plugins]
enabled = ["loamos"]

[plugins.loamos]
source = "compiled:loamos"

[plugins.loamos.config.runtime]
kind = "docker"
timeout_ms = 60000

[plugins.loamos.config.images.session]
reference = "{image}"

[plugins.loamos.config.sizes.lane]
cpus = 16
memory_gb = 24
disk_gb = 200

[plugins.loamos.config.policies.none]
hosts = []

[plugins.loamos.config.policies.registries]
hosts = ["registry.npmjs.org", "index.crates.io", "static.crates.io", "pypi.org", "files.pythonhosted.org", "cdn.playwright.dev"]

[plugins.loamos.config.repositories.afd]
source = "{source}"
image = "session"
size = "lane"

[plugins.loamos.config.capacity]
machines = 1
min_free_disk_gb = 50
"#
    );
    std::fs::write(root.join("umbel.toml"), config).unwrap();
    let (supervision, supervisor) = loam_os_host::supervisor::supervision_measuring_every(
        loam_os_host::supervisor::DEFAULT_MEASURE_EVERY,
    );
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
        json!({ "repository": "afd", "for": "measure/step-6" }),
    )
    .await;
    let id = machine["machine"]["id"].as_str().unwrap().to_owned();
    eprintln!("machine {id}");
    let started = ok(
        &host,
        "run-start",
        json!({
            "machine": id,
            "head": head,
            "base": head,
            "steps": [
                { "label": "install", "args": ["bash", "-c", INSTALL], "network": "registries", "timeoutSeconds": 3600 },
                { "label": "validate", "args": ["pnpm", "verify", "--all", "--keep-going"], "network": "none", "timeoutSeconds": 21600, "passLine": "[verify] summary" },
            ],
        }),
    )
    .await;
    let run_id = started["run"]["id"].clone();
    let run = loop {
        let waited = ok(
            &host,
            "run-wait",
            json!({ "id": run_id, "timeoutMs": 20_000 }),
        )
        .await;
        if waited["waitExpired"] == false {
            break waited["run"].clone();
        }
    };
    if let (Ok(to), Some(from)) = (
        std::env::var("LOAM_OS_VALIDATE_LOG"),
        run["log"]["location"]["path"].as_str(),
    ) {
        std::fs::copy(from, &to).unwrap();
        eprintln!("log copied to {to}");
    }
    for step in run["steps"].as_array().unwrap() {
        eprintln!(
            "{}: code {} in {} ms, connections {}",
            step["label"], step["code"], step["durationMs"], step["connections"]
        );
    }
    eprintln!(
        "run: state {} fault {} failed {} reason {}",
        run["state"], run["fault"], run["failed"], run["reason"]
    );
    let destroyed = ok(&host, "machine-destroy", json!({ "id": id, "force": true })).await;
    eprintln!("destroyed: {}", destroyed["removed"]);
    drop(dir);
    assert_eq!(run["state"], "passed", "{run:#}");
}

/// The step wrapper on a real runtime (#3262): a step's code is kept in the machine and read
/// back after a stop from outside and while the container is stopped, and a step's own attempts
/// to write a code, for itself or for a later step, fail. Run it by hand where Docker answers,
/// naming an image that carries the wrapper (the session image, or a small one with its last
/// section):
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> cargo test --test it real_kept_exits -- --ignored --nocapture
/// ```
#[test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE with the step wrapper"]
fn real_kept_exits() {
    use loam_os_host::runtime::{
        CliRuntime, ContainerSpec, NODE, Runtime, STEP_EXITS, StepSpec, stop_container,
    };
    use std::collections::BTreeMap;
    use std::time::Duration;

    let image =
        std::env::var("LOAM_OS_TRIAL_IMAGE").expect("LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex>");
    let runtime = CliRuntime::new("docker", "docker", Duration::from_secs(60));
    let host = "h-0000000000003262";
    let name = format!("loam-os-kept-{}", std::process::id());
    runtime
        .create_container(&ContainerSpec {
            name: name.clone(),
            machine: "m-3262".to_owned(),
            host: host.to_owned(),
            image,
            cpus: 1.0,
            memory_gb: 1.0,
            mounts: Vec::new(),
            user: None,
            made_by: None,
        })
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let log = dir.path().join("steps.log");
    let step = |label: &str, line: &str| StepSpec {
        run: "r-3262".to_owned(),
        label: label.to_owned(),
        args: vec!["sh".to_owned(), "-c".to_owned(), line.to_owned()],
        env: BTreeMap::from([("NODE_OPTIONS".to_owned(), "--require=/nope.cjs".to_owned())]),
        workdir: None,
        timeout: Duration::from_secs(60),
    };
    let exits = format!("{STEP_EXITS}/r-3262");
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        // The step runs as the image's user, not root, with its own variables.
        let exit = runtime
            .run_step(
                &name,
                &step(
                    "whoami",
                    "test \"$(id -u)\" != 0 && test \"$NODE_OPTIONS\" = --require=/nope.cjs",
                ),
                &log,
            )
            .unwrap();
        assert_eq!(
            exit.code,
            Some(0),
            "{}",
            std::fs::read_to_string(&log).unwrap()
        );
        // A step holds no capability, and tries to write its own pass and a later step's, to
        // kill the wrapper (its parent, root's) and to become root, then fails.
        let forge = format!(
            "grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status && echo no-capabilities; \
             printf 'forge\\t0\\nlater\\t0\\n' >> {exits} && echo forged; \
             printf 'later\\t0\\n' > {exits}.later && mv {exits}.later {exits}; ls {STEP_EXITS}; \
             kill -9 $PPID || echo kill-refused; \
             {NODE} -e 'process.setuid(0)' || echo setuid-refused; exit 3"
        );
        let exit = runtime
            .run_step(&name, &step("forge", &forge), &log)
            .unwrap();
        assert_eq!(exit.code, Some(3));
        let text = std::fs::read_to_string(&log).unwrap();
        assert!(text.contains("Permission denied"), "{text}");
        assert!(!text.contains("forged"), "{text}");
        for refused in ["no-capabilities", "kill-refused", "setuid-refused"] {
            assert!(text.contains(refused), "{refused}: {text}");
        }
        let expected = BTreeMap::from([("forge".to_owned(), 3), ("whoami".to_owned(), 0)]);
        assert_eq!(runtime.kept_exits(&name, "r-3262").unwrap(), expected);
        assert!(runtime.kept_exits(&name, "r-other").unwrap().is_empty());
        // A stop from outside keeps them, and a stopped container answers them too.
        stop_container(&runtime, &name, host).unwrap();
        assert_eq!(runtime.kept_exits(&name, "r-3262").unwrap(), expected);
        let stopped = Command::new("docker")
            .args(["stop", "-t", "0", &name])
            .status()
            .unwrap();
        assert!(stopped.success());
        assert!(!runtime.running(&name).unwrap());
        assert_eq!(runtime.kept_exits(&name, "r-3262").unwrap(), expected);
    }));
    let _ = runtime.remove_container(&name, host);
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// A step a restarted host takes up again, on a real runtime (#4464): the host's `exec` of a step
/// is killed mid-step, as a host that stops takes its own with it; the step runs on, is found
/// with how long it has run and the proxy port it was told, gets a relay on that port, and is
/// followed to its real end with all its output and the code the wrapper kept. The step's tries
/// to write its own output or code, to kill its wrapper, and to stand in for its wrapper all fail.
/// Run it by hand where Docker answers, naming an image whose wrapper keeps steps' output (the
/// session image once rebuilt, or a small one with its last section):
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> cargo test --test it real_resumed_step -- --ignored --nocapture
/// ```
#[test]
#[ignore = "needs a real container runtime and LOAM_OS_TRIAL_IMAGE with the step wrapper's --wait"]
fn real_resumed_step() {
    use loam_os_host::network::{Proxy, TcpDialer};
    use loam_os_host::runtime::{
        CliRuntime, ContainerSpec, NODE, Runtime, STEP, STEP_EXITS, STEP_OUTPUTS,
    };
    use std::time::{Duration, Instant};

    let image =
        std::env::var("LOAM_OS_TRIAL_IMAGE").expect("LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex>");
    let runtime = CliRuntime::new("docker", "docker", Duration::from_secs(60));
    let host = "h-0000000000004464";
    let name = format!("loam-os-resumed-{}", std::process::id());
    runtime
        .create_container(&ContainerSpec {
            name: name.clone(),
            machine: "m-4464".to_owned(),
            host: host.to_owned(),
            image,
            cpus: 1.0,
            memory_gb: 1.0,
            mounts: Vec::new(),
            user: None,
            made_by: None,
        })
        .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let run = "r-4464";
        let output = format!("{STEP_OUTPUTS}/{run}/validate.log");
        let line = format!(
            "echo before; \
             echo forged > {output} || echo write-refused; \
             printf 'validate\\t0\\n' >> {STEP_EXITS}/{run} || echo code-refused; \
             kill -9 $PPID || echo kill-refused; \
             grep -q '^CapEff:[[:space:]]*0000000000000000$' /proc/self/status && echo no-capabilities; \
             ({NODE} {STEP} {run} validate agent 60000 / -- sleep 30 >/dev/null 2>&1 &); \
             sleep 4; echo after; exit 6"
        );
        // The host before starts the step as `run_step` does, its output to its own log.
        let before = std::fs::File::create(dir.path().join("before.log")).unwrap();
        let mut exec = Command::new("docker")
            .args([
                "exec",
                "--workdir",
                "/",
                "--user",
                "0:0",
                &name,
                NODE,
                STEP,
                run,
                "validate",
                "agent",
                "60000",
                "/home/agent",
                "HTTPS_PROXY=http://127.0.0.1:40100",
                "--",
                "sh",
                "-c",
                &line,
            ])
            .stdout(before)
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_millis(1500));
        // That host stops, its `exec` with it.
        exec.kill().unwrap();
        exec.wait().unwrap();
        // The step runs on, and the new host finds it.
        let running = runtime
            .step_running(&name, run, "validate")
            .unwrap()
            .expect("the step still runs");
        eprintln!("found: {running:?}");
        assert_eq!(running.proxy_port, Some(40_100));
        assert!(running.elapsed >= Duration::from_secs(1), "{running:?}");
        // Its network comes back on the port it was told.
        let proxy = Proxy::new(Arc::new(TcpDialer::default()));
        let tunnel = proxy
            .open_at(&runtime, &name, &[], 40_100)
            .expect("a relay on the step's port");
        assert_eq!(tunnel.port(), 40_100);
        // Followed to its real end, with what it wrote before the host stopped and after.
        let log = dir.path().join("after.log");
        let started = Instant::now();
        let exit = runtime
            .follow_step(
                &name,
                run,
                "validate",
                &log,
                Duration::from_secs(60).saturating_sub(running.elapsed),
            )
            .unwrap();
        eprintln!("followed for {:?}: {exit:?}", started.elapsed());
        drop(tunnel.close());
        assert_eq!(exit.code, Some(6));
        assert!(!exit.timed_out);
        // It ended with the wrapper, not with the stand-in the step left running for 30 s.
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
        let text = std::fs::read_to_string(&log).unwrap();
        eprintln!("{text}");
        assert!(text.starts_with("before\n"), "{text}");
        assert!(text.ends_with("after\n"), "{text}");
        for refused in [
            "write-refused",
            "code-refused",
            "kill-refused",
            "no-capabilities",
        ] {
            assert!(text.contains(refused), "{refused}: {text}");
        }
        assert!(!text.contains("forged"), "{text}");
        assert_eq!(
            runtime.kept_exits(&name, run).unwrap(),
            std::collections::BTreeMap::from([("validate".to_owned(), 6)])
        );
        // The host before had only the start of it.
        let had = std::fs::read_to_string(dir.path().join("before.log")).unwrap();
        assert!(!had.contains("after"), "{had}");
        // It has ended: nothing runs to take up, whatever the step left behind.
        assert_eq!(runtime.step_running(&name, run, "validate").unwrap(), None);
    }));
    let _ = runtime.remove_container(&name, host);
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

/// XFS reflink checkpoint create, clone and remove on a real Docker runtime (M2 step 2, #4874):
/// populates a machine's volumes with `agent`-owned files and a `0700`/`0600` private directory,
/// copies them into a checkpoint with `CliRuntime::create_checkpoint`, clones that checkpoint into
/// two independent machines with `CliRuntime::clone_checkpoint`, checks ownership, modes and
/// cross-machine isolation, and removes the checkpoint. Run by hand on an XFS-backed Docker host
/// (such as the lane host):
///
/// ```sh
/// LOAM_OS_TRIAL_IMAGE=loam-os-session@sha256:<hex> cargo test --test it real_checkpoint -- --ignored --nocapture
/// ```
#[test]
#[ignore = "needs a real Docker runtime on XFS (reflink) and LOAM_OS_TRIAL_IMAGE"]
fn real_checkpoint() {
    use loam_os_host::runtime::{
        CheckpointMount, CheckpointSpec, CliRuntime, CloneCheckpointSpec, ContainerSpec, Mount,
        Runtime, StepSpec,
    };
    use std::collections::BTreeMap;
    use std::time::{Duration, Instant};

    let image =
        std::env::var("LOAM_OS_TRIAL_IMAGE").expect("LOAM_OS_TRIAL_IMAGE=<name>@sha256:<hex>");
    let runtime = CliRuntime::new("docker", "docker", Duration::from_secs(60));
    let host = "h-0000000000004874";
    let pid = std::process::id();
    let src_machine = format!("m-cp-src-{pid}");
    let src_container = format!("loam-os-cp-src-{pid}");
    let cp_id = format!("c-real-{pid}");
    let m1_id = format!("m-cp-a-{pid}");
    let m1_container = format!("loam-os-cp-a-{pid}");
    let m2_id = format!("m-cp-b-{pid}");
    let m2_container = format!("loam-os-cp-b-{pid}");

    let mount_names = ["work", "build", "downloads"];
    let vol_names = |prefix: &str| -> Vec<(String, String)> {
        mount_names
            .iter()
            .map(|m| ((*m).to_owned(), format!("loam-os-{prefix}-{pid}-{m}")))
            .collect()
    };
    let src_vols = vol_names("src");
    let cp_vols = vol_names("cp");
    let m1_vols = vol_names("cpa");
    let m2_vols = vol_names("cpb");

    let run_sh = |container: &str, label: &str, cmd: &str, log: &Path| {
        let exit = runtime
            .run_step(
                container,
                &StepSpec {
                    run: format!("r-cp-{pid}"),
                    label: label.to_owned(),
                    args: vec!["bash".to_owned(), "-ec".to_owned(), cmd.to_owned()],
                    env: BTreeMap::new(),
                    workdir: Some("/loam/work".to_owned()),
                    timeout: Duration::from_secs(60),
                },
                log,
            )
            .unwrap();
        assert_eq!(
            exit.code,
            Some(0),
            "{label}: {}",
            std::fs::read_to_string(log).unwrap_or_default()
        );
    };

    let dir = tempfile::tempdir().unwrap();
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        for (_, v) in &src_vols {
            runtime.create_volume(v, &src_machine, host, None).unwrap();
        }
        let mounts_for = |vols: &[(String, String)]| -> Vec<Mount> {
            vols.iter()
                .map(|(m, v)| Mount {
                    volume: v.clone(),
                    target: format!("/loam/{m}"),
                })
                .collect()
        };
        runtime
            .create_container(&ContainerSpec {
                name: src_container.clone(),
                machine: src_machine.clone(),
                host: host.to_owned(),
                image: image.clone(),
                cpus: 1.0,
                memory_gb: 1.0,
                mounts: mounts_for(&src_vols),
                user: None,
                made_by: None,
            })
            .unwrap();
        run_sh(
            &src_container,
            "seed",
            "mkdir -m 0700 /loam/work/private && \
             printf 'secret-data\\n' > /loam/work/private/token && \
             chmod 0600 /loam/work/private/token && \
             printf 'built\\n' > /loam/build/artifact && \
             printf 'cached\\n' > /loam/downloads/pkg && \
             id -u > /loam/work/owner-uid",
            &dir.path().join("seed.log"),
        );
        runtime.remove_container(&src_container, host).unwrap();

        let started = Instant::now();
        let created = runtime
            .create_checkpoint(&CheckpointSpec {
                checkpoint: cp_id.clone(),
                host: host.to_owned(),
                made_by: Some(format!("d-cp-{pid}")),
                image: image.clone(),
                mounts: src_vols
                    .iter()
                    .zip(&cp_vols)
                    .map(|((m, src), (_, dst))| CheckpointMount {
                        mount: m.clone(),
                        source: src.clone(),
                        target: dst.clone(),
                    })
                    .collect(),
            })
            .unwrap();
        eprintln!(
            "create_checkpoint in {:?}: digest={} size_bytes={}",
            started.elapsed(),
            created.digest,
            created.size_bytes
        );
        assert!(created.digest.starts_with("sha256:"), "{created:?}");
        assert_eq!(created.digest.len(), 7 + 64);
        assert!(created.size_bytes > 0, "{created:?}");

        for (mid, mvols) in [(&m1_id, &m1_vols), (&m2_id, &m2_vols)] {
            let t = Instant::now();
            runtime
                .clone_checkpoint(&CloneCheckpointSpec {
                    machine: mid.clone(),
                    host: host.to_owned(),
                    made_by: None,
                    image: image.clone(),
                    mounts: cp_vols
                        .iter()
                        .zip(mvols)
                        .map(|((m, src), (_, dst))| CheckpointMount {
                            mount: m.clone(),
                            source: src.clone(),
                            target: dst.clone(),
                        })
                        .collect(),
                })
                .unwrap();
            eprintln!("clone_checkpoint into {mid} in {:?}", t.elapsed());
        }

        for (cname, mid, mvols) in [
            (&m1_container, &m1_id, &m1_vols),
            (&m2_container, &m2_id, &m2_vols),
        ] {
            runtime
                .create_container(&ContainerSpec {
                    name: cname.clone(),
                    machine: mid.clone(),
                    host: host.to_owned(),
                    image: image.clone(),
                    cpus: 1.0,
                    memory_gb: 1.0,
                    mounts: mounts_for(mvols),
                    user: None,
                    made_by: None,
                })
                .unwrap();
        }

        // Verify ownership, 0700/0600 modes, and writability on m1, then mutate m1.
        run_sh(
            &m1_container,
            "verify-m1",
            "uid=$(cat /loam/work/owner-uid) && \
             test \"$(id -u)\" = \"$uid\" && \
             test \"$(stat -c '%u %a' /loam/work/private)\" = \"$uid 700\" && \
             test \"$(stat -c '%u %a' /loam/work/private/token)\" = \"$uid 600\" && \
             test \"$(cat /loam/work/private/token)\" = 'secret-data' && \
             test \"$(cat /loam/build/artifact)\" = 'built' && \
             test \"$(cat /loam/downloads/pkg)\" = 'cached' && \
             printf 'm1-only\\n' > /loam/work/m1-marker && \
             printf 'mutated\\n' > /loam/work/private/token",
            &dir.path().join("m1.log"),
        );

        // Verify m2 is completely isolated from m1's mutations and kept ownership/modes.
        run_sh(
            &m2_container,
            "verify-m2",
            "uid=$(cat /loam/work/owner-uid) && \
             test \"$(stat -c '%u %a' /loam/work/private)\" = \"$uid 700\" && \
             test \"$(stat -c '%u %a' /loam/work/private/token)\" = \"$uid 600\" && \
             test \"$(cat /loam/work/private/token)\" = 'secret-data' && \
             test ! -e /loam/work/m1-marker",
            &dir.path().join("m2.log"),
        );

        let cp_vol_list: Vec<String> = cp_vols.iter().map(|(_, v)| v.clone()).collect();
        runtime.remove_checkpoint(&cp_vol_list, host).unwrap();
    }));

    for c in [&src_container, &m1_container, &m2_container] {
        let _ = runtime.remove_container(c, host);
    }
    for vols in [&src_vols, &cp_vols, &m1_vols, &m2_vols] {
        for (_, v) in vols {
            let _ = runtime.remove_volume(v, host);
        }
    }
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}
