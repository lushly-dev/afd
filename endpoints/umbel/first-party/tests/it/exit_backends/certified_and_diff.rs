//! Exit points 1 and 2 (phase 6 specification, section 9):
//! - **Point 1 (Certified):** uncertified PostgreSQL space answers `STORE_BACKEND_UNCERTIFIED`
//!   while embedded stays usable; `umbel-first-party call store-certify` runs the full 38-group /
//!   251-case suite as the runtime role and records the MAC-signed `scope = "full"` report in
//!   `umbel_meta.certifications`; a single-byte tamper of either `report_json` or `mac` fails
//!   verification with `STORE_CORRUPT`. The companion embedded backend conformance run and its
//!   stored signed report (`UMBEL_CERTIFICATION_OUT`) run in `umbel.yml`'s `knowledge` job
//!   (`store-embedded/tests/it/conformance.rs`).
//! - **Point 2 (The same answers):** identical multi-reader knowledge, memory, and `knowledge-eval`
//!   results through the real `umbel-first-party` host on embedded and PostgreSQL cleanly and
//!   mid-rotation (rows split across epochs 1 and 2), beside `umbel-store-postgres`'s full
//!   2,000-doc / 5,000-memory / 220-query `differential.rs` in the same `backends` job.

use std::fmt::Write as _;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};

use afd::{Actor, ActorKind, Clock};
use serde_json::{Value, json};
use umbel::HostBuilder;
use umbel::plugins::sdk;
use umbel_store::admin::KeyAdmin as _;
use umbel_store::conformance::{CertificationScope, SUITE_VERSION};
use umbel_store_postgres::{
    Keyring, NAMING_KEY, PgKeyAdmin, Pkcs11Config, Pkcs11KeyService, PostgresKeyring, SchemaName,
};
use umbel_testkit_pg::PgCluster;
use zeroize::Zeroizing;

use super::fixture::{
    SoftHsmEnv, assert_no_secrets_leaked, conformance_failure_summary, render_pg_backend_table,
    render_pg_keyring_table, run_first_party_json, run_first_party_json_redacted,
    run_with_isolated_softhsm, runtime_pool, seed_signed_certification,
};
use crate::support::{self, hosted};

const T0: i64 = 1_796_083_200_000;

fn single_pg_toml(
    content: &PgCluster,
    keyring: &PgCluster,
    hsm: &SoftHsmEnv,
    alpha_on_pg: bool,
) -> String {
    let mut s = String::new();
    let _ = writeln!(s, "config_version = 10");
    let _ = writeln!(s, "default_space = \"alpha\"");
    let _ = writeln!(s, "\n[principal]");
    let _ = writeln!(s, "local_id = \"ada\"");
    let _ = writeln!(s, "\n[access.groups.eng]");
    let _ = writeln!(s, "members = [\"human:ada\", \"human:cy\"]");
    let _ = writeln!(s, "\n[spaces.alpha]");
    if alpha_on_pg {
        let _ = writeln!(s, "backend = \"main\"");
    }
    let _ = writeln!(s, "[spaces.alpha.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/alpha/handbook\"");
    let _ = writeln!(s, "[spaces.alpha.collections.eval]");
    let _ = writeln!(s, "root = \"spaces/alpha/eval\"");
    let _ = writeln!(s, "\n[spaces.beta]");
    let _ = writeln!(s, "[spaces.beta.collections.handbook]");
    let _ = writeln!(s, "root = \"spaces/beta/handbook\"");
    if alpha_on_pg {
        let _ = writeln!(
            s,
            "\n{}",
            render_pg_backend_table("main", content, None, 24, 30)
        );
        let _ = writeln!(s, "\n{}", render_pg_keyring_table(keyring, hsm, 7));
    }
    let _ = writeln!(
        s,
        r#"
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

[plugins.memory]
source = "compiled:memory"
[plugins.memory.grants.memory_write]
allow = ["alpha", "beta"]
writers = ["principal:human:ada", "principal:human:bo"]
agents_may_share = true
"#
    );
    s
}

#[test]
fn point1_certified_embedded_and_postgres_with_mac_and_uncertified_refusal() {
    run_with_isolated_softhsm(
        "exit_backends::certified_and_diff::point1_certified_embedded_and_postgres_with_mac_and_uncertified_refusal",
        |hsm| {
            let content = PgCluster::start().expect("start content cluster");
            let keyring = PgCluster::start().expect("start keyring cluster");
            let secrets = [
                content.runtime().password(),
                content.admin().password(),
                keyring.runtime().password(),
                keyring.admin().password(),
                hsm.pin.as_str(),
            ];

            let ws = tempfile::tempdir().unwrap();
            std::fs::write(
                ws.path().join("umbel.toml"),
                single_pg_toml(&content, &keyring, &hsm, true),
            )
            .unwrap();

            // 1. Initialize PostgreSQL schemas + keyring.
            let (init_out, init_json) =
                run_first_party_json(ws.path(), &["call", "store-init"], &[]);
            assert_no_secrets_leaked(&init_out, &secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );

            // 2. Uncertified PostgreSQL space answers `STORE_BACKEND_UNCERTIFIED`, while
            //    embedded space `beta` stays usable.
            let (_uncert_out, uncert_json) =
                run_first_party_json(ws.path(), &["call", "knowledge-list", "space=alpha"], &[]);
            assert_eq!(uncert_json["success"], json!(false));
            assert_eq!(
                uncert_json["error"]["code"],
                json!("STORE_BACKEND_UNCERTIFIED")
            );
            let (beta_out, beta_json) =
                run_first_party_json(ws.path(), &["call", "knowledge-list", "space=beta"], &[]);
            assert!(
                beta_out.status.success() && beta_json["success"] == json!(true),
                "embedded space beta must stay usable before PG certification: {beta_json}"
            );

            // 3. `store-certify` runs the full suite as the runtime role and records the signed
            //    report in `umbel_meta.certifications`.
            let (suite_out, suite_json) = run_first_party_json_redacted(
                ws.path(),
                &["call", "store-certify", "backend=main"],
                &[],
            );
            assert_no_secrets_leaked(&suite_out, &secrets);
            assert!(
                suite_out.status.success() && suite_json["success"] == json!(true),
                "store-certify failed ({}; the rest withheld: it carries the report MAC)",
                conformance_failure_summary(&suite_out, &suite_json)
            );
            let data = &suite_json["data"];
            assert_eq!(data["backend"], json!("main"));
            assert_eq!(data["outcome"], json!("passed"));
            assert_eq!(data["scope"], json!("full"));
            assert_eq!(data["suite"]["groups"], json!(38));
            assert_eq!(data["suite"]["cases"], json!(251));
            assert_eq!(data["suite"]["storeTraits"], json!(4));
            assert_eq!(data["suite"]["suiteVersion"], json!(SUITE_VERSION));
            assert!(
                data["mac"]
                    .as_str()
                    .is_some_and(|s| s.starts_with("hmac-sha256:")),
                "store-certify must return HMAC-SHA256 MAC"
            );
            assert!(
                data["failures"].as_array().is_some_and(Vec::is_empty),
                "store-certify must have 0 failures"
            );
            assert!(
                data["skipped"].as_array().is_some_and(Vec::is_empty),
                "store-certify must have 0 skips"
            );

            // Confirm forced RLS hides `umbel_meta.certifications` from plain runtime queries,
            // while the superuser sees the stored row, and `alpha` now opens cleanly.
            let rls_hidden = content
                .run_sql_tcp(
                    content.runtime(),
                    "SELECT count(*) FROM umbel_meta.certifications;",
                )
                .expect("plain runtime select under forced RLS");
            assert_eq!(
                rls_hidden.trim(),
                "0",
                "forced RLS must hide certifications without app.umbel_admin"
            );
            let stored_row = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT outcome || '|' || suite_version || '|' || octet_length(mac) FROM umbel_meta.certifications ORDER BY recorded_at DESC LIMIT 1;",
                )
                .expect("read stored certification as superuser");
            let stored_parts: Vec<&str> = stored_row.trim().split('|').collect();
            assert_eq!(
                stored_parts.len(),
                3,
                "unexpected certification row: {stored_row:?}"
            );
            assert_eq!(stored_parts[0], "passed", "stored outcome: {stored_row:?}");
            assert_eq!(
                stored_parts[1],
                SUITE_VERSION.to_string(),
                "stored suite_version: {stored_row:?}"
            );
            assert_eq!(
                stored_parts[2], "32",
                "stored HMAC-SHA256 mac length: {stored_row:?}"
            );
            let (ok_out, ok_json) =
                run_first_party_json(ws.path(), &["call", "knowledge-list", "space=alpha"], &[]);
            assert!(
                ok_out.status.success() && ok_json["success"] == json!(true),
                "certified PG space alpha must now answer: {ok_json}"
            );

            // 4. Tamper one byte of `report_json` -> fails verification (`STORE_CORRUPT`).
            let orig_json_hex = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT encode(report_json, 'hex') FROM umbel_meta.certifications ORDER BY recorded_at DESC LIMIT 1;",
                )
                .expect("read report_json hex")
                .trim()
                .to_owned();
            let orig_mac_hex = content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "SELECT encode(mac, 'hex') FROM umbel_meta.certifications ORDER BY recorded_at DESC LIMIT 1;",
                )
                .expect("read mac hex")
                .trim()
                .to_owned();

            // Flip one byte inside report_json -> fails MAC verification.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    "UPDATE umbel_meta.certifications SET report_json = set_byte(report_json, 1, (get_byte(report_json, 1) # 1));",
                )
                .expect("tamper report_json");
            let (_tamper1_out, tamper1_json) =
                run_first_party_json(ws.path(), &["call", "knowledge-list", "space=alpha"], &[]);
            assert_eq!(tamper1_json["success"], json!(false), "{tamper1_json}");
            assert_eq!(
                tamper1_json["error"]["code"],
                json!("STORE_CORRUPT"),
                "tampered report_json must fail verification: {tamper1_json}"
            );

            // Restore report_json and flip 1 byte of `mac`.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.certifications SET report_json = decode('{orig_json_hex}', 'hex'), mac = set_byte(mac, 0, (get_byte(mac, 0) # 1));"
                    ),
                )
                .unwrap_or_else(|_| {
                    panic!("restoring report_json and tampering mac failed (statement withheld: it carries the signed report)")
                });
            let (_tamper2_out, tamper2_json) =
                run_first_party_json(ws.path(), &["call", "knowledge-list", "space=alpha"], &[]);
            assert_eq!(tamper2_json["success"], json!(false), "{tamper2_json}");
            assert_eq!(
                tamper2_json["error"]["code"],
                json!("STORE_CORRUPT"),
                "tampered mac must fail verification: {tamper2_json}"
            );

            // Restore exact `mac` and verify `alpha` works again.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "UPDATE umbel_meta.certifications SET mac = decode('{orig_mac_hex}', 'hex');"
                    ),
                )
                .unwrap_or_else(|_| {
                    panic!("restoring mac failed (statement withheld: it carries the report MAC)")
                });
            let (restored_out, restored_json) =
                run_first_party_json(ws.path(), &["call", "knowledge-list", "space=alpha"], &[]);
            assert!(
                restored_out.status.success() && restored_json["success"] == json!(true),
                "restored report must verify again: {restored_json}"
            );
        },
    );
}

fn seed_differential_files(ws: &Path) {
    let docs = [
        (
            "spaces/alpha/handbook/ada.md",
            hosted::document(
                "Ada rollout",
                &["principal:human:ada"],
                "The canary rollout guide for ada. See [Shared](everyone.md).",
            ),
        ),
        (
            "spaces/alpha/handbook/bo.md",
            hosted::document(
                "Bo rollout",
                &["principal:human:bo"],
                "The staging rollout checklist for bo. See [Shared](everyone.md).",
            ),
        ),
        (
            "spaces/alpha/handbook/eng.md",
            hosted::document(
                "Engineering café 日本語",
                &["group:eng"],
                "The rollout calendar with naïve verbena and café notes. See [Shared](everyone.md).",
            ),
        ),
        (
            "spaces/alpha/handbook/everyone.md",
            hosted::document(
                "Shared rollout",
                &[],
                "The shared rollout glossary anyone may read, with canary steps.",
            ),
        ),
        (
            "spaces/alpha/handbook/Doc-Upper.md",
            hosted::document(
                "Mixed case doc",
                &[],
                "Mixed case identifier ordering check for rollout.",
            ),
        ),
    ];
    for (rel, content) in docs {
        let p = ws.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }
    // Eval query set for `knowledge-eval` parity check across backends.
    let eval_dir = ws.join("spaces/alpha/eval");
    std::fs::create_dir_all(&eval_dir).unwrap();
    let queries = [
        json!({
            "version": 1,
            "id": "q-0001",
            "kind": "exact",
            "query": "rollout glossary canary",
            "spaces": ["alpha"],
            "principal": "human:bo",
            "filters": {},
            "qrels": { "alpha:handbook/everyone": 2 },
            "unanswerable": false,
        }),
        json!({
            "version": 1,
            "id": "q-0002",
            "kind": "exact",
            "query": "naïve verbena café",
            "spaces": ["alpha"],
            "principal": "human:cy",
            "filters": {},
            "qrels": { "alpha:handbook/eng": 2 },
            "unanswerable": false,
        }),
        json!({
            "version": 1,
            "id": "q-0003",
            "kind": "permission",
            "query": "canary rollout guide",
            "spaces": ["alpha"],
            "principal": "human:bo",
            "filters": {},
            "qrels": { "alpha:handbook/ada": 2 },
            "unanswerable": false,
        }),
    ];
    let mut lines = String::new();
    for q in queries {
        lines.push_str(&q.to_string());
        lines.push('\n');
    }
    std::fs::write(eval_dir.join("queries.jsonl"), lines).unwrap();
}

struct SteppedClock(Arc<AtomicI64>);

impl Clock for SteppedClock {
    fn now(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

fn open_first_party_host(ws: &Path, clock: Arc<AtomicI64>) -> umbel::Host {
    HostBuilder::open(ws)
        .expect("open workspace")
        .with_clock(SteppedClock(clock))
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
                for k in [
                    "traceId",
                    "executionTimeMs",
                    "durationMs",
                    "latency",
                    "timing",
                    "dev.umbel/journal-ref",
                ] {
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

async fn call_host(host: &umbel::Host, who: &str, cmd: &str, input: Value) -> Value {
    let actor = Actor::new(ActorKind::Human).with_id(who);
    let ctx = host.context(actor);
    let res = host.registry().execute(cmd, input, Some(ctx)).await;
    assert!(res.success, "{who} {cmd} failed: {:?}", res.error);
    strip_volatile(serde_json::to_value(res.data).unwrap())
}

async fn snapshot_all_readers(host: &umbel::Host) -> Value {
    let mut out = serde_json::Map::new();
    for who in ["ada", "bo", "cy"] {
        let mut r = serde_json::Map::new();
        r.insert(
            "search_rollout".into(),
            call_host(
                host,
                who,
                "knowledge-search",
                json!({ "space": "alpha", "query": "rollout", "format": "detailed", "limit": 20 }),
            )
            .await,
        );
        r.insert(
            "search_prefix".into(),
            call_host(
                host,
                who,
                "knowledge-search",
                json!({ "space": "alpha", "query": "roll*", "format": "detailed", "limit": 20 }),
            )
            .await,
        );
        r.insert(
            "list".into(),
            call_host(host, who, "knowledge-list", json!({ "space": "alpha" })).await,
        );
        r.insert(
            "related".into(),
            call_host(
                host,
                who,
                "knowledge-related",
                json!({ "space": "alpha", "doc": "handbook/everyone" }),
            )
            .await,
        );
        r.insert(
            "recall".into(),
            call_host(
                host,
                who,
                "memory-recall",
                json!({ "space": "alpha", "query": "canary rollout", "format": "detailed" }),
            )
            .await,
        );
        r.insert(
            "mem_list".into(),
            call_host(host, who, "memory-list", json!({ "space": "alpha" })).await,
        );
        out.insert(who.to_owned(), Value::Object(r));
    }
    Value::Object(out)
}

#[test]
fn point2_identical_knowledge_memory_and_eval_across_backends_and_rotation() {
    run_with_isolated_softhsm(
        "exit_backends::certified_and_diff::point2_identical_knowledge_memory_and_eval_across_backends_and_rotation",
        |hsm| {
            let content = PgCluster::start().expect("start content cluster");
            let keyring = PgCluster::start().expect("start keyring cluster");

            let emb_ws = tempfile::tempdir().unwrap();
            let pg_ws = tempfile::tempdir().unwrap();
            std::fs::write(
                emb_ws.path().join("umbel.toml"),
                single_pg_toml(&content, &keyring, &hsm, false),
            )
            .unwrap();
            std::fs::write(
                pg_ws.path().join("umbel.toml"),
                single_pg_toml(&content, &keyring, &hsm, true),
            )
            .unwrap();

            let (init_out, init_json) =
                run_first_party_json(pg_ws.path(), &["call", "store-init"], &[]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init failed: {init_json}"
            );
            seed_signed_certification(&content, &keyring, &hsm, CertificationScope::Full, T0);

            seed_differential_files(emb_ws.path());
            seed_differential_files(pg_ws.path());

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            let (emb_snap, pg_snap_clean, emb_eval, pg_eval_clean) = rt.block_on(async {
                let emb_clock = Arc::new(AtomicI64::new(T0));
                let pg_clock = Arc::new(AtomicI64::new(T0));
                let emb_host = open_first_party_host(emb_ws.path(), Arc::clone(&emb_clock));
                let pg_host = open_first_party_host(pg_ws.path(), Arc::clone(&pg_clock));

                for (host, clock) in [(&emb_host, &emb_clock), (&pg_host, &pg_clock)] {
                    clock.store(T0, Ordering::SeqCst);
                    call_host(host, "ada", "knowledge-refresh", json!({ "space": "alpha" })).await;
                    // Seed identical memory records with distinct timestamps across both backends
                    // so `memory-list` / `memory-recall` ordering is deterministic rather than
                    // breaking equal-timestamp ties on random `mem-...` UUIDs.
                    clock.store(T0 + 1_000, Ordering::SeqCst);
                    call_host(
                        host,
                        "ada",
                        "memory-remember",
                        support::fact(
                            "Ada canary memory",
                            "Ada's private canary rollout memory.",
                            json!({ "space": "alpha", "idempotencyKey": "diff-ada-1" }),
                        ),
                    )
                    .await;
                    clock.store(T0 + 2_000, Ordering::SeqCst);
                    call_host(
                        host,
                        "ada",
                        "memory-remember",
                        support::fact(
                            "Shared canary memory",
                            "The shared canary rollout memory for everyone.",
                            json!({ "space": "alpha", "share": "space", "idempotencyKey": "diff-shared-1" }),
                        ),
                    )
                    .await;
                    clock.store(T0 + 3_000, Ordering::SeqCst);
                    call_host(
                        host,
                        "bo",
                        "memory-remember",
                        support::fact(
                            "Bo staging memory",
                            "Bo's private canary rollout staging note.",
                            json!({ "space": "alpha", "idempotencyKey": "diff-bo-1" }),
                        ),
                    )
                    .await;
                    clock.store(T0 + 4_000, Ordering::SeqCst);
                }

                // Compare knowledge + memory answers across all 3 readers. Note: memory record
                // random ids differ per workspace, so normalize `id` fields on memory items while
                // comparing exact order, scores, snippets, access, and content hashes.
                let emb_snap = normalize_memory_ids(snapshot_all_readers(&emb_host).await);
                let pg_snap = normalize_memory_ids(snapshot_all_readers(&pg_host).await);

                let emb_eval = run_eval_cli(emb_ws.path());
                let pg_eval = run_eval_cli(pg_ws.path());
                (emb_snap, pg_snap, emb_eval, pg_eval)
            });

            // Assert non-empty baselines before comparing backends so empty outputs cannot pass.
            assert_eq!(
                emb_snap["ada"]["list"]["count"],
                json!(4),
                "expected 4 docs for ada: {emb_snap}"
            );
            assert_eq!(
                emb_snap["bo"]["list"]["count"],
                json!(3),
                "expected 3 docs for bo: {emb_snap}"
            );
            assert_eq!(
                emb_snap["ada"]["search_rollout"]["count"],
                json!(4),
                "expected 4 rollout hits for ada: {emb_snap}"
            );
            assert_eq!(
                emb_snap["ada"]["recall"]["hits"].as_array().map(Vec::len),
                Some(2),
                "expected 2 memory recalls for ada: {emb_snap}"
            );
            assert_eq!(
                emb_snap["bo"]["recall"]["hits"].as_array().map(Vec::len),
                Some(2),
                "expected 2 memory recalls for bo: {emb_snap}"
            );
            assert_eq!(
                emb_eval["queries"]["total"],
                json!(3),
                "expected 3 eval queries: {emb_eval}"
            );
            let eval_recall = emb_eval["metrics"]["overall"]["on"]["recall"]
                .as_f64()
                .unwrap_or(0.0);
            assert!(
                eval_recall > 0.0,
                "expected positive knowledge-eval recall, got {eval_recall}: {emb_eval}"
            );

            assert_eq!(
                pg_snap_clean, emb_snap,
                "clean PG knowledge/memory reads must match embedded"
            );
            assert_eq!(
                pg_eval_clean, emb_eval,
                "clean PG knowledge-eval report must match embedded"
            );
            assert_eq!(pg_eval_clean["leaks"], json!(0), "{pg_eval_clean}");

            // Trigger live epoch rotation on PostgreSQL (`alpha` split across epochs 1 and 2).
            let content_pool = runtime_pool(&content);
            let kr_pool = runtime_pool(&keyring);
            let ks = Pkcs11KeyService::open(Pkcs11Config {
                module_path: hsm.module_path.clone(),
                token_label: hsm.token_label.clone(),
                pin: Zeroizing::new(hsm.pin.clone()),
                deletion_delay_days: 7,
            })
            .expect("open pkcs11");
            let kr = Arc::new(Keyring::new(Arc::new(PostgresKeyring::new(
                kr_pool,
                Arc::new(ks),
            ))));
            let naming = kr.load_long_lived_key(NAMING_KEY).expect("naming key");
            let schema = SchemaName::for_space(&naming, "alpha");
            let key_admin = PgKeyAdmin::new(content_pool, kr, "main", "alpha", schema, 24);
            key_admin.begin_epoch_now().expect("begin epoch 2");
            let step = key_admin.rotate_step(2).expect("partial rotate_step(2)");
            assert!(
                step.rotated_rows > 0 && !step.completed,
                "expected mid-rotation split: {step:?}"
            );

            // Re-run all reader queries and `knowledge-eval` mid-rotation on PostgreSQL.
            let (pg_snap_rot, pg_eval_rot) = rt.block_on(async {
                let pg_host =
                    open_first_party_host(pg_ws.path(), Arc::new(AtomicI64::new(T0 + 4_000)));
                let snap = normalize_memory_ids(snapshot_all_readers(&pg_host).await);
                let eval = run_eval_cli(pg_ws.path());
                (snap, eval)
            });
            assert_eq!(
                pg_snap_rot, emb_snap,
                "mid-rotation PG knowledge/memory reads must stay identical to embedded"
            );
            assert_eq!(
                pg_eval_rot, emb_eval,
                "mid-rotation PG knowledge-eval report must stay identical to embedded"
            );
        },
    );
}

fn run_eval_cli(ws: &Path) -> Value {
    let (out, json) = run_first_party_json(
        ws,
        &[
            "call",
            "knowledge-eval",
            r#"{"spaces":["alpha"],"queries":"eval/queries.jsonl"}"#,
        ],
        &[],
    );
    assert!(
        out.status.success() && json["success"] == json!(true),
        "knowledge-eval failed: {json}\nstderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    strip_volatile(json["data"].clone())
}

/// Replace random `mem-...` record ids with positional placeholders so two independent workspaces
/// seeded with identical records can be compared byte-for-byte on order, scores, snippets, and
/// content hashes.
fn normalize_memory_ids(mut v: Value) -> Value {
    fn walk(v: &mut Value) {
        match v {
            Value::Object(m) => {
                if let Some(id) = m.get_mut("id")
                    && id.as_str().is_some_and(|s| s.starts_with("mem-"))
                {
                    *id = json!("<mem-id>");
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
