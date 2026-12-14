//! The network (M1 step 6, #2918): each step's connections go through the host's own proxy, which
//! allows a `CONNECT` to port 443 of a host its policy names and refuses and counts everything
//! else; the host adds the proxy and, under a policy that allows nothing, `UV_OFFLINE=1`; a step
//! that failed while an allowed host could not be reached is the network's fault. The fake relay
//! speaks the relay's frames, and one test drives the image's own `relay.mjs` with Node.
use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::process::{Command, Stdio};
use std::sync::Arc;

use afd::CommandResult;
use loam_os_host::network::{Proxy, UNREADABLE};
use loam_os_host::runtime::{RelayIo, container_name};
use serde_json::{Value, json};

use crate::support::call_as;
use crate::support::fakes::StepScript;
use crate::support::fixture::{self, Seeded};
use crate::support::held_cleanup::{
    LetGo, start_waits_for_the_held_stop, stopped_with_its_cleanup_held,
};
use crate::support::network::{FakeDialer, RELAY_PORT, connect};

const HEAD: &str = "3f9a2c4e5b6d7081928374a5b6c7d8e9f0a1b2c3";

fn seeded() -> Seeded {
    fixture::seed(&fixture::load("fixtures/host.json", None))
}

async fn call(host: &umbel::Host, name: &str, input: Value) -> CommandResult<Value> {
    call_as(host, "network", name, input).await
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

fn step(label: &str, network: &str) -> Value {
    json!({ "label": label, "args": ["pnpm", label], "network": network, "timeoutSeconds": 600 })
}

/// Play `scripts` in the machine `id`, run `steps` there and wait for the run's end.
async fn run(seeded: &Seeded, id: &str, scripts: Vec<StepScript>, steps: Value) -> Value {
    seeded.runtime.script(&container_name(id), scripts);
    let started = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": id, "head": HEAD, "steps": steps }),
    )
    .await;
    seeded.runtime.release_steps();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": started["run"]["id"], "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(waited["waitExpired"], false, "{waited}");
    waited["run"].clone()
}

fn reaching(requests: &[String], code: i32) -> StepScript {
    StepScript {
        code: Some(code),
        requests: requests.to_vec(),
        ..StepScript::default()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn each_step_reaches_only_what_its_policy_allows_and_both_are_counted() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/reach").await;
    let tries = [
        connect("registry.npmjs.org", 443),
        connect("registry.npmjs.org", 443),
        connect("collector.example.net", 443),
    ];
    let run = run(
        &seeded,
        &id,
        vec![reaching(&tries, 0), reaching(&tries, 0)],
        json!([step("install", "registries"), step("validate", "none")]),
    )
    .await;
    assert_eq!(run["state"], "passed", "{run:#}");
    let install = &run["steps"][0]["connections"];
    assert_eq!(install["allowed"], 2, "{install}");
    assert_eq!(
        install["refused"],
        json!([{ "host": "collector.example.net", "port": 443, "count": 1 }])
    );
    assert_eq!(install["refusedTotal"], 1);
    // The same tries under `none`: nothing is allowed, and nothing is dialed for them.
    let validate = &run["steps"][1]["connections"];
    assert_eq!(validate["allowed"], 0, "{validate}");
    assert_eq!(
        validate["refused"],
        json!([
            { "host": "registry.npmjs.org", "port": 443, "count": 2 },
            { "host": "collector.example.net", "port": 443, "count": 1 },
        ])
    );
    assert_eq!(validate["refusedTotal"], 3);
    assert_eq!(
        seeded.dialer.dialed(),
        [
            ("registry.npmjs.org".to_owned(), 443),
            ("registry.npmjs.org".to_owned(), 443)
        ]
    );
    let statuses: Vec<Option<u16>> = seeded
        .runtime
        .answers()
        .into_iter()
        .map(|(_, _, status)| status)
        .collect();
    assert_eq!(
        statuses,
        [
            Some(200),
            Some(200),
            Some(403),
            Some(403),
            Some(403),
            Some(403)
        ]
    );
    // Each step's relay ended with it.
    assert_eq!(seeded.runtime.relays_running(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_host_adds_its_proxy_and_offline_and_records_both_over_the_callers() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/env").await;
    let mut install = step("install", "registries");
    let mut validate = step("validate", "none");
    // A caller cannot point a step elsewhere, or put a step under `none` online.
    install["env"] = json!({ "HTTPS_PROXY": "http://elsewhere.example:3128", "CI": "1" });
    validate["env"] = json!({ "UV_OFFLINE": "0", "http_proxy": "http://elsewhere.example:3128" });
    let run = run(&seeded, &id, Vec::new(), json!([install, validate])).await;
    assert_eq!(run["state"], "passed", "{run:#}");
    let proxy = format!("http://127.0.0.1:{RELAY_PORT}");
    let envs: BTreeMap<String, BTreeMap<String, String>> = seeded
        .runtime
        .envs()
        .into_iter()
        .map(|(_, label, env)| (label, env))
        .collect();
    assert_eq!(envs["install"]["HTTPS_PROXY"], proxy);
    assert_eq!(envs["install"]["CI"], "1");
    assert!(!envs["install"].contains_key("UV_OFFLINE"));
    assert_eq!(envs["validate"]["UV_OFFLINE"], "1");
    assert_eq!(envs["validate"]["http_proxy"], proxy);
    assert_eq!(envs["validate"]["NO_PROXY"], "localhost,127.0.0.1,::1");
    // The run says what the host added, apart from what the caller gave.
    let added = &run["steps"][1]["hostEnv"];
    assert_eq!(added["UV_OFFLINE"], "1", "{run:#}");
    assert_eq!(added["HTTPS_PROXY"], json!(proxy));
    assert_eq!(run["steps"][1]["env"]["UV_OFFLINE"], "0");
    assert!(run["steps"][0]["hostEnv"].get("UV_OFFLINE").is_none());
    let got = ok(&seeded.host, "run-get", json!({ "id": run["id"] })).await;
    assert_eq!(got["run"]["steps"][1]["hostEnv"], *added);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_address_another_port_or_method_and_a_name_beneath_are_refused_unreached() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/bypass").await;
    let tries: Vec<String> = [
        connect("1.1.1.1", 443),
        "CONNECT [2606:4700::1111]:443 HTTP/1.1\r\n\r\n".to_owned(),
        connect("registry.npmjs.org", 22),
        connect("registry.npmjs.org", 80),
        connect("evil.registry.npmjs.org", 443),
        "GET http://registry.npmjs.org/ HTTP/1.1\r\nHost: registry.npmjs.org\r\n\r\n".to_owned(),
        "not a request\r\n\r\n".to_owned(),
        connect("Registry.NPMJS.org.", 443),
    ]
    .into_iter()
    .collect();
    let run = run(
        &seeded,
        &id,
        vec![reaching(&tries, 0)],
        json!([step("install", "registries")]),
    )
    .await;
    let connections = &run["steps"][0]["connections"];
    assert_eq!(connections["allowed"], 1, "{connections}");
    assert_eq!(connections["refusedTotal"], 7);
    let refused: Vec<(String, u64)> = connections["refused"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| {
            (
                entry["host"].as_str().unwrap().to_owned(),
                entry["port"].as_u64().unwrap(),
            )
        })
        .collect();
    for expected in [
        ("1.1.1.1", 443),
        ("2606:4700::1111", 443),
        ("registry.npmjs.org", 22),
        ("registry.npmjs.org", 80),
        ("evil.registry.npmjs.org", 443),
        (UNREADABLE, 0),
    ] {
        assert!(
            refused.contains(&(expected.0.to_owned(), expected.1)),
            "{expected:?} in {refused:?}"
        );
    }
    // Only the one allowed name was dialed, as the policy spells it.
    assert_eq!(
        seeded.dialer.dialed(),
        [("registry.npmjs.org".to_owned(), 443)]
    );
    let statuses: Vec<Option<u16>> = seeded
        .runtime
        .answers()
        .into_iter()
        .map(|(_, _, status)| status)
        .collect();
    assert_eq!(
        statuses,
        [
            Some(403),
            Some(403),
            Some(403),
            Some(403),
            Some(403),
            Some(405),
            Some(400),
            Some(200)
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_step_that_failed_while_an_allowed_host_was_unreachable_is_the_networks() {
    let seeded = seeded();
    seeded.dialer.cannot_reach("index.crates.io");
    let id = machine(&seeded, "fix/offline").await;
    let unreachable = [connect("index.crates.io", 443)];
    let failed = run(
        &seeded,
        &id,
        vec![reaching(&unreachable, 101)],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(failed["state"], "failed", "{failed:#}");
    assert_eq!(failed["fault"], "network");
    assert!(
        failed["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("index.crates.io:443")),
        "{failed:#}"
    );
    assert_eq!(
        failed["steps"][0]["connections"]["unreachable"],
        json!([{ "host": "index.crates.io", "port": 443, "count": 1 }])
    );
    // The same host out of reach in a step that passed is no fault; refused hosts alone in one
    // that failed are the branch's.
    let passed = run(
        &seeded,
        &id,
        vec![reaching(&unreachable, 0)],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(passed["state"], "passed", "{passed:#}");
    assert!(passed.get("fault").is_none());
    let refused = run(
        &seeded,
        &id,
        vec![reaching(&[connect("collector.example.net", 443)], 1)],
        json!([step("validate", "none")]),
    )
    .await;
    assert_eq!(refused["state"], "failed", "{refused:#}");
    assert_eq!(refused["fault"], "branch");
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_a_step_left_running_goes_on_into_the_next() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/linger").await;
    let container = container_name(&id);
    let run = run(
        &seeded,
        &id,
        Vec::new(),
        json!([
            step("validate", "none"),
            step("install", "registries"),
            step("lint", "none")
        ]),
    )
    .await;
    assert_eq!(run["state"], "passed", "{run:#}");
    // Stopped from outside before each step after the first, and once at the run's end; never
    // before the first, which follows the checkout.
    let stops = seeded
        .runtime
        .stopped()
        .iter()
        .filter(|stopped| **stopped == container)
        .count();
    assert_eq!(stops, 3);
    let order: Vec<String> = seeded
        .runtime
        .ran()
        .into_iter()
        .map(|(_, label, _)| label)
        .collect();
    assert_eq!(order, ["validate", "install", "lint"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_step_whose_relay_ended_under_it_is_the_hosts() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/lost").await;
    let lost = StepScript {
        code: Some(1),
        ends_relay: true,
        ..StepScript::default()
    };
    let run = run(
        &seeded,
        &id,
        vec![lost],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run:#}");
    assert_eq!(run["fault"], "host");
    assert!(
        run["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("lost its network")),
        "{run:#}"
    );
    // A step that passed with its relay gone is no one's fault.
    let passed = StepScript {
        code: Some(0),
        ends_relay: true,
        ..StepScript::default()
    };
    let run = self::run(
        &seeded,
        &id,
        vec![passed],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(run["state"], "passed", "{run:#}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_relay_that_ended_while_reader_waits_on_a_full_queue_is_the_hosts() {
    let seeded = seeded();
    let id = machine(&seeded, "fix/stalled-relay").await;
    let container = container_name(&id);
    let dialer = Arc::clone(&seeded.dialer);
    seeded
        .runtime
        .on_relay_stop(Arc::new(move || dialer.release_dials()));
    let dialer_wait_1 = Arc::clone(&seeded.dialer);
    seeded
        .runtime
        .on_relay_stall_wait(Arc::new(move || dialer_wait_1.wait_for_dials(1)));

    // Carrier stays alive on undrained output (`ends_relay: false`), reader blocks on full queue,
    // and the container's process listing has no relay -> host fault (#3374).
    seeded.dialer.hold_dials();
    let stalled_dead = StepScript {
        code: Some(1),
        stall_relay: Some(connect("registry.npmjs.org", 443)),
        ..StepScript::default()
    };
    let run = run(
        &seeded,
        &id,
        vec![stalled_dead],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run:#}");
    assert_eq!(run["fault"], "host", "{run:#}");
    assert!(
        run["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("lost its network")
                && reason.contains("waited on a full connection")),
        "{run:#}"
    );

    // Control: the same stalled queue, but the relay process is still running in the machine ->
    // not lost, blamed on the branch.
    seeded.runtime.set_processes(
        &container,
        vec![loam_os_host::runtime::Process {
            pid: 77,
            command: format!(
                "{} {}",
                loam_os_host::runtime::NODE,
                loam_os_host::runtime::RELAY
            ),
            cpu_percent: 0.1,
            memory_bytes: 1024,
            elapsed_seconds: Some(1),
        }],
    );
    let dialer_wait_2 = Arc::clone(&seeded.dialer);
    seeded
        .runtime
        .on_relay_stall_wait(Arc::new(move || dialer_wait_2.wait_for_dials(2)));
    seeded.dialer.hold_dials();
    let stalled_alive = StepScript {
        code: Some(1),
        stall_relay: Some(connect("registry.npmjs.org", 443)),
        ..StepScript::default()
    };
    let run = self::run(
        &seeded,
        &id,
        vec![stalled_alive],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run:#}");
    assert_eq!(run["fault"], "branch", "{run:#}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_container_another_client_made_at_the_name_never_answers_for_the_relay() {
    // The reader stalls; while the step runs, another client removes the machine's container and
    // makes its own at the name, with a relay of its own running. The probe asks by the id the
    // checkout verified, so the new container's listing never vouches for this run's relay.
    let seeded = seeded();
    let id = machine(&seeded, "fix/replaced-relay").await;
    let container = container_name(&id);
    let dialer = Arc::clone(&seeded.dialer);
    seeded
        .runtime
        .on_relay_stop(Arc::new(move || dialer.release_dials()));
    let (runtime, dialer, name) = (
        Arc::clone(&seeded.runtime),
        Arc::clone(&seeded.dialer),
        container.clone(),
    );
    seeded.runtime.on_relay_stall_wait(Arc::new(move || {
        dialer.wait_for_dials(1);
        runtime.hold_unrelated_container(&name);
        runtime.set_processes(
            &name,
            vec![loam_os_host::runtime::Process {
                pid: 77,
                command: format!(
                    "{} {}",
                    loam_os_host::runtime::NODE,
                    loam_os_host::runtime::RELAY
                ),
                cpu_percent: 0.1,
                memory_bytes: 1024,
                elapsed_seconds: Some(1),
            }],
        );
    }));
    seeded.dialer.hold_dials();
    let stalled = StepScript {
        code: Some(1),
        stall_relay: Some(connect("registry.npmjs.org", 443)),
        ..StepScript::default()
    };
    let run = run(
        &seeded,
        &id,
        vec![stalled],
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run:#}");
    assert_eq!(run["fault"], "host", "{run:#}");
    assert!(
        run["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("could not be checked")),
        "{run:#}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_step_given_no_relay_is_not_run_and_is_the_hosts() {
    let seeded = seeded();
    seeded.runtime.fail_relays(Some("exec failed"));
    let id = machine(&seeded, "fix/relay").await;
    let run = run(
        &seeded,
        &id,
        Vec::new(),
        json!([step("install", "registries")]),
    )
    .await;
    assert_eq!(run["state"], "failed", "{run:#}");
    assert_eq!(run["fault"], "host");
    assert_eq!(run["failed"], "install");
    assert!(
        run["reason"]
            .as_str()
            .is_some_and(|reason| reason.contains("no network")),
        "{run:#}"
    );
    assert!(seeded.runtime.ran().is_empty());
}

/// The image's own relay, run by Node, with the host's proxy on its standard input and output:
/// the frames both sides speak, a connection carried both ways, and a refusal.
#[test]
fn the_images_relay_carries_a_connection_to_the_proxy_and_back() {
    struct KillOnDrop(Option<std::process::Child>);
    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            if let Some(mut child) = self.0.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    let relay = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("image/relay.mjs");
    let mut child = KillOnDrop(Some(
        Command::new("node")
            .arg(&relay)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("node, to run image/relay.mjs"),
    ));
    let spawned = child.0.as_mut().unwrap();
    let io = RelayIo {
        from_machine: Box::new(spawned.stdout.take().unwrap()),
        to_machine: Box::new(spawned.stdin.take().unwrap()),
        stop: Box::new(|| {}),
        ended: Box::new(|| None),
    };
    // An allowed host the dialer reaches is an echo server, so bytes come back through it.
    let echo = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let echo_at = echo.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in echo.incoming().flatten() {
            std::thread::spawn(move || {
                let mut reading = stream.try_clone().unwrap();
                let _ = std::io::copy(&mut reading, &mut &stream);
            });
        }
    });
    struct Echo(std::net::SocketAddr);
    impl loam_os_host::network::Dialer for Echo {
        fn dial(&self, host: &str, _port: u16) -> std::io::Result<TcpStream> {
            assert_eq!(host, "registry.npmjs.org");
            TcpStream::connect(self.0)
        }
    }
    // A loaded Windows CI runner timed out past 30 s while starting Node for this test (#5122);
    // neither `relay.mjs` nor `read_frame` can drop the announcement, so give this fixture
    // headroom without weakening `Proxy::attach`'s 30 s production default.
    let proxy = Proxy::new(Arc::new(Echo(echo_at)));
    let tunnel = proxy
        .attach_within(
            io,
            &["registry.npmjs.org".to_owned()],
            std::time::Duration::from_secs(120),
        )
        .unwrap_or_else(|error| {
            let exited = child.0.as_mut().and_then(|c| c.try_wait().ok().flatten());
            panic!("{error} (relay exit status: {exited:?})");
        });
    let port = tunnel.port();

    let mut allowed = TcpStream::connect(("127.0.0.1", port)).unwrap();
    allowed
        .set_read_timeout(Some(std::time::Duration::from_secs(10)))
        .unwrap();
    allowed
        .write_all(connect("registry.npmjs.org", 443).as_bytes())
        .unwrap();
    let mut answer = [0_u8; 39];
    allowed.read_exact(&mut answer).unwrap();
    assert_eq!(&answer[..], b"HTTP/1.1 200 Connection Established\r\n\r\n");
    let big = vec![b'x'; 100_000];
    allowed.write_all(&big).unwrap();
    let mut back = vec![0_u8; big.len()];
    allowed.read_exact(&mut back).unwrap();
    assert_eq!(back, big);

    let mut refused = TcpStream::connect(("127.0.0.1", port)).unwrap();
    refused
        .set_read_timeout(Some(std::time::Duration::from_secs(10)))
        .unwrap();
    refused
        .write_all(connect("collector.example.net", 443).as_bytes())
        .unwrap();
    let mut text = String::new();
    let _ = refused.read_to_string(&mut text);
    assert!(text.starts_with("HTTP/1.1 403"), "{text}");

    let connections = tunnel.close().connections;
    assert_eq!(connections.allowed, 1);
    assert_eq!(connections.refused_total, 1);
    // Its standard input closed, the relay ends by itself.
    let status = child.0.take().unwrap().wait().unwrap();
    assert!(status.success(), "{status}");
}

/// The image carries the C++ build's FetchContent dependencies at the URLs and hashes
/// `packages/cpp/cmake/AfdDependencies.cmake` pins, and the relay where the runtime starts it,
/// so a change to either file without the other fails here (the plan's step 6).
#[test]
fn the_image_carries_every_cpp_dependency_and_the_relay_where_the_host_runs_it() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let containerfile = std::fs::read_to_string(root.join("image/Containerfile")).unwrap();
    let pins = std::fs::read_to_string(root.join("../../packages/cpp/cmake/AfdDependencies.cmake"))
        .unwrap();
    let mut pinned = Vec::new();
    let mut url = None;
    for line in pins.lines().map(str::trim) {
        if line.starts_with("https://") {
            url = Some(line.trim_end_matches(')').to_owned());
        } else if let Some(hash) = line.strip_prefix("URL_HASH SHA256=") {
            pinned.push((url.take().unwrap(), hash.to_owned()));
        }
    }
    assert_eq!(pinned.len(), 2, "{pinned:?}");
    for (url, hash) in &pinned {
        assert!(containerfile.contains(&format!("={url}")), "{url}");
        assert!(containerfile.contains(&format!("={hash}")), "{hash}");
    }
    assert!(containerfile.contains("ENV AFD_DEPENDENCY_CACHE=/opt/afd-dependencies"));
    assert!(containerfile.contains(&format!("COPY relay.mjs {}", loam_os_host::runtime::RELAY)));
    // The frames the relay speaks are the host's.
    let relay = std::fs::read_to_string(root.join("image/relay.mjs")).unwrap();
    assert!(relay.contains(&format!(
        "const MAX_PAYLOAD = {} * 1024;",
        loam_os_host::network::MAX_PAYLOAD / 1024
    )));
    assert!(relay.contains(&format!(
        "const HEADER = {};",
        loam_os_host::network::HEADER
    )));
}

/// The image carries `ort-sys`'s prebuilt ONNX Runtime static library matching the version
/// `endpoints/umbel/Cargo.lock` pins, with its license notices under `ORT_CACHE_DIR`, so
/// `umbel-embed --features onnx` builds offline without reaching `cdn.pyke.io` (#4900).
#[test]
fn the_image_carries_ort_sys_binaries_matching_umbels_lockfile() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let containerfile = std::fs::read_to_string(root.join("image/Containerfile")).unwrap();
    let lock = std::fs::read_to_string(root.join("../umbel/Cargo.lock")).unwrap();
    let mut version = None;
    let mut in_ort_sys = false;
    for line in lock.lines().map(str::trim) {
        if line == "[[package]]" {
            in_ort_sys = false;
        } else if line == r#"name = "ort-sys""# {
            in_ort_sys = true;
        } else if in_ort_sys && let Some(rest) = line.strip_prefix("version = \"") {
            version = Some(rest.trim_end_matches('"').to_owned());
            break;
        }
    }
    let version = version.expect("ort-sys pinned in endpoints/umbel/Cargo.lock");
    let args: BTreeMap<&str, &str> = containerfile
        .lines()
        .filter_map(|line| line.trim().strip_prefix("ARG "))
        .filter_map(|rest| rest.split_once('='))
        .collect();
    let is_sha256 = |s: &str| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    assert_eq!(
        args.get("ORT_SYS_VERSION").copied(),
        Some(version.as_str()),
        "Containerfile ORT_SYS_VERSION must match endpoints/umbel/Cargo.lock ({version}); \
         update ORT_URL_* and ORT_SHA256_* from ort-sys's build/download/dist.tsv"
    );
    let url_amd64 = args.get("ORT_URL_AMD64").copied().expect("ORT_URL_AMD64");
    let url_arm64 = args.get("ORT_URL_ARM64").copied().expect("ORT_URL_ARM64");
    let sha_amd64 = args
        .get("ORT_SHA256_AMD64")
        .copied()
        .expect("ORT_SHA256_AMD64");
    let sha_arm64 = args
        .get("ORT_SHA256_ARM64")
        .copied()
        .expect("ORT_SHA256_ARM64");
    assert!(
        url_amd64.starts_with("https://cdn.pyke.io/")
            && url_amd64.ends_with("/x86_64-unknown-linux-gnu.tar.lzma2"),
        "ORT_URL_AMD64 must point at the x86_64 Linux archive: {url_amd64}"
    );
    assert!(
        url_arm64.starts_with("https://cdn.pyke.io/")
            && url_arm64.ends_with("/aarch64-unknown-linux-gnu.tar.lzma2"),
        "ORT_URL_ARM64 must point at the aarch64 Linux archive: {url_arm64}"
    );
    assert!(is_sha256(sha_amd64), "bad ORT_SHA256_AMD64: {sha_amd64}");
    assert!(is_sha256(sha_arm64), "bad ORT_SHA256_ARM64: {sha_arm64}");
    assert_ne!(sha_amd64, sha_arm64, "amd64 and arm64 hashes must differ");
    let ort_tag = url_amd64
        .split("/ms@")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .expect("ms@<version> in ORT_URL_AMD64");
    assert!(
        url_arm64.contains(&format!("/ms@{ort_tag}/")),
        "ORT_URL_ARM64 version must match ORT_URL_AMD64 ({ort_tag})"
    );
    assert!(containerfile.contains("ENV ORT_CACHE_DIR=/opt/ort-cache"));
}

/// ONNX Runtime's MIT license requires distributing its copyright and third-party notices
/// alongside `libonnxruntime.a` in the session image (#4900).
#[test]
fn the_image_carries_ort_sys_license_and_third_party_notices() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let containerfile = std::fs::read_to_string(root.join("image/Containerfile")).unwrap();
    let args: BTreeMap<&str, &str> = containerfile
        .lines()
        .filter_map(|line| line.trim().strip_prefix("ARG "))
        .filter_map(|rest| rest.split_once('='))
        .collect();
    let is_sha256 = |s: &str| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    let url_amd64 = args.get("ORT_URL_AMD64").copied().expect("ORT_URL_AMD64");
    let ort_tag = url_amd64
        .split("/ms@")
        .nth(1)
        .and_then(|rest| rest.split('/').next())
        .expect("ms@<version> in ORT_URL_AMD64");
    assert_eq!(
        args.get("ORT_LICENSE_URL").copied(),
        Some(
            format!("https://raw.githubusercontent.com/microsoft/onnxruntime/v{ort_tag}/LICENSE")
                .as_str()
        )
    );
    assert_eq!(
        args.get("ORT_NOTICES_URL").copied(),
        Some(
            format!(
                "https://raw.githubusercontent.com/microsoft/onnxruntime/v{ort_tag}/ThirdPartyNotices.txt"
            )
            .as_str()
        )
    );
    assert!(is_sha256(
        args.get("ORT_LICENSE_SHA256")
            .copied()
            .expect("ORT_LICENSE_SHA256")
    ));
    assert!(is_sha256(
        args.get("ORT_NOTICES_SHA256")
            .copied()
            .expect("ORT_NOTICES_SHA256")
    ));
    assert!(containerfile.contains("/opt/ort-cache/licenses"));
}

#[test]
fn the_dialer_of_a_test_reaches_only_its_own_listener() {
    // A guard on the harness itself: a seeded host never dials out of the test.
    let dialer = FakeDialer::new();
    dialer.cannot_reach("pypi.org");
    use loam_os_host::network::Dialer;
    assert!(dialer.dial("pypi.org", 443).is_err());
    let stream = dialer.dial("registry.npmjs.org", 443).unwrap();
    assert!(stream.peer_addr().unwrap().ip().is_loopback());
}

#[tokio::test(flavor = "multi_thread")]
async fn two_machines_of_one_repository_cannot_run_under_different_policies_at_once() {
    // Seed a workspace with two repositories so we test both same-repo and cross-repo concurrency.
    let mut fx = fixture::load("fixtures/host.json", None);
    let mut other = fx["repositories"][0].clone();
    other["name"] = json!("other-repo");
    fx["repositories"].as_array_mut().unwrap().push(other);
    fx["capacity"]["machines"]["max"] = json!(4);
    let seeded = fixture::seed(&fx);
    seeded.source.commit("other-repo", HEAD);

    let m1 = machine(&seeded, "fix/a").await;
    let m2 = machine(&seeded, "fix/b").await;
    let m_other = ok(
        &seeded.host,
        "machine-create",
        json!({ "repository": "other-repo", "for": "fix/c" }),
    )
    .await["machine"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Hold steps so m1's run stays active while we try to start runs on m2 and m_other.
    seeded.runtime.hold_steps();
    let started = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m1, "head": HEAD, "steps": [step("install", "registries")] }),
    )
    .await;
    let r1 = started["run"]["id"].as_str().unwrap().to_owned();

    // Same repository, narrower policy (`none`) -> refused with retryable POLICY_CONFLICT.
    let conflict = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert!(!conflict.success, "{conflict:?}");
    let err = conflict.error.unwrap();
    assert_eq!(err.code, "POLICY_CONFLICT");
    assert_eq!(err.retryable, Some(true));
    assert_eq!(err.details.as_ref().unwrap()["repository"], "example-repo");
    assert_eq!(err.details.as_ref().unwrap()["runs"], json!([r1]));

    // Same repository, multi-step `[registries, none]` -> also refused (steps could overlap across policies).
    let multi = call(
        &seeded.host,
        "run-start",
        json!({
            "machine": m2,
            "head": HEAD,
            "steps": [step("install", "registries"), step("validate", "none")],
        }),
    )
    .await;
    assert!(!multi.success, "{multi:?}");
    assert_eq!(multi.error.unwrap().code, "POLICY_CONFLICT");

    // Different repository (`other-repo`, separate `downloads` volume) under `none` -> allowed!
    let other_run = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m_other, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(other_run["run"]["state"], "running");

    // Same repository, identical policy (`registries`) -> allowed!
    let same_policy = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("install", "registries")] }),
    )
    .await;
    assert_eq!(same_policy["run"]["state"], "running");

    // Once all active runs finish, m2 can run under `none`.
    seeded.runtime.release_steps();
    for id in [
        r1.as_str(),
        same_policy["run"]["id"].as_str().unwrap(),
        other_run["run"]["id"].as_str().unwrap(),
    ] {
        let waited = ok(
            &seeded.host,
            "run-wait",
            json!({ "id": id, "timeoutMs": 10_000 }),
        )
        .await;
        assert_eq!(waited["waitExpired"], false, "{waited}");
    }
    let after = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(after["run"]["state"], "running");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unconfirmed_run_stop_retains_policy_conflict_until_its_machine_is_destroyed() {
    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    let m1 = machine(&seeded, "fix/stop-a").await;
    let m2 = machine(&seeded, "fix/stop-b").await;

    seeded.runtime.hold_steps();
    let r1 = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m1, "head": HEAD, "steps": [step("install", "registries")] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Make stop_steps fail so `run-stop` cannot confirm termination while the runtime stays
    // reachable (preventing `#3340`'s background `host-recover` from confirming the stop early).
    seeded.runtime.fail_stops(Some("stop refused"));
    let stopped = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(stopped.success, "{stopped:?}");
    assert!(
        stopped
            .warnings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|w| w.code == "STOP_UNCONFIRMED"),
        "expected STOP_UNCONFIRMED warning: {stopped:?}"
    );
    // A conflicting policy on m2 must STILL be refused while termination is unconfirmed!
    let conflict = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert!(!conflict.success, "{conflict:?}");
    assert_eq!(conflict.error.unwrap().code, "POLICY_CONFLICT");

    // Repeating `run-stop` once the runtime's stops succeed stops what is left again, and
    // releases nothing: the machine stays held, and the guard with it.
    seeded.runtime.fail_stops(None);
    let retried = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(retried.success, "{retried:?}");
    assert!(
        retried
            .warnings
            .as_deref()
            .unwrap_or(&[])
            .iter()
            .any(|w| w.code == "MACHINE_HELD"),
        "{retried:?}"
    );
    let still = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(still.error.unwrap().code, "POLICY_CONFLICT");
    // Only an operator's destroy of `m1`, which confirms its container gone, releases the
    // guard.
    ok(&seeded.host, "machine-destroy", json!({ "id": m1 })).await;

    seeded.runtime.release_steps();
    let admitted = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(admitted["run"]["state"], "running");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_checkout_timeout_with_unconfirmed_stop_and_failed_cancel_write_retains_policy_conflict()
{
    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    let m1 = machine(&seeded, "fix/checkout-a").await;
    let m2 = machine(&seeded, "fix/checkout-b").await;

    // Hold checkout and script it to time out with an unconfirmed stop.
    seeded
        .runtime
        .hold_checkouts(Some(loam_os_host::runtime::StepExit {
            code: None,
            timed_out: true,
            duration: std::time::Duration::from_secs(1),
            stop_error: Some("stop timed out".to_owned()),
        }));
    let r1 = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m1, "head": HEAD, "steps": [step("install", "registries")] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.wait_for_held_checkouts(1);

    // Fail BOTH runtime stop_steps AND records put_run on `run-stop`: cancellation is signalled in
    // memory, yet the final record is NOT persisted. Using `fail_stops` keeps the runtime
    // reachable so `#3340`'s background `host-recover` cannot confirm the stop early either.
    seeded.runtime.fail_stops(Some("stop refused"));
    seeded.records.set_runs_unwritable(Some("disk full"));
    let stop_failed = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(!stop_failed.success, "{stop_failed:?}");
    assert_eq!(stop_failed.error.unwrap().code, "RECORDS_UNWRITABLE");

    // Allow settlement writes again while stop_steps keeps failing, then release checkout so it
    // exits on the checkout error path with unpersisted cancellation.
    seeded.records.set_runs_unwritable(None);
    seeded.runtime.release_checkouts();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": r1, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(waited["run"]["state"], "cancelled", "{waited}");

    // While termination remains unconfirmed, the policy guard MUST still be active on `m1`!
    let conflict = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert!(!conflict.success, "{conflict:?}");
    assert_eq!(conflict.error.unwrap().code, "POLICY_CONFLICT");

    // Stops that succeed again release nothing: a retried `run-stop` leaves the guard.
    seeded.runtime.fail_stops(None);
    let retried = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(retried.success, "{retried:?}");
    let still = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(still.error.unwrap().code, "POLICY_CONFLICT");
    // Only an operator's destroy of `m1`, which confirms its container gone, releases the
    // guard.
    ok(&seeded.host, "machine-destroy", json!({ "id": m1 })).await;
    let admitted = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(admitted["run"]["state"], "running");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_checkout_timeout_with_unconfirmed_stop_retains_policy_conflict_until_its_machine_is_destroyed()
 {
    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    let m1 = machine(&seeded, "fix/checkout-retry-a").await;
    let m2 = machine(&seeded, "fix/checkout-retry-b").await;

    // Hold checkout and script it to time out with an unconfirmed stop (sets `stop_unconfirmed`).
    seeded
        .runtime
        .hold_checkouts(Some(loam_os_host::runtime::StepExit {
            code: None,
            timed_out: true,
            duration: std::time::Duration::from_secs(1),
            stop_error: Some("stop timed out".to_owned()),
        }));
    let r1 = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m1, "head": HEAD, "steps": [step("install", "registries")] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.wait_for_held_checkouts(1);

    // Fail `run-stop`'s runtime stop and cancellation persistence so `!persisted_final` holds.
    seeded.runtime.set_version(None);
    seeded.records.set_runs_unwritable(Some("disk full"));
    let stop_failed = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(!stop_failed.success, "{stop_failed:?}");
    assert_eq!(stop_failed.error.unwrap().code, "RECORDS_UNWRITABLE");

    // Restore BOTH records and runtime BEFORE releasing checkout: the supervisor's common-path
    // stop now succeeds, and releases nothing.
    seeded.records.set_runs_unwritable(None);
    seeded.runtime.set_version(Some("27.0"));
    seeded.runtime.release_checkouts();
    let waited = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": r1, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(waited["run"]["state"], "cancelled", "{waited}");

    let still = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(still.error.unwrap().code, "POLICY_CONFLICT");
    // Only an operator's destroy of `m1`, which confirms its container gone, releases the
    // guard.
    ok(&seeded.host, "machine-destroy", json!({ "id": m1 })).await;
    let admitted = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(admitted["run"]["state"], "running");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_broken_machine_with_pending_stop_keeps_policy_conflict_until_it_is_destroyed() {
    use loam_os_host::records::{MachineState, Records};

    let seeded = fixture::seed(&fixture::load("fixtures/host.json", None));
    let m1 = machine(&seeded, "fix/broken-stop-a").await;
    let m2 = machine(&seeded, "fix/broken-stop-b").await;

    seeded.runtime.hold_steps();
    let r1 = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m1, "head": HEAD, "steps": [step("install", "registries")] }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    // Unconfirmed stop leaves `r1` cancelled with `stop_unconfirmed = true` and `m1` with
    // `stop_pending = true`.
    seeded.runtime.fail_stops(Some("stop refused"));
    let stopped = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(stopped.success, "{stopped:?}");

    // Simulate recovery marking `m1` `Broken` while `stop_pending` is still true.
    let mut rec = seeded.records.machine(&m1).unwrap().unwrap();
    rec.state = MachineState::Broken;
    rec.stop_pending = true;
    rec.last_run = Some(r1.clone());
    seeded.records.put_machine(&rec).unwrap();

    // A retried `run-stop` whose stop succeeds releases nothing, on the run or on `m1`.
    seeded.runtime.fail_stops(None);
    let retried = call(&seeded.host, "run-stop", json!({ "id": r1 })).await;
    assert!(retried.success, "{retried:?}");
    assert_eq!(
        seeded.records.run(&r1).unwrap().unwrap().stop_unconfirmed,
        Some(true)
    );
    assert!(seeded.records.machine(&m1).unwrap().unwrap().stop_pending);
    let still_blocked = call(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(still_blocked.error.unwrap().code, "POLICY_CONFLICT");
    // Only an operator's destroy of `m1`, which confirms its container gone, releases the
    // guard.
    ok(&seeded.host, "machine-destroy", json!({ "id": m1 })).await;
    assert_eq!(
        seeded.records.run(&r1).unwrap().unwrap().stop_unconfirmed,
        None
    );

    seeded.runtime.release_steps();
    let admitted = ok(
        &seeded.host,
        "run-start",
        json!({ "machine": m2, "head": HEAD, "steps": [step("validate", "none")] }),
    )
    .await;
    assert_eq!(admitted["run"]["state"], "running");
}

#[tokio::test]
async fn another_machines_start_waits_for_a_stopped_runs_last_restart() {
    // #3409, from review: a stopped run has left the active index policy admission reads, so its
    // worker's last restart holds the shared lock: a start in another machine of the repository
    // waits for it, then sees the failed stop held. A conflicting policy is refused; an agreeing
    // one starts.
    let seeded = seeded();
    let stopped = machine(&seeded, "fix/stopped-policy").await;
    let other = machine(&seeded, "fix/other-policy").await;
    let _let_go = LetGo(Arc::clone(&seeded.runtime));
    let run = stopped_with_its_cleanup_held(&seeded, &stopped, "registries").await;
    let refused = start_waits_for_the_held_stop(&seeded, &other, "none").await;
    let error = refused.error.expect("refused");
    assert_eq!(error.code, "POLICY_CONFLICT", "{error:?}");
    assert_eq!(error.details.unwrap()["runs"], json!([run]));
    let agreeing = ok(
        &seeded.host,
        "run-start",
        json!({
            "machine": other,
            "head": HEAD,
            "steps": [{ "label": "validate", "args": ["pnpm", "verify"], "network": "registries", "timeoutSeconds": 600 }],
        }),
    )
    .await["run"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    seeded.runtime.release_steps();
    let ended = ok(
        &seeded.host,
        "run-wait",
        json!({ "id": agreeing, "timeoutMs": 10_000 }),
    )
    .await;
    assert_eq!(ended["run"]["state"], "passed", "{ended}");
}
