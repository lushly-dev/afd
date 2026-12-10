//! Space moves (`store-move <space> --to <backend>`, `store-move-abort`, configuration switch,
//! keys-first source retirement, `spaces.moves` doctor check, `max_freeze_minutes` auto-abort,
//! MAC tamper detection, and child-kill crash recovery; phase 6 step 7, #3319).

mod auth_and_recovery;
mod crash;
mod edges;
mod lifecycle;
mod pass10;
mod pass11;
mod pass12;
mod pass13;
mod pass2;
mod pass2b;
mod pass3;
mod pass4;
mod pass5;
mod pass6;
mod pass7;
mod pass8;
mod pass9;

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use afd::{Actor, ActorKind, CommandInterface, CommandResult, fixed_clock};
use serde_json::{Value, json};
use umbel::plugins::sdk;
use umbel::{Host, HostBuilder};
use umbel_store::conformance::{
    CERTIFICATION_REPORT_VERSION, Certification, CertificationScope, CertifiedBackend,
    CertifiedSuite, SUITE_VERSION,
};
use umbel_store::{BackendKind, STORE_TRAITS_VERSION};
use umbel_store_postgres::{
    ATTEST_KEY, CRATE_NAME, CRATE_VERSION, FilesKeyring, Keyring, Pkcs11Config, Pkcs11KeyService,
    PostgresKeyring, SCHEMA_VERSION, SchemaName, StoredCertification, record_certification,
};
use umbel_testkit_pg::PgCluster;

use crate::backends_pg::{
    SoftHsmEnv, assert_no_secrets_leaked, find_check, run_umbel_json, runtime_pool, toml_str,
};
use crate::support::memory::{MemoryProbe, NOW as MEM_NOW};
use crate::support::store::StoreProbe;
use crate::support::{self, Scripted, agent, call};

pub(super) const T0: i64 = MEM_NOW;
pub(super) const MEMORY_CANARY: &str = "CANARY-MOVE-MEM-9317-SECRET-PHRASE";

/// `store.lock_timeout_ms` for the handle-lock tests that also open PostgreSQL (#4652). Their
/// `STORE_BUSY` phases wait out this timeout, but PostgreSQL uses the same value for its pool wait
/// and its whole TCP, TLS and SCRAM handshake (phase 6 spec, sections 3.1 and 4.2). At 200 ms a
/// loaded runner's handshake ran out and `store-init` answered `STORE_UNAVAILABLE` before any lock
/// was taken. On an 8-core host at a load of 24 to 57, the three tests failed in every run at
/// 200 ms and at 2 s, and passed in five of five runs at 5 s, the store's default.
pub(super) const HANDLE_LOCK_PG_TIMEOUT_MS: u64 = 5_000;

pub(super) fn human(id: &str) -> Actor {
    Actor::new(ActorKind::Human).with_id(id)
}

pub(super) struct MoveTomlOpts<'a> {
    pub(super) main_backend: &'a str,
    pub(super) pg1: &'a PgCluster,
    pub(super) pg1_port_override: Option<u16>,
    pub(super) pg2: Option<&'a PgCluster>,
    pub(super) pg_keyring: Option<(&'a PgCluster, &'a SoftHsmEnv)>,
    pub(super) max_freeze_minutes: u64,
    pub(super) include_probes: bool,
}

pub(super) fn render_move_toml(opts: &MoveTomlOpts<'_>) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 10");
    let _ = writeln!(s, "default_space = \"main\"");
    let _ = writeln!(s, "\n[principal]");
    let _ = writeln!(s, "local_id = \"ada\"");
    let _ = writeln!(s, "\n[store]");
    let _ = writeln!(s, "max_freeze_minutes = {}", opts.max_freeze_minutes);

    let _ = writeln!(s, "\n[spaces.main]");
    if opts.main_backend != "embedded" {
        let _ = writeln!(s, "backend = {}", toml_str(opts.main_backend));
    }
    if opts.include_probes {
        let _ = writeln!(s, "[spaces.main.collections.notes]");
        let _ = writeln!(s, "root = \"spaces/main/notes\"");
    }

    let _ = writeln!(s, "\n[spaces.local]");
    let _ = writeln!(s, "title = \"Local embedded space\"");
    if opts.include_probes {
        let _ = writeln!(s, "[spaces.local.collections.notes]");
        let _ = writeln!(s, "root = \"spaces/local/notes\"");
    }

    write_pg_backend(&mut s, "pg1", opts.pg1, opts.pg1_port_override);
    if let Some(pg2) = opts.pg2 {
        write_pg_backend(&mut s, "pg2", pg2, None);
    }

    match opts.pg_keyring {
        Some((kr, hsm)) => {
            let _ = writeln!(s, "\n[keyring]");
            let _ = writeln!(s, "kind = \"postgres\"");
            let _ = writeln!(s, "host = {}", toml_str(kr.host()));
            let _ = writeln!(s, "port = {}", kr.port());
            let _ = writeln!(s, "database = {}", toml_str(kr.database()));
            let _ = writeln!(s, "user = {}", toml_str(kr.runtime().user()));
            let _ = writeln!(
                s,
                "password_file = {}",
                toml_str(&kr.runtime().password_file().display().to_string())
            );
            let _ = writeln!(s, "admin_user = {}", toml_str(kr.admin().user()));
            let _ = writeln!(
                s,
                "admin_password_file = {}",
                toml_str(&kr.admin().password_file().display().to_string())
            );
            let _ = writeln!(
                s,
                "ca_file = {}",
                toml_str(&kr.tls().ca_file().display().to_string())
            );
            let _ = writeln!(s, "\n[keyring.key_service]");
            let _ = writeln!(s, "kind = \"pkcs11\"");
            let _ = writeln!(
                s,
                "module = {}",
                toml_str(&hsm.module_path.display().to_string())
            );
            let _ = writeln!(s, "token_label = {}", toml_str(&hsm.token_label));
            let _ = writeln!(
                s,
                "pin_file = {}",
                toml_str(&hsm.pin_file.display().to_string())
            );
            let _ = writeln!(s, "deletion_delay_days = 0");
        }
        None => {
            let _ = writeln!(s, "\n[keyring]");
            let _ = writeln!(s, "kind = \"files\"");
        }
    }

    if opts.include_probes {
        s.push_str(
            r#"
[plugins]
enabled = ["sp", "mem"]

[plugins.sp]
source = "compiled:sp"

[plugins.sp.grants.content_write]
allow = ["main/*", "local/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*", "local/*"]
[plugins.sp.grants.records_write]
allow = ["main", "local"]
[plugins.sp.grants.index_write]
allow = ["main", "local"]
[plugins.sp.grants.graph_write]
allow = ["main", "local"]

[plugins.mem]
source = "compiled:mem"

[plugins.mem.grants.memory_write]
allow = ["main", "local"]
"#,
        );
    }
    s
}

fn write_pg_backend(s: &mut String, id: &str, cluster: &PgCluster, port_override: Option<u16>) {
    let _ = writeln!(s, "\n[backends.{id}]");
    let _ = writeln!(s, "kind = \"postgres\"");
    let _ = writeln!(s, "host = {}", toml_str(cluster.host()));
    let _ = writeln!(s, "port = {}", port_override.unwrap_or(cluster.port()));
    let _ = writeln!(s, "database = {}", toml_str(cluster.database()));
    let _ = writeln!(s, "user = {}", toml_str(cluster.runtime().user()));
    let _ = writeln!(
        s,
        "password_file = {}",
        toml_str(&cluster.runtime().password_file().display().to_string())
    );
    let _ = writeln!(s, "admin_user = {}", toml_str(cluster.admin().user()));
    let _ = writeln!(
        s,
        "admin_password_file = {}",
        toml_str(&cluster.admin().password_file().display().to_string())
    );
    let _ = writeln!(
        s,
        "ca_file = {}",
        toml_str(&cluster.tls().ca_file().display().to_string())
    );
}

pub(super) fn write_toml(ws: &Path, toml: &str) {
    std::fs::write(ws.join("umbel.toml"), toml).expect("write umbel.toml");
}

pub(super) fn seal_probes_at(dir: &Path, now_ms: i64) -> Host {
    HostBuilder::open(dir)
        .expect("open workspace")
        .with_compiled(sdk(StoreProbe::new()))
        .with_compiled(sdk(MemoryProbe::new()))
        .with_clock(fixed_clock(now_ms))
        .seal()
        .expect("seal host")
}

pub(super) async fn cli_probes_at(dir: &Path, args: &[&str], now_ms: i64) -> support::Run {
    support::cli_with(dir, args, Scripted::no_terminal(), |b| {
        b.with_compiled(sdk(StoreProbe::new()))
            .with_compiled(sdk(MemoryProbe::new()))
            .with_clock(fixed_clock(now_ms))
    })
    .await
}

pub(super) async fn call_as(
    host: &Host,
    actor: Actor,
    interface: Option<CommandInterface>,
    cmd: &str,
    input: Value,
) -> CommandResult<Value> {
    let mut ctx = host.context(actor);
    if let Some(iface) = interface {
        ctx = ctx.with_interface(iface);
    }
    host.registry().execute(cmd, input, Some(ctx)).await
}

pub(super) fn init_and_certify_backends(
    ws: &Path,
    opts_cli: &MoveTomlOpts<'_>,
    backends: &[&str],
    secrets: &[&str],
) {
    write_toml(ws, &render_move_toml(opts_cli));
    let (init_out, init_json) = run_umbel_json(ws, &["call", "store-init"]);
    assert_no_secrets_leaked(&init_out, secrets);
    assert!(
        init_out.status.success() && init_json["success"] == json!(true),
        "store-init failed: {init_json}"
    );
    // Record genuine `ATTEST_KEY`-signed `Space`-scope certification rows directly so the move
    // suite exercises full production MAC/column/scope verification without re-running the 211-case
    // conformance suite (`certify::` tests `store-certify` end-to-end in the same CI job).
    let keyring: std::sync::Arc<Keyring> = match opts_cli.pg_keyring {
        Some((kr, hsm)) => open_pg_keyring(kr, hsm),
        None => {
            let dir = ws.join("state/keys/keyring");
            let backend = FilesKeyring::open(&dir).expect("open files keyring");
            std::sync::Arc::new(Keyring::new(std::sync::Arc::new(backend)))
        }
    };
    for backend in backends {
        let cluster = match *backend {
            "pg1" => opts_cli.pg1,
            "pg2" => opts_cli.pg2.expect("pg2 cluster configured"),
            other => panic!("unknown test backend {other}"),
        };
        certify_cluster_with_scope(&keyring, cluster, CertificationScope::Space);
    }
}

pub(super) fn certify_cluster_with_scope(
    keyring: &Keyring,
    cluster: &PgCluster,
    scope: CertificationScope,
) {
    let attest_key = keyring
        .load_long_lived_key(ATTEST_KEY)
        .expect("load attest key after store-init");
    let (groups, cases) = scope.expected_suite_counts();
    let pool = runtime_pool(cluster);
    let server = pool.probe_server_info().expect("query server info");
    let cert = Certification {
        version: CERTIFICATION_REPORT_VERSION,
        scope,
        backend: CertifiedBackend {
            kind: BackendKind::Postgres,
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema: SCHEMA_VERSION,
        },
        server: Some(server.clone()),
        role: "runtime",
        suite: CertifiedSuite {
            store_traits: STORE_TRAITS_VERSION,
            suite_version: SUITE_VERSION,
            groups,
            cases,
        },
        outcome: "passed",
        failures: Vec::new(),
        skipped: Vec::new(),
        at: umbel_store::memory::format_instant(T0),
    };
    let signed = cert.sign(&*attest_key);
    let mac_str = signed["mac"].as_str().expect("signed mac");
    let hex = mac_str
        .strip_prefix("hmac-sha256:")
        .expect("hmac-sha256 prefix");
    let mut mac = Vec::with_capacity(32);
    let (pairs, _) = hex.as_bytes().as_chunks::<2>();
    for pair in pairs {
        let s = std::str::from_utf8(pair).expect("hex utf8");
        mac.push(u8::from_str_radix(s, 16).expect("hex byte"));
    }
    let report_json = serde_json::to_vec(&signed).expect("serialize signed certification");
    record_certification(
        &pool,
        &StoredCertification {
            crate_name: CRATE_NAME.to_owned(),
            crate_version: CRATE_VERSION.to_owned(),
            schema_version: SCHEMA_VERSION,
            server_product: server.product,
            server_major: server.major,
            suite_version: SUITE_VERSION,
            system_identifier: server.system_identifier,
            outcome: "passed".to_owned(),
            report_json,
            mac,
            recorded_at: T0,
        },
    )
    .expect("record signed certification");
}

pub(super) struct SeededIds {
    pub(super) mem_shared: String,
    pub(super) mem_private_ada: String,
    pub(super) mem_private_cy: String,
    pub(super) mem_forgotten: String,
}

/// Seed documents, lexical index, graph, plugin record, multi-principal memory (with canary across
/// three distinct principals: `ada`, `bo`, `cy`), a forgotten memory tombstone, and an
/// acknowledged event cursor in `space`.
pub(super) async fn seed_rich_space(host: &Host, space: &str) -> SeededIds {
    for (id, text, access) in [
        (
            "notes/alpha",
            "alpha handbook checklist for moving spaces cleanly",
            json!(["space"]),
        ),
        (
            "notes/beta",
            "beta private specification note for Ada only",
            json!(["principal:human:ada"]),
        ),
        (
            "notes/gamma",
            "gamma private design note for Cy only",
            json!(["principal:human:cy"]),
        ),
    ] {
        let r = call(
            host,
            agent("writer"),
            "sp-write",
            json!({
                "space": space,
                "op": "doc-put",
                "args": { "id": id, "text": text, "access": access }
            }),
        )
        .await;
        assert!(r.success, "doc-put {id} failed: {r:?}");
    }

    let rec = call(
        host,
        agent("writer"),
        "sp-write",
        json!({
            "space": space,
            "op": "record-put",
            "args": {
                "ns": "notes",
                "kind": "tag",
                "id": "t1",
                "body": { "label": "migration-ready" },
                "access": ["space"]
            }
        }),
    )
    .await;
    assert!(rec.success, "record-put failed: {rec:?}");

    let idx = call(
        host,
        agent("writer"),
        "sp-write",
        json!({
            "space": space,
            "op": "index-replace",
            "args": {
                "id": "notes/alpha",
                "text": "alpha handbook checklist for moving spaces cleanly",
                "applied": 4
            }
        }),
    )
    .await;
    assert!(idx.success, "index-replace failed: {idx:?}");

    let graph = call(
        host,
        agent("writer"),
        "sp-write",
        json!({
            "space": space,
            "op": "graph-apply",
            "args": {
                "applied": 4,
                "edges": [{
                    "from": "notes/alpha",
                    "to": "notes/beta",
                    "kind": "references",
                    "access": ["space"]
                }]
            }
        }),
    )
    .await;
    assert!(graph.success, "graph-apply failed: {graph:?}");

    let space_canary = if space == "main" {
        MEMORY_CANARY.to_owned()
    } else {
        format!("CANARY-OTHER-SPACE-{space}-9317")
    };
    let m1 = call(
        host,
        human("ada"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 1,
                "share": "space",
                "subject": "move-shared-pref",
                "text": format!("Shared memory with canary {space_canary} for everyone."),
                "tags": ["prefs", "moves"]
            }
        }),
    )
    .await;
    assert!(m1.success, "mem-remember shared failed: {m1:?}");
    let mem_shared = m1.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let m2 = call(
        host,
        human("ada"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 2,
                "share": "private",
                "subject": "move-private-ada",
                "text": "Ada private memory that Bo and Cy must not see.",
                "tags": ["private"]
            }
        }),
    )
    .await;
    assert!(m2.success, "mem-remember private ada failed: {m2:?}");
    let mem_private_ada = m2.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let m_cy = call(
        host,
        human("cy"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 4,
                "share": "private",
                "subject": "move-private-cy",
                "text": "Cy private memory that Ada and Bo must not see.",
                "tags": ["private"]
            }
        }),
    )
    .await;
    assert!(m_cy.success, "mem-remember private cy failed: {m_cy:?}");
    let mem_private_cy = m_cy.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let m3 = call(
        host,
        human("ada"),
        "mem-remember",
        json!({
            "space": space,
            "args": {
                "n": 3,
                "subject": "move-erased",
                "text": "Temporary note to forget before move.",
                "tags": ["temp"],
                "captureKey": "cap/move-forget-1"
            }
        }),
    )
    .await;
    assert!(m3.success, "mem-remember 3 failed: {m3:?}");
    let mem_forgotten = m3.data.unwrap()["ids"][0].as_str().unwrap().to_owned();

    let forget = call(
        host,
        human("ada"),
        "mem-change",
        json!({
            "space": space,
            "args": { "op": "forget", "ids": [mem_forgotten] }
        }),
    )
    .await;
    assert!(forget.success, "forget failed: {forget:?}");

    // Read events and acknowledge a cursor so we verify events + cursors are byte-identical.
    let ev = call(host, human("ada"), "event-list", json!({ "space": space })).await;
    assert!(ev.success, "event-list failed: {ev:?}");
    let ev_data = ev.data.as_ref().unwrap();
    let events_arr = ev_data["events"].as_array().unwrap();
    assert!(!events_arr.is_empty(), "expected projected events");
    let cursor = ev_data["cursor"].as_str().expect("event-list cursor");
    let ack = call(
        host,
        human("ada"),
        "event-ack",
        json!({
            "space": space,
            "consumer": "move-test-consumer",
            "cursor": cursor
        }),
    )
    .await;
    assert!(ack.success, "event-ack failed: {ack:?}");

    SeededIds {
        mem_shared,
        mem_private_ada,
        mem_private_cy,
        mem_forgotten,
    }
}

/// Capture deterministic answers across documents, lexical search, graph, records, memory recall
/// for three distinct readers (`ada`, `bo`, `cy`), `event-list`, and `space-list` to assert
/// byte-for-byte identity after switch.
pub(super) async fn snapshot_space_answers(host: &Host, space: &str, ids: &SeededIds) -> Value {
    let mut readers_map = serde_json::Map::new();
    for reader in ["ada", "bo", "cy"] {
        let doc_alpha = call(
            host,
            human(reader),
            "sp-read",
            json!({ "space": space, "op": "doc-get", "args": { "id": "notes/alpha" } }),
        )
        .await;
        assert!(
            doc_alpha.success,
            "doc-get alpha as {reader} failed: {doc_alpha:?}"
        );

        let doc_beta = call(
            host,
            human(reader),
            "sp-read",
            json!({ "space": space, "op": "doc-get", "args": { "id": "notes/beta" } }),
        )
        .await;
        assert!(
            doc_beta.success,
            "doc-get beta as {reader} failed: {doc_beta:?}"
        );

        let doc_gamma = call(
            host,
            human(reader),
            "sp-read",
            json!({ "space": space, "op": "doc-get", "args": { "id": "notes/gamma" } }),
        )
        .await;
        assert!(
            doc_gamma.success,
            "doc-get gamma as {reader} failed: {doc_gamma:?}"
        );

        let search = call(
            host,
            human(reader),
            "sp-read",
            json!({ "space": space, "op": "index-search-scores", "args": { "text": "handbook checklist" } }),
        )
        .await;
        assert!(
            search.success,
            "index-search as {reader} failed: {search:?}"
        );

        let graph = call(
            host,
            human(reader),
            "sp-read",
            json!({ "space": space, "op": "graph-neighbors", "args": { "node": "notes/alpha" } }),
        )
        .await;
        assert!(
            graph.success,
            "graph-neighbors as {reader} failed: {graph:?}"
        );

        let rec = call(
            host,
            human(reader),
            "sp-read",
            json!({ "space": space, "op": "record-get", "args": { "kind": "tag", "id": "t1" } }),
        )
        .await;
        assert!(rec.success, "record-get as {reader} failed: {rec:?}");

        let mem_show_shared = call(
            host,
            human(reader),
            "mem-read",
            json!({ "space": space, "args": { "op": "show", "id": ids.mem_shared } }),
        )
        .await;
        assert!(
            mem_show_shared.success,
            "mem show shared as {reader} failed: {mem_show_shared:?}"
        );

        let mem_show_ada = call(
            host,
            human(reader),
            "mem-read",
            json!({ "space": space, "args": { "op": "show", "id": ids.mem_private_ada } }),
        )
        .await;
        let mem_show_cy = call(
            host,
            human(reader),
            "mem-read",
            json!({ "space": space, "args": { "op": "show", "id": ids.mem_private_cy } }),
        )
        .await;

        let mem_recall_canary = call(
            host,
            human(reader),
            "mem-read",
            json!({ "space": space, "args": { "op": "recall", "query": "canary" } }),
        )
        .await;
        assert!(
            mem_recall_canary.success,
            "mem recall canary as {reader} failed: {mem_recall_canary:?}"
        );

        let mem_recall_private = call(
            host,
            human(reader),
            "mem-read",
            json!({ "space": space, "args": { "op": "recall", "query": "private" } }),
        )
        .await;
        assert!(
            mem_recall_private.success,
            "mem recall private as {reader} failed: {mem_recall_private:?}"
        );

        readers_map.insert(
            reader.to_owned(),
            json!({
                "docAlpha": doc_alpha.data,
                "docBeta": doc_beta.data,
                "docGamma": doc_gamma.data,
                "search": search.data,
                "graph": graph.data,
                "record": rec.data,
                "memShowShared": mem_show_shared.data,
                "memShowPrivateAda": {
                    "success": mem_show_ada.success,
                    "data": mem_show_ada.data,
                    "code": mem_show_ada.error.as_ref().map(|e| e.code.as_str()),
                },
                "memShowPrivateCy": {
                    "success": mem_show_cy.success,
                    "data": mem_show_cy.data,
                    "code": mem_show_cy.error.as_ref().map(|e| e.code.as_str()),
                },
                "memRecallCanary": mem_recall_canary.data,
                "memRecallPrivate": mem_recall_private.data,
            }),
        );
    }

    let events = call(host, human("ada"), "event-list", json!({ "space": space })).await;
    assert!(events.success, "event-list failed: {events:?}");

    let events_cursor = call(
        host,
        human("ada"),
        "event-list",
        json!({ "space": space, "consumer": "move-test-consumer" }),
    )
    .await;
    assert!(
        events_cursor.success,
        "event-list consumer failed: {events_cursor:?}"
    );

    let spaces = call(host, human("ada"), "space-list", json!({})).await;
    assert!(spaces.success, "space-list failed: {spaces:?}");
    let target_space_entry = spaces
        .data
        .as_ref()
        .and_then(|d| d["spaces"].as_array())
        .and_then(|arr| arr.iter().find(|s| s["id"] == json!(space)))
        .cloned()
        .expect("target space present in space-list");

    json!({
        "readers": Value::Object(readers_map),
        "events": events.data,
        "eventsCursor": events_cursor.data,
        "spaceListEntry": target_space_entry,
    })
}

/// Snapshot the pre-move host-owned entries in `state/spaces/<space>` (excluding embedded store
/// entries `store`, `index`, `frozen.json`, `move.json`, and `move.lock`) so retirement tests
/// compare against the exact pre-move host-owned inventory.
pub(super) fn snapshot_host_root_entries(ws: &Path, space: &str) -> BTreeSet<String> {
    let space_dir = ws.join("state").join("spaces").join(space);
    let embedded_owned = [
        "store",
        "index",
        "frozen.json",
        "move.json",
        "move.lock",
        "handle.lock",
    ];
    std::fs::read_dir(&space_dir)
        .expect("read space_dir before move")
        .map(|res| {
            res.expect("read space_dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| !embedded_owned.contains(&name.as_str()))
        .collect()
}

/// Assert retiring an embedded space leaves ONLY `move.json` (`state: "retired"`,
/// `aborted: false`), the exact pre-move host-owned entries (such as `events.jsonl`, `events.idx`,
/// `events.vis.sqlite3`, `cursors/`, `pending/`, `projection.lock`), and optional `move.lock` —
/// with zero `store/`, `index/`, `frozen.json`, or newly introduced entries remaining (D240).
pub(super) fn assert_embedded_retired_only_mark(
    ws: &Path,
    space: &str,
    expected_target: &str,
    pre_move_host_entries: &BTreeSet<String>,
) {
    let space_dir = ws.join("state").join("spaces").join(space);
    let move_path = space_dir.join("move.json");
    assert!(move_path.is_file(), "move.json must exist after retire");
    let mf: Value = serde_json::from_slice(&std::fs::read(&move_path).expect("read move.json"))
        .expect("parse move.json");
    assert_eq!(mf["state"], json!("retired"), "move.json not retired: {mf}");
    assert!(
        !mf["aborted"].as_bool().unwrap_or(false),
        "move.json aborted: {mf}"
    );
    assert_eq!(mf["targetBackend"], json!(expected_target));

    let entries: BTreeSet<String> = std::fs::read_dir(&space_dir)
        .expect("read space_dir")
        .map(|res| {
            res.expect("read space_dir entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    let mut expected_max: BTreeSet<String> = pre_move_host_entries.clone();
    expected_max.insert("move.json".to_owned());
    expected_max.insert("move.lock".to_owned());
    expected_max.insert("handle.lock".to_owned());
    let unexpected: Vec<_> = entries.difference(&expected_max).cloned().collect();
    assert!(
        unexpected.is_empty(),
        "retired embedded space root must contain only move.json, pre-move host-owned entries ({pre_move_host_entries:?}), and optional move.lock; found unexpected entries: {unexpected:?} (all: {entries:?})"
    );
    let missing_host: Vec<_> = pre_move_host_entries
        .difference(&entries)
        .cloned()
        .collect();
    assert!(
        missing_host.is_empty(),
        "retiring embedded space removed pre-move host-owned entries: {missing_host:?} (all: {entries:?})"
    );
    assert!(
        entries.contains("move.json"),
        "move.json missing from {entries:?}"
    );
    assert!(
        !entries.contains("store")
            && !entries.contains("index")
            && !entries.contains("frozen.json"),
        "retired embedded space still contains store/index/frozen: {entries:?}"
    );
}

/// Capture exact raw file bytes of `events.jsonl` and every file under `cursors/` so tests assert
/// byte-for-byte host-state preservation across backend switches.
pub(super) fn snapshot_host_state_bytes(ws: &Path, space: &str) -> BTreeMap<String, Vec<u8>> {
    let space_dir = ws.join("state").join("spaces").join(space);
    let mut out = BTreeMap::new();
    let events_path = space_dir.join("events.jsonl");
    out.insert(
        "events.jsonl".to_owned(),
        std::fs::read(&events_path).expect("read events.jsonl"),
    );
    let cursors_dir = space_dir.join("cursors");
    if cursors_dir.is_dir() {
        for entry in std::fs::read_dir(&cursors_dir).expect("read cursors dir") {
            let entry = entry.expect("cursor dir entry");
            let ft = entry.file_type().expect("cursor file type");
            if ft.is_file() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let bytes = std::fs::read(entry.path()).expect("read cursor file");
                out.insert(format!("cursors/{name}"), bytes);
            }
        }
    }
    out
}

/// Capture a real 32-byte live cryptographic record key from `state/spaces/<space>/store/memory.keys`
/// before retirement and assert those exact random bytes ARE present on disk inside `memory.keys`
/// (positive control for [`assert_bytes_absent_in_tree`]).
pub(super) fn capture_embedded_on_disk_secret_sample(ws: &Path, space: &str) -> Vec<u8> {
    let keys_path = ws
        .join("state")
        .join("spaces")
        .join(space)
        .join("store")
        .join("memory.keys");
    let exported =
        umbel_store_embedded::read_keyfile_entries(&keys_path, None, Duration::from_secs(5))
            .expect("read embedded memory.keys entries before retire");
    let sample = exported
        .entries
        .values()
        .find_map(|entry| match entry {
            umbel_store_embedded::ExportedKeyEntry::Live(raw) => Some(raw.as_bytes().to_vec()),
            umbel_store_embedded::ExportedKeyEntry::Destroyed { .. } => None,
        })
        .expect("at least one live record key in embedded memory.keys before retire");
    assert_eq!(sample.len(), 32);
    let hits = find_bytes_in_tree(&ws.join("state"), &sample);
    assert!(
        hits.iter().any(|p| p.ends_with("memory.keys")),
        "positive control failed: captured live key bytes not found in memory.keys (hits: {hits:?})"
    );
    sample
}

fn find_bytes_in_tree(dir: &Path, needle: &[u8]) -> Vec<String> {
    fn walk(path: &Path, needle: &[u8], hits: &mut Vec<String>) {
        let entries = std::fs::read_dir(path)
            .unwrap_or_else(|err| panic!("failed to read_dir {}: {err}", path.display()));
        for entry in entries {
            let entry = entry.unwrap_or_else(|err| {
                panic!("failed to read dir entry under {}: {err}", path.display())
            });
            let p = entry.path();
            let ft = entry
                .file_type()
                .unwrap_or_else(|err| panic!("failed to stat {}: {err}", p.display()));
            if ft.is_dir() {
                walk(&p, needle, hits);
            } else if ft.is_file() {
                let bytes = std::fs::read(&p)
                    .unwrap_or_else(|err| panic!("failed to read {}: {err}", p.display()));
                if bytes.windows(needle.len()).any(|w| w == needle) {
                    hits.push(p.display().to_string());
                }
            }
        }
    }
    let mut hits = Vec::new();
    walk(dir, needle, &mut hits);
    hits
}

/// Assert `needle` does not appear in any file under `dir`, failing immediately on any read error.
pub(super) fn assert_bytes_absent_in_tree(dir: &Path, needle: &[u8]) {
    let hits = find_bytes_in_tree(dir, needle);
    assert!(
        hits.is_empty(),
        "unexpected canary bytes found under {}: {hits:?}",
        dir.display()
    );
}

/// Query row count of `<schema>.<table>` on `cluster` as superuser (bypassing RLS).
pub(super) fn pg_table_count(cluster: &PgCluster, schema: &SchemaName, table: &str) -> u64 {
    let out = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!("SELECT COUNT(*) FROM {}.{table};", schema.as_str()),
        )
        .unwrap_or_else(|err| panic!("query count {}.{table}: {err}", schema.as_str()));
    out.trim()
        .parse()
        .unwrap_or_else(|err| panic!("parse count `{out}`: {err}"))
}

/// Assert a retired PostgreSQL space has `retired_complete = true`, zero rows in `documents`,
/// `memory_records`, and `memory_keys`, and its `old_epoch` key is no longer available in the
/// keyring.
pub(super) fn assert_pg_retired_clean(
    cluster: &PgCluster,
    keyring: &Keyring,
    backend_id: &str,
    schema: &SchemaName,
    old_epoch: u64,
) {
    let retired = cluster
        .run_sql_socket(
            cluster.superuser(),
            cluster.database(),
            &format!(
                "SELECT retired_complete FROM {}.head WHERE id = 1;",
                schema.as_str()
            ),
        )
        .expect("query retired_complete");
    assert_eq!(retired.trim(), "t", "expected retired_complete = t");
    for table in ["documents", "memory_records", "memory_keys"] {
        assert_eq!(
            pg_table_count(cluster, schema, table),
            0,
            "retired PG backend `{backend_id}` still has rows in {}.{table}",
            schema.as_str()
        );
    }
    let ep_res = keyring
        .backend()
        .load_epoch_key(backend_id, schema.as_str(), old_epoch);
    assert!(
        ep_res.is_err(),
        "old epoch {old_epoch} on `{backend_id}` must be unavailable after retirement"
    );
}

/// Spawn `umbel` with a deterministic pause barrier (`UMBEL_TEST_MOVE_PAUSE_POINT` +
/// `UMBEL_TEST_MOVE_PAUSE_DIR`) and wait up to 15s for `<pause_point>.ready` to appear while the
/// child remains actively alive.
pub(super) fn spawn_umbel_paused(
    workspace: &Path,
    args: &[&str],
    pause_point: &str,
    pause_dir: &Path,
    clock_ms: Option<i64>,
) -> (Child, PathBuf) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_umbel"));
    cmd.arg("--workspace")
        .arg(workspace)
        .args(args)
        .env("UMBEL_TEST_MOVE_PAUSE_POINT", pause_point)
        .env("UMBEL_TEST_MOVE_PAUSE_DIR", pause_dir)
        .env_remove("UMBEL_CONFORMANCE_WRITER")
        .env_remove("UMBEL_TEST_CRASH_AT")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(ms) = clock_ms {
        cmd.env("UMBEL_TEST_CLOCK", ms.to_string());
    }
    let mut child = cmd.spawn().expect("spawn paused umbel child");
    let ready = pause_dir.join(format!("{pause_point}.ready"));
    let go = pause_dir.join(format!("{pause_point}.go"));
    let deadline = Instant::now() + Duration::from_secs(15);
    while !ready.exists() {
        if let Some(status) = child.try_wait().expect("poll paused child") {
            let output = child.wait_with_output().expect("collect failed child");
            panic!(
                "umbel child exited early ({status}) before reaching `{pause_point}`:\nstdout:\n{}\nstderr:\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for paused child to reach `{pause_point}`"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    (child, go)
}

/// Compiled test plugin exposing `memory-erase` (guarded by `confirm = "require-human"` and
/// `person = { cli = "verified", mcp = "verified" }`) + `memory-erase-preview` so move tests
/// exercise the real authorized `memory-erase` path during a freeze.
pub(super) struct EraseProbe;

impl umbel_sdk::Plugin for EraseProbe {
    fn manifest(&self) -> &'static str {
        r#"manifest_version = 9
protocol = 1

[plugin]
id = "eraseprobe"
title = "Erase probe"
version = "0.1.0"
description = "Exercises authorized memory-erase during move freeze tests."
kind = "compiled"
domains = ["memory"]

[[grants]]
name = "memory_write"
required = true
reason = "Erase memory during move freeze test."

[[grants]]
name = "memory"
required = true
reason = "Inspect memory during move freeze test."

[[commands]]
name = "memory-erase"
description = "Authorized memory erase for move freeze testing."
effects = ["store-write"]
input_schema = { type = "object", properties = { space = { type = "string" }, principal = { type = "string" }, ids = { type = "array", items = { type = "string" } }, dryRun = { type = "boolean" }, plan = { type = "string" }, confirm = { type = "boolean" } }, required = ["principal"], additionalProperties = false }
confirm_prompt = "Erase memory records?"
confirm = "require-human"
person = { cli = "verified", mcp = "verified" }
expose = { mcp = true, agent = false, cli = true }
confirm_preview = "memory-erase-preview"
journal = { mode = "digest", keep = ["space", "principal", "ids", "dryRun", "plan", "confirm"] }

[[commands]]
name = "memory-erase-preview"
description = "Preview a memory erase."
effects = ["inspect"]
input_schema = { type = "object", properties = { space = { type = "string" }, principal = { type = "string" }, ids = { type = "array", items = { type = "string" } }, dryRun = { type = "boolean" }, plan = { type = "string" }, confirm = { type = "boolean" } }, required = ["principal"], additionalProperties = false }
returns = { type = "object", properties = { preview = { type = "string" } }, required = ["preview"], additionalProperties = false }
expose = { mcp = true, agent = false, cli = true }
journal = { mode = "digest", keep = ["space", "principal", "ids", "dryRun", "plan", "confirm"] }
"#
    }

    fn handle(&self, name: &str, input: Value, cx: &mut umbel_sdk::Cx) -> umbel_sdk::Outcome {
        let space = input.get("space").and_then(Value::as_str).unwrap_or("main");
        let ids = input.get("ids").and_then(Value::as_array).map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        });
        let call = umbel_sdk::EraseCall {
            principal: input
                .get("principal")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            ids,
            dry_run: input.get("dryRun").and_then(Value::as_bool).unwrap_or(true),
            plan: input.get("plan").and_then(Value::as_str).map(str::to_owned),
            request: None,
        };
        match name {
            "memory-erase" => match cx.memory_erase(space, call) {
                Ok(umbel_sdk::EraseAnswer::Planned { count, plan }) => {
                    umbel_sdk::success(json!({ "kind": "planned", "count": count, "plan": plan }))
                }
                Ok(other) => umbel_sdk::success(json!({ "result": format!("{other:?}") })),
                Err(err) => crate::support::memory::refused(&err),
            },
            "memory-erase-preview" => match cx.memory_erase_preview(space, call) {
                Ok(preview) => umbel_sdk::success(json!({
                    "preview": format!("Erase {:?} records", preview.count)
                })),
                Err(err) => crate::support::memory::refused(&err),
            },
            other => umbel_sdk::failure("NOT_FOUND", other, "Unknown eraseprobe command."),
        }
    }
}

pub(super) fn open_pg_keyring(kr_cluster: &PgCluster, hsm: &SoftHsmEnv) -> std::sync::Arc<Keyring> {
    let pool = runtime_pool(kr_cluster);
    let ks = std::sync::Arc::new(
        Pkcs11KeyService::open(Pkcs11Config {
            module_path: hsm.module_path.clone(),
            token_label: hsm.token_label.clone(),
            pin: zeroize::Zeroizing::new(hsm.pin.clone()),
            deletion_delay_days: 0,
        })
        .expect("open PKCS#11 key service"),
    );
    std::sync::Arc::new(Keyring::new(std::sync::Arc::new(PostgresKeyring::new(
        pool, ks,
    ))))
}

pub(super) fn space_schema_name(keyring: &Keyring, space_id: &str) -> SchemaName {
    let naming = keyring
        .load_long_lived_key(umbel_store_postgres::NAMING_KEY)
        .expect("load naming key");
    SchemaName::for_space(&naming, space_id)
}

/// Spawn the real `umbel` binary configured to abort at `crash_at`, asserting that the child
/// aborted at the exact requested crash point and leaked no secrets.
pub(super) fn spawn_umbel_crash(
    workspace: &Path,
    args: &[&str],
    crash_at: &str,
    clock_ms: Option<i64>,
    secrets: &[&str],
) -> Output {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_umbel"));
    cmd.arg("--workspace")
        .arg(workspace)
        .args(args)
        .env("UMBEL_TEST_CRASH_AT", crash_at)
        .env_remove("UMBEL_CONFORMANCE_WRITER");
    if let Some(ms) = clock_ms {
        cmd.env("UMBEL_TEST_CLOCK", ms.to_string());
    }
    let output = cmd.output().expect("spawn umbel crash child");
    assert_no_secrets_leaked(&output, secrets);
    assert!(
        !output.status.success(),
        "expected child to abort at `{crash_at}`, but exited {:?}\nstdout:\n{}\nstderr:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    let marker = format!("UMBEL-CRASH-AT {crash_at}");
    assert!(
        stderr.contains(&marker),
        "child exited {:?} without expected `{marker}`:\nstdout:\n{}\nstderr:\n{stderr}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
    );
    output
}

pub(super) fn run_umbel_json_at(
    workspace: &Path,
    args: &[&str],
    clock_ms: Option<i64>,
) -> (Output, Value) {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_umbel"));
    cmd.arg("--workspace")
        .arg(workspace)
        .args(args)
        .env_remove("UMBEL_CONFORMANCE_WRITER")
        .env_remove("UMBEL_TEST_CRASH_AT");
    if let Some(ms) = clock_ms {
        cmd.env("UMBEL_TEST_CLOCK", ms.to_string());
    }
    let output = cmd.output().expect("spawn umbel binary");
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed: Value = serde_json::from_str(&stdout).unwrap_or_else(|err| {
        panic!(
            "umbel {:?} did not emit valid JSON ({err}):\nstatus: {}\nstdout:\n{stdout}\nstderr:\n{}",
            args,
            output.status,
            String::from_utf8_lossy(&output.stderr)
        )
    });
    (output, parsed)
}

pub(super) fn doctor_moves_check(ws: &Path, clock_ms: Option<i64>) -> Value {
    let (_, doc) = run_umbel_json_at(ws, &["call", "workspace-doctor"], clock_ms);
    find_check(&doc, "spaces.moves").clone()
}

/// Structural test verifier for tests that open a moved embedded space directly via
/// `EmbeddedBackend::new` / `SqliteMemoryStore::open` / `TantivyIndex::open` (bypassing `Host`,
/// which attaches the real keyring-backed HMAC verifier; `#266`).
pub(super) fn test_move_record_verifier() -> umbel_store_embedded::MoveRecordVerifier {
    std::sync::Arc::new(|_space, store_id, raw| {
        let v: Value = serde_json::from_str(raw)
            .map_err(|e| umbel_store::StoreError::Corrupt(format!("move_record json: {e}")))?;
        let is_target = v
            .get("to")
            .and_then(|to| to.get("storeId"))
            .and_then(Value::as_str)
            == Some(store_id);
        let is_source_retire = v
            .get("from")
            .and_then(|from| from.get("storeId"))
            .and_then(Value::as_str)
            == Some(store_id)
            && matches!(
                v.get("state").and_then(Value::as_str),
                Some("switched" | "retired")
            );
        if !is_target && !is_source_retire {
            return Err(umbel_store::StoreError::Corrupt(
                "move_record storeId mismatch".to_owned(),
            ));
        }
        Ok(())
    })
}
