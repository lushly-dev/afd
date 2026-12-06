//! Exit points 3 and 4 (phase 6 specification, section 9; step 7 D240):
//! - **Point 3 (One space moves by configuration, another stays):**
//!   - Workspace with `alpha` and `beta` on `embedded`, with documents, a pending proposal, memory
//!     for two principals (`ada` and `bo`), and events.
//!   - Write and forget to `alpha` during `store-move alpha --to main` answer `SPACE_MOVING`.
//!   - After move + config switch to `main`, for three readers (`ada`, `bo`, `cy`), every knowledge
//!     and memory read, `event-list`, `space-list`, and sealed position on `alpha` is byte-identical
//!     to before; `beta` still answers from `embedded`.
//!   - Under `state/spaces/alpha/`, only `move.json` (`state = "retired"`), optional
//!     `move.lock`/`handle.lock`, and the pre-move host-owned event/cursor entries remain (D240);
//!     zero occurrences of the memory canary exist anywhere under `state/`.
//!   - Setting `alpha` back to `embedded` answers `SPACE_MOVED`; moving back with `store-move`
//!     works.
//!   - A second move killed after `switched` and before the retired mark with the configuration
//!     reverted: the source finishes its retire and answers `SPACE_MOVED`.
//! - **Point 4 (Backup and restore):**
//!   - `store-backup` of `alpha` on PostgreSQL restores into an empty embedded workspace, and back
//!     into PostgreSQL, with equal content digests.
//!   - After each restore, Ada's and Ben's memory recalls are byte-identical to before.
//!   - An altered archive file answers `STORE_RESTORE_INVALID` and writes nothing.

use std::collections::BTreeSet;
use std::fmt::Write as _;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use afd::{Actor, ActorKind, Clock, fixed_clock};
use serde_json::{Value, json};
use umbel::HostBuilder;
use umbel::plugins::sdk;
use umbel_store::admin::StoreAdmin as _;
use umbel_store::conformance::CertificationScope;
use umbel_store_postgres::{
    Keyring, NAMING_KEY, PgSpaceAdmin, PgSpaceContext, Pkcs11Config, Pkcs11KeyService,
    PostgresKeyring, SchemaName,
};
use umbel_testkit_idp::TestIdp;
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use super::fixture::{
    SoftHsmEnv, copy_dir_all, render_pg_backend_table, render_pg_keyring_table,
    run_first_party_json, run_with_isolated_softhsm, runtime_pool, seed_signed_certification,
};
use crate::support::binary::{self, BIN};
use crate::support::{self, hosted};

const T0: i64 = 1_796_083_200_000;
const MEMORY_CANARY: &str = "CNRY-EXIT3-MEMORY-91a2b3c4d5e6f708-polaris";

fn move_workspace_toml(
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    alpha_backend: &str,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 9");
    let _ = writeln!(s, "default_space = \"alpha\"");
    let _ = writeln!(s, "\n[principal]");
    let _ = writeln!(s, "local_id = \"ada\"");
    let _ = writeln!(s, "\n[access.groups.eng]");
    let _ = writeln!(s, "members = [\"human:ada\", \"human:cy\"]");
    let _ = writeln!(s, "\n[spaces.alpha]");
    if alpha_backend != "embedded" {
        let _ = writeln!(s, "backend = \"{alpha_backend}\"");
    }
    let _ = writeln!(s, "[spaces.alpha.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/alpha/handbook\"");
    let _ = writeln!(s, "\n[spaces.beta]");
    let _ = writeln!(s, "[spaces.beta.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/beta/handbook\"");
    let _ = writeln!(
        s,
        "\n{}",
        render_pg_backend_table("main", content, None, 24, 30)
    );
    let _ = writeln!(s, "\n{}", render_pg_keyring_table(keyring, hsm, 7));
    s.push_str(MOVE_PLUGINS_TOML);
    s
}

/// Hosted (`auth.mode = "oauth"`) single-machine workspace config for point 3 so non-operator
/// library callers exercise real sealed `v1.` positions and cursors across backend switches.
fn hosted_move_workspace_toml(
    kit: &TestIdp,
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    alpha_backend: &str,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 9");
    let _ = writeln!(s, "default_space = \"alpha\"");
    let _ = writeln!(s, "\n[principal]");
    let _ = writeln!(s, "local_id = \"idp/ada\"");
    let _ = writeln!(s, "\n[http]");
    let _ = writeln!(s, "public_url = \"{}\"", hosted::PUBLIC_URL);
    let _ = writeln!(s, "allowed_hosts = [\"127.0.0.1\"]");
    let _ = writeln!(s, "\n[auth]");
    let _ = writeln!(s, "mode = \"oauth\"");
    let _ = writeln!(s, "\n[auth.namespaces.idp]");
    let _ = writeln!(s, "\n[auth.issuers.as]");
    let _ = writeln!(s, "issuer = \"{}\"", kit.authorization_server().issuer());
    let _ = writeln!(s, "namespace = \"idp\"");
    let _ = writeln!(s, "ca_file = \"trust/kit.pem\"");
    let _ = writeln!(s, "\n[access.groups.eng]");
    let _ = writeln!(s, "members = [\"human:idp/ada\", \"human:idp/cy\"]");
    let _ = writeln!(s, "\n[spaces.alpha]");
    if alpha_backend != "embedded" {
        let _ = writeln!(s, "backend = \"{alpha_backend}\"");
    }
    let _ = writeln!(s, "[spaces.alpha.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/alpha/handbook\"");
    let _ = writeln!(s, "\n[spaces.beta]");
    let _ = writeln!(s, "[spaces.beta.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/beta/handbook\"");
    let _ = writeln!(
        s,
        "\n{}",
        render_pg_backend_table("main", content, None, 24, 30)
    );
    let _ = writeln!(s, "\n{}", render_pg_keyring_table(keyring, hsm, 7));
    s.push_str(&MOVE_PLUGINS_TOML.replace(
        "writers = [\"principal:human:ada\", \"principal:human:bo\"]",
        "writers = [\"principal:human:idp/ada\", \"principal:human:idp/bo\"]",
    ));
    s
}

fn pure_embedded_workspace_toml() -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 9");
    let _ = writeln!(s, "default_space = \"alpha\"");
    let _ = writeln!(s, "\n[principal]");
    let _ = writeln!(s, "local_id = \"ada\"");
    let _ = writeln!(s, "\n[access.groups.eng]");
    let _ = writeln!(s, "members = [\"human:ada\", \"human:cy\"]");
    let _ = writeln!(s, "\n[spaces.alpha]");
    let _ = writeln!(s, "[spaces.alpha.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/alpha/handbook\"");
    let _ = writeln!(s, "\n[spaces.beta]");
    let _ = writeln!(s, "[spaces.beta.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/beta/handbook\"");
    s.push_str(MOVE_PLUGINS_TOML);
    s
}

const MOVE_PLUGINS_TOML: &str = r#"
[plugins]
enabled = ["sources", "knowledge", "memory"]

[plugins.sources]
source = "compiled:sources"
[plugins.sources.grants.documents_write]
allow = ["alpha/*", "beta/*"]
[plugins.sources.grants.records_write]
allow = ["alpha", "beta"]

[plugins.knowledge]
source = "compiled:knowledge"
[plugins.knowledge.grants.index_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.graph_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.records_write]
allow = ["alpha", "beta"]
[plugins.knowledge.grants.documents_write]
allow = ["alpha/*", "beta/*"]
[plugins.knowledge.grants.content_write]
allow = ["alpha/*", "beta/*"]
[plugins.knowledge.config.areas.handbook]
space = "alpha"
collection = "handbook"

[plugins.memory]
source = "compiled:memory"
[plugins.memory.grants.memory_write]
allow = ["alpha", "beta"]
writers = ["principal:human:ada", "principal:human:bo"]
agents_may_share = true
"#;

struct SteppedClock(Arc<AtomicI64>);

impl Clock for SteppedClock {
    fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

fn open_host_at(ws: &Path, clock: Arc<AtomicI64>) -> umbel::Host {
    HostBuilder::open(ws)
        .expect("open workspace")
        .with_clock(SteppedClock(clock))
        .with_compiled(sdk(umbel_plugin_sources_filesystem::plugin()))
        .with_compiled(sdk(umbel_plugin_knowledge::plugin()))
        .with_compiled(sdk(umbel_plugin_memory::plugin()))
        .seal()
        .expect("seal host")
}

fn open_host(ws: &Path) -> umbel::Host {
    HostBuilder::open(ws)
        .expect("open workspace")
        .with_clock(fixed_clock(T0))
        .with_compiled(sdk(umbel_plugin_sources_filesystem::plugin()))
        .with_compiled(sdk(umbel_plugin_knowledge::plugin()))
        .with_compiled(sdk(umbel_plugin_memory::plugin()))
        .seal()
        .expect("seal host")
}

fn strip_volatile(mut v: Value) -> Value {
    fn walk(v: &mut Value) {
        match v {
            Value::Object(m) => {
                for k in ["traceId", "executionTimeMs", "durationMs", "timing"] {
                    m.remove(k);
                }
                m.values_mut().for_each(walk);
            }
            Value::Array(a) => a.iter_mut().for_each(walk),
            _ => {}
        }
    }
    walk(&mut v);
    v
}

async fn call_ok(host: &umbel::Host, who: &str, cmd: &str, input: Value) -> Value {
    let actor = Actor::new(ActorKind::Human).with_id(who);
    let ctx = host.context(actor);
    let res = host.registry().execute(cmd, input, Some(ctx)).await;
    assert!(res.success, "{who} {cmd} failed: {:?}", res.error);
    strip_volatile(serde_json::to_value(res.data).unwrap())
}

async fn call_err_code(host: &umbel::Host, who: &str, cmd: &str, input: Value) -> String {
    let actor = Actor::new(ActorKind::Human).with_id(who);
    let ctx = host.context(actor);
    let res = host.registry().execute(cmd, input, Some(ctx)).await;
    assert!(
        !res.success,
        "{who} {cmd} unexpectedly succeeded: {:?}",
        res.data
    );
    res.error.expect("error").code
}

async fn snapshot_readers(
    host: &umbel::Host,
    sealed_cursors: &[(String, String)],
    shared_mem_id: &str,
) -> Value {
    let mut out = serde_json::Map::new();
    for (who, cursor) in sealed_cursors {
        let mut r = serde_json::Map::new();
        r.insert(
            "search".into(),
            call_ok(
                host,
                who,
                "knowledge-search",
                json!({ "space": "alpha", "query": "rollout", "format": "detailed", "limit": 20 }),
            )
            .await,
        );
        r.insert(
            "list".into(),
            call_ok(host, who, "knowledge-list", json!({ "space": "alpha" })).await,
        );
        r.insert(
            "open".into(),
            call_ok(
                host,
                who,
                "knowledge-open",
                json!({ "space": "alpha", "doc": "handbook/everyone" }),
            )
            .await,
        );
        r.insert(
            "changes".into(),
            call_ok(host, who, "knowledge-changes", json!({ "space": "alpha" })).await,
        );
        r.insert(
            "proposals".into(),
            call_ok(
                host,
                who,
                "knowledge-proposal-list",
                json!({ "space": "alpha" }),
            )
            .await,
        );
        r.insert(
            "recall".into(),
            call_ok(
                host,
                who,
                "memory-recall",
                json!({ "space": "alpha", "query": "rollout", "format": "detailed" }),
            )
            .await,
        );
        r.insert(
            "mem_list".into(),
            call_ok(host, who, "memory-list", json!({ "space": "alpha" })).await,
        );
        r.insert(
            "mem_show_history".into(),
            call_ok(
                host,
                who,
                "memory-show",
                json!({ "space": "alpha", "id": shared_mem_id, "history": true }),
            )
            .await,
        );
        r.insert(
            "events".into(),
            call_ok(
                host,
                who,
                "event-list",
                json!({ "space": "alpha", "limit": 100 }),
            )
            .await,
        );
        r.insert(
            "events_after_sealed_cursor".into(),
            call_ok(
                host,
                who,
                "event-list",
                json!({ "space": "alpha", "after": cursor, "limit": 100 }),
            )
            .await,
        );
        r.insert(
            "spaces".into(),
            call_ok(host, who, "space-list", json!({})).await,
        );
        out.insert(who.clone(), Value::Object(r));
    }
    Value::Object(out)
}

fn spawn_crash_at(ws: &Path, args: &[&str], point: &str) {
    let mut cmd = Command::new(BIN);
    binary::scrub(&mut cmd);
    cmd.arg("--workspace")
        .arg(ws)
        .args(args)
        .env("UMBEL_TEST_CLOCK", T0.to_string())
        .env("UMBEL_TEST_CRASH_AT", point);
    let output = cmd.output().expect("spawn crashing umbel-first-party");
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        !output.status.success(),
        "expected crash at `{point}`, but command succeeded:\nstdout: {}\nstderr: {stderr}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(
        stderr.contains(&format!("UMBEL-CRASH-AT {point}")),
        "expected crash marker `UMBEL-CRASH-AT {point}` in stderr, got:\n{stderr}"
    );
}

fn assert_no_canary_in_tree(root: &Path, needle: &[u8]) {
    fn walk(dir: &Path, needle: &[u8]) -> usize {
        let entries = std::fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("canary scan failed to read dir {}: {e}", dir.display()));
        let mut scanned = 0usize;
        for entry in entries {
            let entry = entry.unwrap_or_else(|e| {
                panic!("canary scan failed to read entry in {}: {e}", dir.display())
            });
            let path = entry.path();
            let meta = std::fs::symlink_metadata(&path)
                .unwrap_or_else(|e| panic!("canary scan failed to stat {}: {e}", path.display()));
            if meta.is_dir() {
                scanned += walk(&path, needle);
            } else if meta.is_file() {
                let bytes = std::fs::read(&path).unwrap_or_else(|e| {
                    panic!("canary scan failed to read file {}: {e}", path.display())
                });
                scanned += 1;
                assert!(
                    !bytes.windows(needle.len()).any(|w| w == needle),
                    "memory canary leaked in {}",
                    path.display()
                );
            }
        }
        scanned
    }
    let scanned = walk(root, needle);
    assert!(
        scanned > 0,
        "canary scan found 0 files under {}",
        root.display()
    );
}

#[test]
fn point3_one_space_moves_by_configuration_another_stays() {
    run_with_isolated_softhsm(
        "exit_backends::moves_and_archive::point3_one_space_moves_by_configuration_another_stays",
        |hsm| {
            let content = PgCluster::start().expect("start content cluster");
            let keyring = PgCluster::start().expect("start keyring cluster");
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");
            let kit = rt.block_on(async { TestIdp::start().await.expect("start TestIdp") });

            let ws = tempfile::tempdir().unwrap();
            let trust = ws.path().join("trust");
            std::fs::create_dir_all(&trust).unwrap();
            std::fs::write(trust.join("kit.pem"), kit.ca().certificate_pem()).unwrap();
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "embedded"),
            )
            .unwrap();

            let (init_out, init_json) =
                run_first_party_json(ws.path(), &["call", "store-init"], &[]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, T0);

            // Seed documents in `alpha` and `beta`.
            for (rel, body) in [
                (
                    "spaces/alpha/handbook/ada.md",
                    hosted::document(
                        "Ada rollout",
                        &["principal:human:idp/ada"],
                        "Ada's rollout doc in alpha.",
                    ),
                ),
                (
                    "spaces/alpha/handbook/bo.md",
                    hosted::document(
                        "Bo rollout",
                        &["principal:human:idp/bo"],
                        "Bo's rollout doc in alpha.",
                    ),
                ),
                (
                    "spaces/alpha/handbook/eng.md",
                    hosted::document(
                        "Eng rollout",
                        &["group:eng"],
                        "Engineering rollout doc in alpha.",
                    ),
                ),
                (
                    "spaces/alpha/handbook/everyone.md",
                    hosted::document("Shared rollout", &[], "Shared rollout doc in alpha."),
                ),
                (
                    "spaces/beta/handbook/beta.md",
                    hosted::document("Beta stays", &[], "Beta remains on embedded."),
                ),
            ] {
                let p = ws.path().join(rel);
                std::fs::create_dir_all(p.parent().unwrap()).unwrap();
                std::fs::write(p, body).unwrap();
            }

            let (ada_mem_id, shared_mem_id, sealed_cursors, baseline, beta_baseline) = rt.block_on(async {
                let clock = Arc::new(AtomicI64::new(T0));
                let host = open_host_at(ws.path(), Arc::clone(&clock));
                call_ok(&host, "idp/ada", "knowledge-refresh", json!({ "space": "alpha" })).await;
                call_ok(&host, "idp/ada", "knowledge-refresh", json!({ "space": "beta" })).await;

                // Seed a pending proposal in `alpha`.
                call_ok(
                    &host,
                    "idp/bo",
                    "knowledge-propose",
                    json!({
                        "space": "alpha",
                        "idempotency_key": "move-prop-1",
                        "change": {
                            "op": "create",
                            "doc": "handbook/proposed-before-move",
                            "content": hosted::document("Proposed", &[], "Proposal carried across move."),
                        },
                        "rationale": "Carry across move.",
                        "evidence": [{ "kind": "text", "ref": "notes" }],
                    }),
                )
                .await;

                // Seed memory for two principals (ada with MEMORY_CANARY, and bo), plus a shared
                // memory record invalidated so `memory-show` with `history = true` has multiple
                // versions surviving the move.
                let ada_mem = call_ok(
                    &host,
                    "idp/ada",
                    "memory-remember",
                    support::fact(
                        "Ada move canary",
                        &format!("{MEMORY_CANARY} rollout memory for ada."),
                        json!({ "space": "alpha" }),
                    ),
                )
                .await["id"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                let shared_mem = call_ok(
                    &host,
                    "idp/ada",
                    "memory-remember",
                    support::fact(
                        "Shared history memory v1",
                        "Initial shared rollout memory before invalidation.",
                        json!({ "space": "alpha", "share": "space" }),
                    ),
                )
                .await["id"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                // Advance clock past `validFrom` so `memory-invalidate` records version 2 cleanly.
                clock.store(T0 + 5_000, Ordering::SeqCst);
                call_ok(
                    &host,
                    "idp/ada",
                    "memory-invalidate",
                    json!({
                        "space": "alpha",
                        "id": shared_mem,
                        "reason": "outdated",
                        "note": "superseded during rollout",
                    }),
                )
                .await;
                call_ok(
                    &host,
                    "idp/bo",
                    "memory-remember",
                    support::fact(
                        "Bo move memory",
                        "Bo rollout memory in alpha.",
                        json!({ "space": "alpha" }),
                    ),
                )
                .await;
                call_ok(
                    &host,
                    "idp/ada",
                    "memory-remember",
                    support::fact(
                        "Beta embedded memory",
                        "Stays on embedded.",
                        json!({ "space": "beta" }),
                    ),
                )
                .await;

                // Capture hosted sealed `v1.` cursors per reader (limit=1 so cursor sits before
                // tail) and persist each reader's cursor with `event-ack` so `cursors/` exists.
                let mut cursors = Vec::new();
                for who in ["idp/ada", "idp/bo", "idp/cy"] {
                    let ev = call_ok(
                        &host,
                        who,
                        "event-list",
                        json!({ "space": "alpha", "limit": 1 }),
                    )
                    .await;
                    let cur = ev["cursor"]
                        .as_str()
                        .unwrap_or_else(|| panic!("expected cursor for {who}: {ev}"))
                        .to_owned();
                    assert!(
                        cur.starts_with("v1."),
                        "point 3 must exercise sealed v1. cursors for {who}, got {cur:?} ({ev})"
                    );
                    let consumer = format!("reader-{}", who.replace('/', "-"));
                    call_ok(
                        &host,
                        who,
                        "event-ack",
                        json!({ "space": "alpha", "consumer": consumer, "cursor": cur }),
                    )
                    .await;
                    cursors.push((who.to_owned(), cur));
                }
                let baseline = snapshot_readers(&host, &cursors, &shared_mem).await;
                assert!(
                    baseline["idp/ada"]["mem_show_history"]["history"]
                        .as_array()
                        .is_some_and(|v| v.len() >= 2),
                    "expected multi-version memory history in baseline: {}",
                    baseline["idp/ada"]["mem_show_history"]
                );
                assert!(
                    baseline["idp/ada"]["changes"]["changes"]
                        .as_array()
                        .is_some_and(|c| !c.is_empty()),
                    "expected non-empty knowledge-changes baseline: {}",
                    baseline["idp/ada"]["changes"]
                );
                let beta_baseline = call_ok(
                    &host,
                    "idp/ada",
                    "knowledge-search",
                    json!({ "space": "beta", "query": "embedded", "format": "detailed" }),
                )
                .await;
                (ada_mem, shared_mem, cursors, baseline, beta_baseline)
            });

            // 1. Mid-move `SPACE_MOVING` for both a write and a forget to `alpha`.
            spawn_crash_at(
                ws.path(),
                &["store", "move", "alpha", "--to", "main"],
                "move-after-freeze",
            );
            rt.block_on(async {
                let host = open_host(ws.path());
                let write_code = call_err_code(
                    &host,
                    "idp/ada",
                    "memory-remember",
                    support::fact(
                        "Blocked",
                        "Blocked during move",
                        json!({ "space": "alpha" }),
                    ),
                )
                .await;
                assert_eq!(
                    write_code, "SPACE_MOVING",
                    "write during move must be SPACE_MOVING"
                );

                let forget_code = call_err_code(
                    &host,
                    "idp/ada",
                    "memory-forget",
                    json!({ "space": "alpha", "ids": [ada_mem_id] }),
                )
                .await;
                assert_eq!(
                    forget_code, "SPACE_MOVING",
                    "forget during move must be SPACE_MOVING"
                );
            });
            let (abort_out, abort_json) = run_first_party_json(
                ws.path(),
                &["store", "move-abort", "alpha"],
                &[("UMBEL_TEST_CLOCK", &T0.to_string())],
            );
            assert!(
                abort_out.status.success() && abort_json["success"] == json!(true),
                "store-move-abort failed: {abort_json}"
            );

            // 2. Complete `store-move alpha --to main`, switch config, verify byte-identical reads
            //    for 3 readers (including sealed `v1.` cursor replay, `knowledge-open`,
            //    `knowledge-changes`, and `memory-show` history), `beta` still on embedded, D240
            //    retained files, and zero canaries.
            let (mv_out, mv_json) = run_first_party_json(
                ws.path(),
                &["store", "move", "alpha", "--to", "main"],
                &[("UMBEL_TEST_CLOCK", &T0.to_string())],
            );
            assert!(
                mv_out.status.success() && mv_json["success"] == json!(true),
                "store-move alpha --to main failed: {mv_json}"
            );
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "main"),
            )
            .unwrap();

            rt.block_on(async {
                let host = open_host_at(ws.path(), Arc::new(AtomicI64::new(T0 + 5_000)));
                let after = snapshot_readers(&host, &sealed_cursors, &shared_mem_id).await;
                assert_eq!(
                    after, baseline,
                    "all 3 readers on alpha must see byte-identical answers after move to PG"
                );
                let beta_after = call_ok(
                    &host,
                    "idp/ada",
                    "knowledge-search",
                    json!({ "space": "beta", "query": "embedded", "format": "detailed" }),
                )
                .await;
                assert_eq!(
                    beta_after, beta_baseline,
                    "beta must still answer identically"
                );
            });

            let (_show_a_out, show_a) =
                run_first_party_json(ws.path(), &["call", "store-show", "space=alpha"], &[]);
            assert_eq!(show_a["data"]["backend"], json!("postgres"), "{show_a}");
            let (_show_b_out, show_b) =
                run_first_party_json(ws.path(), &["call", "store-show", "space=beta"], &[]);
            assert_eq!(show_b["data"]["backend"], json!("embedded"), "{show_b}");

            // Check `state/spaces/alpha/` holds only D240 retained files + host-owned event/cursor
            // files (exact allowlist, never a denylist).
            let alpha_entries: BTreeSet<String> =
                std::fs::read_dir(ws.path().join("state/spaces/alpha"))
                    .unwrap()
                    .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect();
            for required in ["move.json", "events.jsonl", "cursors"] {
                assert!(
                    alpha_entries.contains(required),
                    "expected `{required}` in retired state/spaces/alpha/: {alpha_entries:?}"
                );
            }
            // Exact allowlist of D240 move tombstones/locks plus D209/D230/D232 host-owned
            // FileEventLog files (`events.jsonl`, derived indices, `pending`, `projection.lock`,
            // and `cursors/`); zero embedded store, index, or memory files may remain.
            let allowed: BTreeSet<String> = [
                "move.json",
                "move.lock",
                "handle.lock",
                "events.jsonl",
                "events.idx",
                "events.vis.sqlite3",
                "pending",
                "projection.lock",
                "cursors",
            ]
            .into_iter()
            .map(str::to_owned)
            .collect();
            let unexpected: Vec<&String> = alpha_entries.difference(&allowed).collect();
            assert!(
                unexpected.is_empty(),
                "unexpected files in retired state/spaces/alpha/: {unexpected:?} (all={alpha_entries:?})"
            );
            let move_doc: Value = serde_json::from_str(
                &std::fs::read_to_string(ws.path().join("state/spaces/alpha/move.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(move_doc["state"], json!("retired"), "{move_doc}");
            // Zero memory canary bytes anywhere under `state/`.
            assert_no_canary_in_tree(&ws.path().join("state"), MEMORY_CANARY.as_bytes());

            // 3. Setting `alpha` back to `embedded` without `store-move` answers `SPACE_MOVED`.
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "embedded"),
            )
            .unwrap();
            rt.block_on(async {
                let host = open_host(ws.path());
                let code = call_err_code(
                    &host,
                    "idp/ada",
                    "knowledge-list",
                    json!({ "space": "alpha" }),
                )
                .await;
                assert_eq!(
                    code, "SPACE_MOVED",
                    "reverting config must answer SPACE_MOVED"
                );
            });

            // 4. Moving `alpha` back with `store-move alpha --to embedded` works.
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "main"),
            )
            .unwrap();
            let (back_out, back_json) = run_first_party_json(
                ws.path(),
                &["store", "move", "alpha", "--to", "embedded"],
                &[("UMBEL_TEST_CLOCK", &(T0 + 60_000).to_string())],
            );
            assert!(
                back_out.status.success() && back_json["success"] == json!(true),
                "store-move back to embedded failed: {back_json}"
            );
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "embedded"),
            )
            .unwrap();
            rt.block_on(async {
                let host = open_host_at(ws.path(), Arc::new(AtomicI64::new(T0 + 5_000)));
                let after_back = snapshot_readers(&host, &sealed_cursors, &shared_mem_id).await;
                assert_eq!(
                    after_back, baseline,
                    "moving alpha back to embedded must preserve byte-identical reads"
                );
            });

            // 5. Second move killed after `switched` and before retired mark, with config reverted:
            //    `store move` reaches `verified`; switching config and opening triggers
            //    `verified -> switched` and crashes at `move-after-switched` before source retire;
            //    reverting config back to `embedded` rolls retire forward and answers `SPACE_MOVED`.
            let prev_move_doc: Value = serde_json::from_str(
                &std::fs::read_to_string(ws.path().join("state/spaces/alpha/move.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(
                prev_move_doc["state"],
                json!("switched"),
                "embedded alpha after move-back must hold previous move's `switched` marker: {prev_move_doc}"
            );
            let (mv2_out, mv2_json) = run_first_party_json(
                ws.path(),
                &["store", "move", "alpha", "--to", "main"],
                &[("UMBEL_TEST_CLOCK", &(T0 + 120_000).to_string())],
            );
            assert!(
                mv2_out.status.success() && mv2_json["success"] == json!(true),
                "second store-move alpha --to main failed: {mv2_json}"
            );
            let mv2_id = mv2_json["data"]["moveId"]
                .as_str()
                .unwrap_or_else(|| panic!("expected moveId in mv2: {mv2_json}"))
                .to_owned();
            assert_ne!(
                prev_move_doc["moveId"].as_str(),
                Some(mv2_id.as_str()),
                "second move must have a distinct moveId"
            );
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "main"),
            )
            .unwrap();
            spawn_crash_at(
                ws.path(),
                &["call", "knowledge-list", "space=alpha"],
                "move-after-switched",
            );
            // Prove the crash landed strictly after `switched` on the PG target (`mv2_id`) and
            // before ANY retirement mark (`retiring` or `retired`) was written on the embedded
            // source: embedded `move.json` must still equal the previous move's `switched` marker
            // and `frozen.json` must still be present.
            let pg_move_state = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!("SELECT state FROM umbel_meta.moves WHERE move_id = '{mv2_id}';"),
                )
                .expect("read PG target move state");
            assert_eq!(
                pg_move_state.trim(),
                "switched",
                "expected PG target move `{mv2_id}` state `switched` immediately after crash, got {pg_move_state:?}"
            );
            let pre_revert_move_doc: Value = serde_json::from_str(
                &std::fs::read_to_string(ws.path().join("state/spaces/alpha/move.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(
                pre_revert_move_doc, prev_move_doc,
                "embedded source must still hold the previous move's `switched` marker (not `retiring` or `retired`) before revert"
            );
            assert!(
                ws.path().join("state/spaces/alpha/frozen.json").exists(),
                "embedded source must still hold `frozen.json` before revert"
            );
            // Revert config back to `embedded`. Opening `alpha` rolls retire forward & refuses.
            std::fs::write(
                ws.path().join("umbel.toml"),
                hosted_move_workspace_toml(&kit, &content, &keyring, &hsm, "embedded"),
            )
            .unwrap();
            rt.block_on(async {
                let host = open_host(ws.path());
                let code = call_err_code(
                    &host,
                    "idp/ada",
                    "knowledge-list",
                    json!({ "space": "alpha" }),
                )
                .await;
                assert_eq!(
                    code, "SPACE_MOVED",
                    "post-switched crash with reverted config must finish retire and answer SPACE_MOVED"
                );
            });
            let move_doc2: Value = serde_json::from_str(
                &std::fs::read_to_string(ws.path().join("state/spaces/alpha/move.json")).unwrap(),
            )
            .unwrap();
            assert_eq!(
                move_doc2["state"],
                json!("retired"),
                "reverted source must have finished retiring: {move_doc2}"
            );
        },
    );
}

#[test]
fn point4_backup_and_restore_cross_backend_and_tamper() {
    run_with_isolated_softhsm(
        "exit_backends::moves_and_archive::point4_backup_and_restore_cross_backend_and_tamper",
        |hsm| {
            let content1 = PgCluster::start().expect("start content1 cluster");
            let content2 = PgCluster::start().expect("start content2 cluster");
            let keyring = PgCluster::start().expect("start keyring cluster");

            // 1. Source workspace on PostgreSQL (`content1`).
            let ws_pg1 = tempfile::tempdir().unwrap();
            std::fs::write(
                ws_pg1.path().join("umbel.toml"),
                move_workspace_toml(&content1, &keyring, &hsm, "main"),
            )
            .unwrap();
            let (init1, init1_json) =
                run_first_party_json(ws_pg1.path(), &["call", "store-init"], &[]);
            assert!(
                init1.status.success() && init1_json["success"] == json!(true),
                "store-init 1 failed: {init1_json}"
            );
            seed_signed_certification(&content1, &keyring, &hsm, CertificationScope::Full, T0);

            // Write documents and memory records for Ada and Ben (`bo`) in `alpha`.
            let doc_path = ws_pg1.path().join("spaces/alpha/handbook/guide.md");
            std::fs::create_dir_all(doc_path.parent().unwrap()).unwrap();
            std::fs::write(
                &doc_path,
                hosted::document(
                    "Archive guide",
                    &[],
                    "Portable archive round trip across PostgreSQL and embedded.",
                ),
            )
            .unwrap();

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            let (ada_recall_before, ben_recall_before) = rt.block_on(async {
                let host = open_host(ws_pg1.path());
                call_ok(
                    &host,
                    "ada",
                    "knowledge-refresh",
                    json!({ "space": "alpha" }),
                )
                .await;
                call_ok(
                    &host,
                    "ada",
                    "memory-remember",
                    support::fact(
                        "Ada archive fact",
                        "Ada's private sapphire rollout detail for backup restore.",
                        json!({ "space": "alpha" }),
                    ),
                )
                .await;
                call_ok(
                    &host,
                    "ada",
                    "memory-remember",
                    support::fact(
                        "Shared archive fact",
                        "Shared sapphire rollout detail visible to Ada and Ben.",
                        json!({ "space": "alpha", "share": "space" }),
                    ),
                )
                .await;
                call_ok(
                    &host,
                    "bo",
                    "memory-remember",
                    support::fact(
                        "Ben archive fact",
                        "Ben's private sapphire rollout checklist for backup restore.",
                        json!({ "space": "alpha" }),
                    ),
                )
                .await;

                let ada_r = call_ok(
                    &host,
                    "ada",
                    "memory-recall",
                    json!({ "space": "alpha", "query": "sapphire rollout", "format": "detailed" }),
                )
                .await;
                let ben_r = call_ok(
                    &host,
                    "bo",
                    "memory-recall",
                    json!({ "space": "alpha", "query": "sapphire rollout", "format": "detailed" }),
                )
                .await;
                let ada_subjects: BTreeSet<&str> = ada_r["hits"]
                    .as_array()
                    .expect("ada recall hits")
                    .iter()
                    .filter_map(|h| h["subject"].as_str())
                    .collect();
                assert_eq!(
                    ada_subjects,
                    BTreeSet::from(["Ada archive fact", "Shared archive fact"]),
                    "unexpected Ada baseline recall hits: {ada_r}"
                );
                let ben_subjects: BTreeSet<&str> = ben_r["hits"]
                    .as_array()
                    .expect("ben recall hits")
                    .iter()
                    .filter_map(|h| h["subject"].as_str())
                    .collect();
                assert_eq!(
                    ben_subjects,
                    BTreeSet::from(["Ben archive fact", "Shared archive fact"]),
                    "unexpected Ben baseline recall hits: {ben_r}"
                );
                (ada_r, ben_r)
            });

            // Capture the original PostgreSQL source space's content digest BEFORE `store-backup`
            // so both restores (`PG -> embedded` and `embedded -> PG`) are compared against the
            // original source rather than only against each other.
            let source_pg_content_digest = {
                let ks = Pkcs11KeyService::open(Pkcs11Config {
                    module_path: hsm.module_path.clone(),
                    token_label: hsm.token_label.clone(),
                    pin: Zeroizing::new(hsm.pin.clone()),
                    deletion_delay_days: 7,
                })
                .expect("open pkcs11");
                let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                    runtime_pool(&keyring),
                    Arc::new(ks),
                ))));
                let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
                let schema = SchemaName::for_space(&naming, "alpha");
                let ctx =
                    PgSpaceContext::new(runtime_pool(&content1), kr, "main", "alpha", schema, 24);
                let digest = PgSpaceAdmin::new(ctx)
                    .snapshot()
                    .expect("original PG snapshot")
                    .content_digest()
                    .expect("original PG content_digest")
                    .as_str()
                    .to_owned();
                assert!(
                    digest.starts_with("sha256:"),
                    "unexpected source PG content_digest: {digest}"
                );
                digest
            };

            // 2. `store-backup` of `alpha` on PostgreSQL (written inside workspace's `backups/`).
            let (bk1, bk1_json) = run_first_party_json(
                ws_pg1.path(),
                &[
                    "call",
                    "store-backup",
                    "space=alpha",
                    "path=backups/from-pg",
                ],
                &[],
            );
            assert!(
                bk1.status.success() && bk1_json["success"] == json!(true),
                "store-backup from PG failed: {bk1_json}"
            );
            let arch_pg = ws_pg1.path().join("backups/from-pg");
            let archive_digest_pg = bk1_json["data"]["digest"]
                .as_str()
                .expect("store-backup digest")
                .to_owned();
            assert!(
                archive_digest_pg.starts_with("sha256:"),
                "unexpected PG backup digest: {bk1_json}"
            );

            // 3. Restore into an empty embedded workspace with `keys=<ws_pg1>`.
            let ws_emb = tempfile::tempdir().unwrap();
            let emb_toml = pure_embedded_workspace_toml();
            std::fs::write(ws_emb.path().join("umbel.toml"), &emb_toml).unwrap();
            copy_dir_all(&arch_pg, &ws_emb.path().join("backups/from-pg"));
            let keys_pg_arg = format!("keys={}", ws_pg1.path().display());
            let (rs1, rs1_json) = run_first_party_json(
                ws_emb.path(),
                &[
                    "call",
                    "store-restore",
                    "space=alpha",
                    "path=backups/from-pg",
                    &keys_pg_arg,
                ],
                &[],
            );
            assert!(
                rs1.status.success() && rs1_json["success"] == json!(true),
                "store-restore PG->embedded failed: {rs1_json}"
            );
            assert_eq!(rs1_json["data"]["unreadableMemory"], json!(0), "{rs1_json}");
            let emb_archive_digest = rs1_json["data"]["archiveDigest"]
                .as_str()
                .expect("PG->embedded archiveDigest")
                .to_owned();
            let content_digest_1 = rs1_json["data"]["contentDigest"]
                .as_str()
                .expect("PG->embedded contentDigest")
                .to_owned();
            assert_eq!(
                content_digest_1, source_pg_content_digest,
                "PG->embedded contentDigest must equal original PG source contentDigest: {rs1_json}"
            );

            // Ada's and Ben's memory recalls are byte-identical to before.
            rt.block_on(async {
                let host = open_host(ws_emb.path());
                let ada_r = call_ok(
                    &host,
                    "ada",
                    "memory-recall",
                    json!({ "space": "alpha", "query": "sapphire rollout", "format": "detailed" }),
                )
                .await;
                let ben_r = call_ok(
                    &host,
                    "bo",
                    "memory-recall",
                    json!({ "space": "alpha", "query": "sapphire rollout", "format": "detailed" }),
                )
                .await;
                assert_eq!(
                    ada_r, ada_recall_before,
                    "Ada recall differed after PG->embedded restore"
                );
                assert_eq!(
                    ben_r, ben_recall_before,
                    "Ben recall differed after PG->embedded restore"
                );
            });

            // 4. Backup from embedded and restore back into an empty PostgreSQL workspace (`content2`).
            let (bk2, bk2_json) = run_first_party_json(
                ws_emb.path(),
                &[
                    "call",
                    "store-backup",
                    "space=alpha",
                    "path=backups/from-emb",
                ],
                &[],
            );
            assert!(
                bk2.status.success() && bk2_json["success"] == json!(true),
                "store-backup from embedded failed: {bk2_json}"
            );
            let arch_emb = ws_emb.path().join("backups/from-emb");
            let archive_digest_emb = bk2_json["data"]["digest"]
                .as_str()
                .expect("embedded store-backup digest")
                .to_owned();
            assert_eq!(
                archive_digest_emb, emb_archive_digest,
                "embedded backup digest must match PG->embedded post-restore archiveDigest"
            );

            let ws_pg2 = tempfile::tempdir().unwrap();
            std::fs::write(
                ws_pg2.path().join("umbel.toml"),
                move_workspace_toml(&content2, &keyring, &hsm, "main"),
            )
            .unwrap();
            let (init2, init2_json) =
                run_first_party_json(ws_pg2.path(), &["call", "store-init"], &[]);
            assert!(
                init2.status.success() && init2_json["success"] == json!(true),
                "store-init 2 failed: {init2_json}"
            );
            seed_signed_certification(&content2, &keyring, &hsm, CertificationScope::Full, T0);
            copy_dir_all(&arch_emb, &ws_pg2.path().join("backups/from-emb"));

            let keys_emb_arg = format!(
                "keys={}",
                ws_emb
                    .path()
                    .join("state/spaces/alpha/store/memory.keys")
                    .display()
            );
            let (rs2, rs2_json) = run_first_party_json(
                ws_pg2.path(),
                &[
                    "call",
                    "store-restore",
                    "space=alpha",
                    "path=backups/from-emb",
                    &keys_emb_arg,
                ],
                &[],
            );
            assert!(
                rs2.status.success() && rs2_json["success"] == json!(true),
                "store-restore embedded->PG failed: {rs2_json}"
            );
            assert_eq!(rs2_json["data"]["unreadableMemory"], json!(0), "{rs2_json}");
            assert_eq!(
                rs2_json["data"]["contentDigest"].as_str(),
                Some(source_pg_content_digest.as_str()),
                "embedded->PG contentDigest must equal original PG source contentDigest: {rs2_json}"
            );

            // Ada's and Ben's memory recalls are byte-identical after embedded->PG restore too.
            rt.block_on(async {
                let host = open_host(ws_pg2.path());
                let ada_r = call_ok(
                    &host,
                    "ada",
                    "memory-recall",
                    json!({ "space": "alpha", "query": "sapphire rollout", "format": "detailed" }),
                )
                .await;
                let ben_r = call_ok(
                    &host,
                    "bo",
                    "memory-recall",
                    json!({ "space": "alpha", "query": "sapphire rollout", "format": "detailed" }),
                )
                .await;
                assert_eq!(
                    ada_r, ada_recall_before,
                    "Ada recall differed after embedded->PG restore"
                );
                assert_eq!(
                    ben_r, ben_recall_before,
                    "Ben recall differed after embedded->PG restore"
                );
            });

            // 5. Altered archive file answers `STORE_RESTORE_INVALID` and writes nothing.
            let ws_empty = tempfile::tempdir().unwrap();
            std::fs::write(ws_empty.path().join("umbel.toml"), &emb_toml).unwrap();
            let arch_tampered = ws_empty.path().join("backups/tampered");
            copy_dir_all(&arch_pg, &arch_tampered);
            let docs_file = arch_tampered.join("documents.jsonl");
            let mut bytes = std::fs::read(&docs_file).unwrap();
            assert!(!bytes.is_empty(), "documents.jsonl must be non-empty");
            bytes[0] ^= 0x01;
            std::fs::write(&docs_file, &bytes).unwrap();

            let (_bad_out, bad_json) = run_first_party_json(
                ws_empty.path(),
                &[
                    "call",
                    "store-restore",
                    "space=alpha",
                    "path=backups/tampered",
                    &keys_pg_arg,
                ],
                &[],
            );
            assert_eq!(bad_json["success"], json!(false), "{bad_json}");
            assert_eq!(
                bad_json["error"]["code"],
                json!("STORE_RESTORE_INVALID"),
                "altered archive must answer STORE_RESTORE_INVALID: {bad_json}"
            );
            // Confirm nothing was written to ws_empty's `alpha` space.
            rt.block_on(async {
                let host = open_host(ws_empty.path());
                let docs =
                    call_ok(&host, "ada", "knowledge-list", json!({ "space": "alpha" })).await;
                assert!(
                    docs["documents"].as_array().is_some_and(Vec::is_empty),
                    "failed restore must write zero documents: {docs}"
                );
                let mems = call_ok(&host, "ada", "memory-list", json!({ "space": "alpha" })).await;
                assert!(
                    mems["items"].as_array().is_some_and(Vec::is_empty),
                    "failed restore must write zero memory records: {mems}"
                );
            });
        },
    );
}
