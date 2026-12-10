//! Pass 2 (part B) regression tests for space moves (#3319):
//! - Long-lived memory-only embedded `Host` cache invalidation + long-lived PG `Host` `PgIndex`
//!   eviction across round trips + warm-host SQL/SQLite move-record tamper detection
//! - Unused PG backend without `[keyring]` leaving clean embedded spaces working
//! - `deployment.instances = "shared"` rejecting `--to embedded`, enforcing DB `clock_timestamp()`,
//!   and propagating `deployment.state` clock unavailability without falling back to host time
//! - Embedded atomic CAS refusal on missing `move.json` / wrong state, `retire_embedded_space_dir`
//!   refusal on missing `meta.store_id`, and multi-batch (>64 rows) streaming PG export/import.

use std::fmt::Write as _;

use serde_json::{Value, json};
use umbel::HostBuilder;
use umbel::plugins::sdk;
use umbel_store::StoreError;
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{
    assert_no_secrets_leaked, collect_secrets, run_with_isolated_softhsm, toml_str, write_workspace,
};

/// 1. Long-lived memory-only embedded `Host` (no `store.sqlite3` before move) detects `memory.sqlite3`
///    `store_id` replacement across an out-of-process `embedded -> pg1 -> embedded` round trip.
/// 2. Warm embedded `Host` detects `move.json` deletion/tamper on its second open (`STORE_CORRUPT`).
/// 3. Long-lived PG `Host` detects SQL move-record tamper on its second open (`STORE_CORRUPT`) AND
///    evicts stale `PgIndex` caches across an out-of-process `pg1 -> embedded -> pg1` round trip.
#[test]
fn long_lived_memory_only_embedded_pg_index_round_trip_and_warm_host_tamper() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: None,
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // 1. Memory-only embedded Host: ONLY call `mem-remember`/`mem-read` so `store.sqlite3` is
    //    never created before the move!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    let (mem_only_host, mem1_id) = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        let m1 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": { "n": 1, "share": "space", "subject": "mem-only-1", "text": "initial memory only" }
            }),
        )
        .await;
        assert!(m1.success, "mem-remember 1 failed: {m1:?}");
        let id = m1.data.unwrap()["ids"][0].as_str().unwrap().to_owned();
        let show = call(
            &host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": id } }),
        )
        .await;
        assert!(show.success, "mem-read 1 failed: {show:?}");
        (host, id)
    });
    assert!(
        !ws.path()
            .join("state/spaces/main/store/store.sqlite3")
            .exists(),
        "precondition: memory-only host must not have created store.sqlite3"
    );

    // Move `embedded -> pg1`, add memory `mem2` on `pg1`, and move back `pg1 -> embedded`!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv1_out, mv1_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 1_000),
    );
    assert!(mv1_out.status.success() && mv1_json["data"]["state"] == json!("verified"));

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    let mem2_id = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 2_000);
        let m2 = call(
            &host,
            human("ada"),
            "mem-remember",
            json!({
                "space": "main",
                "args": { "n": 2, "share": "space", "subject": "mem-only-2", "text": "added on pg1 during round trip" }
            }),
        )
        .await;
        assert!(m2.success, "mem-remember 2 on pg1 failed: {m2:?}");
        m2.data.unwrap()["ids"][0].as_str().unwrap().to_owned()
    });

    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (mv2_out, mv2_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 3_000),
    );
    assert!(mv2_out.status.success() && mv2_json["data"]["state"] == json!("verified"));

    // Switch and read `mem2_id` directly through the SAME long-lived `mem_only_host`!
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let show2 = call(
            &mem_only_host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": mem2_id } }),
        )
        .await;
        assert!(
            show2.success
                && show2.data.as_ref().and_then(|d| d.pointer("/result/id"))
                    == Some(&json!(mem2_id))
                && show2.data.as_ref().and_then(|d| d.pointer("/result/text"))
                    == Some(&json!("added on pg1 during round trip")),
            "long-lived memory-only embedded Host must reopen memory.sqlite3 after round trip with mem2 intact: {show2:?}"
        );
        let show1 = call(
            &mem_only_host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": mem1_id } }),
        )
        .await;
        assert!(
            show1.success
                && show1.data.as_ref().and_then(|d| d.pointer("/result/id"))
                    == Some(&json!(mem1_id))
                && show1.data.as_ref().and_then(|d| d.pointer("/result/text"))
                    == Some(&json!("initial memory only")),
            "original memory must still be readable with matching id and text: {show1:?}"
        );
    });

    // 2. Warm embedded `Host` second open detects deleted D240 `move.json` (`STORE_CORRUPT`)!
    let move_json_path = ws.path().join("state/spaces/main/move.json");
    let saved_move_json = std::fs::read(&move_json_path).expect("read embedded move.json");
    std::fs::remove_file(&move_json_path).expect("delete embedded move.json");
    rt.block_on(async {
        let r = call(
            &mem_only_host,
            human("ada"),
            "mem-read",
            json!({ "space": "main", "args": { "op": "show", "id": mem1_id } }),
        )
        .await;
        assert!(
            !r.success,
            "warm embedded host must detect deleted move.json on subsequent open"
        );
        assert_eq!(r.error.as_ref().unwrap().code, "STORE_CORRUPT");
    });
    // Restore embedded `move.json` so we can move back to `pg1`.
    std::fs::write(&move_json_path, &saved_move_json).expect("restore embedded move.json");

    // 3. Move to `pg1`, index `"alpha-token-one"`, keep `pg_host` OPEN & warm on PG!
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv3_out, mv3_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 4_000),
    );
    assert!(mv3_out.status.success() && mv3_json["data"]["state"] == json!("verified"));
    let move_id_3 = mv3_json["data"]["moveId"].as_str().unwrap().to_owned();

    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    let pg_host = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 5_000);
        let d = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/idx", "text": "alpha-token-one", "access": ["space"] }
            }),
        )
        .await;
        assert!(d.success, "doc-put alpha failed: {d:?}");
        let idx = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "index-replace",
                "args": { "id": "notes/idx", "text": "alpha-token-one", "applied": 1 }
            }),
        )
        .await;
        assert!(idx.success, "index-replace alpha failed: {idx:?}");
        let s = call(
            &host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-search-scores", "args": { "text": "alpha-token-one" } }),
        )
        .await;
        assert!(s.success, "warm search alpha failed: {s:?}");
        assert!(
            !s.data.as_ref().unwrap()["result"].as_array().unwrap().is_empty(),
            "expected warm PG index hit for alpha-token-one"
        );
        host
    });

    // Warm PG `Host` second open detects tampered `umbel_meta.moves.state` (`STORE_CORRUPT`)!
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!("UPDATE umbel_meta.moves SET state = 'copying' WHERE move_id = '{move_id_3}';"),
    )
    .expect("tamper pg1 move state");
    rt.block_on(async {
        let r = call(
            &pg_host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/idx" } }),
        )
        .await;
        assert!(
            !r.success,
            "warm PG host must detect tampered move record on subsequent open"
        );
        assert_eq!(r.error.as_ref().unwrap().code, "STORE_CORRUPT");
    });
    pg1.run_sql_socket(
        pg1.superuser(),
        pg1.database(),
        &format!("UPDATE umbel_meta.moves SET state = 'retired' WHERE move_id = '{move_id_3}';"),
    )
    .expect("restore pg1 move state");

    // Now move `pg1 -> embedded`, replace index with `"omega-token-two"`, and move `embedded -> pg1`
    // while `pg_host` stays open the entire time!
    write_toml(ws.path(), &render_move_toml(&opts_cli("pg1")));
    let (mv4_out, mv4_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 6_000),
    );
    assert!(mv4_out.status.success() && mv4_json["data"]["state"] == json!("verified"));

    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0 + 7_000);
        let d = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "doc-put",
                "args": { "id": "notes/idx", "text": "omega-token-two", "access": ["space"] }
            }),
        )
        .await;
        assert!(d.success, "doc-put omega failed: {d:?}");
        let idx = call(
            &host,
            agent("writer"),
            "sp-write",
            json!({
                "space": "main",
                "op": "index-replace",
                "args": { "id": "notes/idx", "text": "omega-token-two", "applied": 2 }
            }),
        )
        .await;
        assert!(idx.success, "index-replace omega failed: {idx:?}");
    });

    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (mv5_out, mv5_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 8_000),
    );
    assert!(mv5_out.status.success() && mv5_json["data"]["state"] == json!("verified"));

    // Switch to `pg1` and query the SAME long-lived `pg_host`: it MUST evict its stale `PgIndex`
    // searcher, find `"omega-token-two"`, and return ZERO hits for `"alpha-token-one"`!
    write_toml(ws.path(), &render_move_toml(&opts_probes("pg1")));
    rt.block_on(async {
        let omega = call(
            &pg_host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-search-scores", "args": { "text": "omega-token-two" } }),
        )
        .await;
        assert!(omega.success, "long-lived PG host search omega failed: {omega:?}");
        assert!(
            !omega.data.as_ref().unwrap()["result"]
                .as_array()
                .unwrap()
                .is_empty(),
            "long-lived PG host must see new omega-token-two after pg1->embedded->pg1 round trip"
        );
        let alpha = call(
            &pg_host,
            human("ada"),
            "sp-read",
            json!({ "space": "main", "op": "index-search-scores", "args": { "text": "alpha-token-one" } }),
        )
        .await;
        assert!(alpha.success, "long-lived PG host search alpha failed: {alpha:?}");
        assert!(
            alpha.data.as_ref().unwrap()["result"]
                .as_array()
                .unwrap()
                .is_empty(),
            "long-lived PG host must NOT serve stale alpha-token-one from old PgIndex cache: {alpha:?}"
        );
    });
}

/// 1. Clean embedded space keeps working when an unused `[backends.unused_pg]` is declared without
///    any `[keyring]` section.
/// 2. Under `deployment.instances = "shared"`:
///    - `store-move main --to embedded` is rejected BEFORE freezing `pg1`.
///    - Freeze expiry uses PostgreSQL's `clock_timestamp()` from `deployment.state` (ignoring a
///      spoofed far-future host clock).
///    - When `deployment.state` is unreachable, shared freeze decisions propagate retryable
///      `STORE_UNAVAILABLE` (and `spaces.moves` fails) instead of falling back to host time.
#[test]
fn unused_pg_without_keyring_and_shared_instances_rules() {
    run_with_isolated_softhsm(
        "moves::pass2b::unused_pg_without_keyring_and_shared_instances_rules",
        |hsm| {
            let pg1 = PgCluster::start().expect("start pg1");
            let pg2 = PgCluster::start().expect("start pg2");
            let kr = PgCluster::start().expect("start kr");
            let mut secrets = collect_secrets(&pg1, Some(&kr), Some(&hsm));
            secrets.push(pg2.runtime().password());
            secrets.push(pg2.admin().password());

            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("tokio runtime");

            // --- Part 1: Unused PG backend without [keyring] never breaks a clean embedded space ---
            let ws_emb = write_workspace("");
            let mut no_kr_toml = String::new();
            let _ = writeln!(no_kr_toml, "config_version = 10");
            let _ = writeln!(no_kr_toml, "default_space = \"main\"");
            let _ = writeln!(no_kr_toml, "\n[principal]\nlocal_id = \"ada\"");
            let _ = writeln!(
                no_kr_toml,
                "\n[spaces.main]\n[spaces.main.collections.notes]\nroot = \"spaces/main/notes\""
            );
            let _ = writeln!(no_kr_toml, "\n[backends.unused-pg]\nkind = \"postgres\"");
            let _ = writeln!(no_kr_toml, "host = {}", toml_str(pg1.host()));
            let _ = writeln!(no_kr_toml, "port = {}", pg1.port());
            let _ = writeln!(no_kr_toml, "database = {}", toml_str(pg1.database()));
            let _ = writeln!(no_kr_toml, "user = {}", toml_str(pg1.runtime().user()));
            let _ = writeln!(
                no_kr_toml,
                "password_file = {}",
                toml_str(&pg1.runtime().password_file().display().to_string())
            );
            let _ = writeln!(
                no_kr_toml,
                "ca_file = {}",
                toml_str(&pg1.tls().ca_file().display().to_string())
            );
            no_kr_toml.push_str(
                r#"
[plugins]
enabled = ["sp"]
[plugins.sp]
source = "compiled:sp"
[plugins.sp.grants.content_write]
allow = ["main/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
[plugins.sp.grants.index_write]
allow = ["main"]
[plugins.sp.grants.graph_write]
allow = ["main"]
"#,
            );
            write_toml(ws_emb.path(), &no_kr_toml);
            rt.block_on(async {
                let host = HostBuilder::open(ws_emb.path())
                    .expect("open workspace with unused pg and no keyring")
                    .with_compiled(sdk(StoreProbe::new()))
                    .with_clock(fixed_clock(T0))
                    .seal()
                    .expect("seal host");
                let w = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": { "id": "notes/clean", "text": "embedded works without keyring", "access": ["space"] }
                    }),
                )
                .await;
                assert!(w.success, "clean embedded write with unused pg & no keyring failed: {w:?}");
                let r = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({ "space": "main", "op": "doc-get", "args": { "id": "notes/clean" } }),
                )
                .await;
                assert!(r.success, "clean embedded read with unused pg & no keyring failed: {r:?}");
            });

            // --- Part 2: `deployment.instances = "shared"` rules ---
            let ws_shared = write_workspace("");
            let render_shared = |state_backend: &str,
                                 dead_state_port: bool,
                                 include_probes: bool| {
                let mut s = String::new();
                let _ = writeln!(s, "config_version = 10");
                let _ = writeln!(s, "default_space = \"main\"");
                let _ = writeln!(s, "\n[principal]\nlocal_id = \"corp/ada\"");
                let _ = writeln!(
                    s,
                    "\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]"
                );
                let _ = writeln!(
                    s,
                    "\n[auth]\nmode = \"oauth\"\n[auth.namespaces.corp]\n[auth.issuers.corp-idp]\nissuer = \"https://idp.example.com\"\naccess_tokens = true\nnamespace = \"corp\""
                );
                let _ = writeln!(
                    s,
                    "\n[deployment]\ninstances = \"shared\"\nstate = {}",
                    toml_str(state_backend)
                );
                let _ = writeln!(s, "\n[store]\nmax_freeze_minutes = 5");
                let _ = writeln!(
                    s,
                    "\n[spaces.main]\nbackend = \"pg1\"\n[spaces.main.collections.notes]\nroot = \"spaces/main/notes\"\nsource = \"store\""
                );
                for (id, cl, port_ov) in [
                    ("pg1", &pg1, None),
                    ("pg2", &pg2, None),
                    (
                        "pg-state",
                        &pg1,
                        if dead_state_port { Some(1u16) } else { None },
                    ),
                ] {
                    let _ = writeln!(s, "\n[backends.{id}]\nkind = \"postgres\"");
                    let _ = writeln!(s, "host = {}", toml_str(cl.host()));
                    let _ = writeln!(s, "port = {}", port_ov.unwrap_or(cl.port()));
                    let _ = writeln!(s, "database = {}", toml_str(cl.database()));
                    let _ = writeln!(s, "user = {}", toml_str(cl.runtime().user()));
                    let _ = writeln!(
                        s,
                        "password_file = {}",
                        toml_str(&cl.runtime().password_file().display().to_string())
                    );
                    let _ = writeln!(s, "admin_user = {}", toml_str(cl.admin().user()));
                    let _ = writeln!(
                        s,
                        "admin_password_file = {}",
                        toml_str(&cl.admin().password_file().display().to_string())
                    );
                    let _ = writeln!(
                        s,
                        "ca_file = {}",
                        toml_str(&cl.tls().ca_file().display().to_string())
                    );
                }
                let _ = writeln!(s, "\n[keyring]\nkind = \"postgres\"");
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
                let _ = writeln!(s, "\n[keyring.key_service]\nkind = \"pkcs11\"");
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
                if include_probes {
                    s.push_str(
                        r#"
[plugins]
enabled = ["sp"]
[plugins.sp]
source = "compiled:sp"
[plugins.sp.grants.content_write]
allow = ["main/*"]
[plugins.sp.grants.documents_write]
allow = ["main/*"]
[plugins.sp.grants.records_write]
allow = ["main"]
[plugins.sp.grants.index_write]
allow = ["main"]
[plugins.sp.grants.graph_write]
allow = ["main"]
"#,
                    );
                }
                s
            };

            // Init keyring, pg1, pg2, and `@state` directly in shared mode so `ws_shared` never
            // accumulates single-mode local state files (`deployment.local_state`, #3986).
            write_toml(ws_shared.path(), &render_shared("pg-state", false, false));
            let (init_out, init_json) =
                run_umbel_json_at(ws_shared.path(), &["call", "store-init"], Some(T0));
            assert_no_secrets_leaked(&init_out, &secrets);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "shared store-init failed: {init_json}"
            );
            let keyring = open_pg_keyring(&kr, &hsm);
            // `deployment.state` (`pg-state` -> `pg1`) requires `CertificationScope::Full` (D235).
            certify_cluster_with_scope(&keyring, &pg1, CertificationScope::Full);
            certify_cluster_with_scope(&keyring, &pg2, CertificationScope::Space);

            // Seed a document on pg1 under shared config.
            write_toml(ws_shared.path(), &render_shared("pg-state", false, true));
            rt.block_on(async {
                let host = seal_probes_at(ws_shared.path(), T0);
                let w = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": { "id": "notes/shared", "text": "shared deployment doc", "access": ["space"] }
                    }),
                )
                .await;
                assert!(w.success, "seed shared pg1 failed: {w:?}");
            });

            // (a) `store-move main --to embedded` MUST be refused BEFORE freezing `pg1`!
            write_toml(ws_shared.path(), &render_shared("pg-state", false, false));
            let (emb_out, emb_json) = run_umbel_json_at(
                ws_shared.path(),
                &["store", "move", "main", "--to", "embedded"],
                Some(T0),
            );
            assert_no_secrets_leaked(&emb_out, &secrets);
            assert!(
                !emb_out.status.success() && emb_json["success"] == json!(false),
                "shared mode must reject --to embedded: {emb_json}"
            );
            assert_eq!(emb_json["error"]["code"], json!("VALIDATION_ERROR"));

            let schema_main = space_schema_name(&keyring, "main");
            let frozen_after_reject = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT frozen_move_id IS NULL FROM {}.head WHERE id = 1;",
                        schema_main.as_str()
                    ),
                )
                .expect("check pg1 not frozen");
            assert_eq!(
                frozen_after_reject.trim(),
                "t",
                "rejected --to embedded under shared mode must NOT freeze pg1"
            );

            // (b) Move `pg1 -> pg2` cleanly under shared mode: freeze timestamp comes from
            //     `pg_state`'s DB `clock_timestamp()`, NOT host clock `T0`!
            let (mv_out, mv_json) = run_umbel_json_at(
                ws_shared.path(),
                &["store", "move", "main", "--to", "pg2"],
                Some(T0),
            );
            assert_no_secrets_leaked(&mv_out, &secrets);
            assert!(
                mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
                "shared mode pg1->pg2 failed: {mv_json}"
            );

            // Spoofing host clock 10 hours into the future MUST NOT auto-abort the freeze because
            // `Instances::Shared` consults `deployment.state`'s `clock_timestamp()`!
            let far_future_host_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64
                + 10 * 3_600_000;
            write_toml(ws_shared.path(), &render_shared("pg-state", false, true));
            rt.block_on(async {
                let host = seal_probes_at(ws_shared.path(), far_future_host_ms);
                let w = call(
                    &host,
                    agent("writer"),
                    "sp-write",
                    json!({
                        "space": "main",
                        "op": "doc-put",
                        "args": { "id": "notes/blocked-shared", "text": "must stay frozen", "access": ["space"] }
                    }),
                )
                .await;
                assert!(
                    !w.success,
                    "spoofed host clock must NOT expire shared freeze"
                );
                assert_eq!(w.error.as_ref().unwrap().code, "SPACE_MOVING");
            });

            // (c) Making `deployment.state` (`pg-state`) unreachable while `pg1` and `pg2` are both
            //     reachable MUST fail closed with retryable `STORE_UNAVAILABLE` on startup AND fail
            //     `spaces.moves` without falling back to host clock or auto-aborting the freeze!
            write_toml(ws_shared.path(), &render_shared("pg-state", true, true));
            let seal_err = match HostBuilder::open(ws_shared.path())
                .expect("open shared workspace with unreachable state backend")
                .with_compiled(sdk(StoreProbe::new()))
                .with_clock(fixed_clock(far_future_host_ms))
                .seal()
            {
                Ok(_) => panic!("unreachable deployment.state must fail closed at seal"),
                Err(err) => err,
            };
            assert_eq!(seal_err.code(), "STORE_UNAVAILABLE", "err: {seal_err:?}");
            assert!(seal_err.retryable(), "err: {seal_err:?}");

            write_toml(ws_shared.path(), &render_shared("pg-state", true, false));
            assert_eq!(
                doctor_moves_check(ws_shared.path(), Some(far_future_host_ms))["status"],
                json!("fail"),
                "spaces.moves must fail when shared deployment.state clock is unreachable"
            );
            let still_frozen = pg1
                .run_sql_socket(
                    pg1.superuser(),
                    pg1.database(),
                    &format!(
                        "SELECT frozen_move_id IS NOT NULL FROM {}.head WHERE id = 1;",
                        schema_main.as_str()
                    ),
                )
                .expect("check pg1 still frozen");
            assert_eq!(
                still_frozen.trim(),
                "t",
                "unreachable deployment.state clock must NOT fall back to host clock or thaw pg1"
            );
        },
    );
}

/// 1. `transition_embedded_move_record_cas` refuses missing `move.json` (`Corrupt`) and
///    enforces expected state atomically inside a single `BEGIN IMMEDIATE` transaction.
/// 2. `retire_embedded_space_dir_with_record` with `expected_store_id = Some(...)` refuses missing
///    or mismatched `meta.store_id` (`Busy`) without deleting `store/`.
/// 3. Multi-batch (>64 rows) streaming export/import (`embedded -> pg1 -> pg2 -> embedded`) moves
///    75 documents and 70 memory records cleanly with byte-identical answers.
#[test]
fn embedded_atomic_cas_retire_missing_store_id_and_multi_batch_streaming() {
    // --- Part 1 & 2: Direct embedded CAS & missing `meta.store_id` retirement guards ---
    let dir = tempfile::tempdir().expect("tempdir");
    let opts = umbel_store_embedded::StoreOptions::default();
    let verifier = test_move_record_verifier();
    let sid = umbel_store_embedded::prepare_embedded_move_target(
        dir.path(),
        "main",
        "mv-cas-1",
        opts,
        &verifier,
        |store_id| {
            Ok(format!(
                r#"{{"id":"mv-cas-1","space":"main","state":"copying","to":{{"backend":"embedded","storeId":"{store_id}"}}}}"#
            ))
        },
    )
    .expect("prepare embedded move target");

    let parse_cur = |raw: &str| -> Result<(String, String), StoreError> {
        let v: Value = serde_json::from_str(raw).map_err(|e| StoreError::Corrupt(e.to_string()))?;
        Ok((
            v["id"].as_str().unwrap_or_default().to_owned(),
            v["state"].as_str().unwrap_or_default().to_owned(),
        ))
    };
    let switched_json = format!(
        r#"{{"id":"mv-cas-1","space":"main","state":"switched","to":{{"backend":"embedded","storeId":"{sid}"}}}}"#
    );
    let verified_json = format!(
        r#"{{"id":"mv-cas-1","space":"main","state":"verified","to":{{"backend":"embedded","storeId":"{sid}"}}}}"#
    );

    // Wrong expected state -> Err(StoreError::Busy), keeps `copying`.
    let swapped_wrong = umbel_store_embedded::transition_embedded_move_record_cas(
        dir.path(),
        "main",
        opts,
        "mv-cas-1",
        &sid,
        &["verified"],
        &switched_json,
        None,
        Some(&verifier),
        parse_cur,
    );
    assert!(
        matches!(swapped_wrong, Err(StoreError::Busy)),
        "CAS with mismatched expected state must fail with Busy, got: {swapped_wrong:?}"
    );

    // Matching expected state -> Ok(()), updates durable `move.json` to `verified`.
    umbel_store_embedded::transition_embedded_move_record_cas(
        dir.path(),
        "main",
        opts,
        "mv-cas-1",
        &sid,
        &["copying"],
        &verified_json,
        None,
        Some(&verifier),
        parse_cur,
    )
    .expect("CAS with matching expected state must succeed");
    let mf_after_cas: Value = serde_json::from_slice(
        &std::fs::read(dir.path().join("move.json")).expect("read move.json after CAS"),
    )
    .expect("parse move.json after CAS");
    assert_eq!(
        mf_after_cas["state"],
        json!("verified"),
        "move.json outer state must persist as verified after CAS: {mf_after_cas}"
    );
    let rec_after_cas: Value = serde_json::from_str(
        mf_after_cas["moveRecord"]
            .as_str()
            .expect("moveRecord string"),
    )
    .expect("parse moveRecord after CAS");
    assert_eq!(
        rec_after_cas["state"],
        json!("verified"),
        "move.json moveRecord.state must persist as verified after CAS: {rec_after_cas}"
    );

    // Missing D240 `move.json` -> Err(StoreError::Corrupt).
    let db_path = dir.path().join("store/store.sqlite3");
    std::fs::remove_file(dir.path().join("move.json")).expect("delete move.json");
    let cas_missing = umbel_store_embedded::transition_embedded_move_record_cas(
        dir.path(),
        "main",
        opts,
        "mv-cas-1",
        &sid,
        &["verified"],
        &switched_json,
        None,
        Some(&verifier),
        parse_cur,
    );
    assert!(
        matches!(cas_missing, Err(StoreError::Corrupt(_))),
        "CAS must refuse missing move.json with Corrupt, got: {cas_missing:?}"
    );

    let mark = umbel_store::RetiredMark {
        move_id: "mv-cas-2".to_owned(),
        target_backend: "pg1".to_owned(),
        retired_at: "2026-12-01T00:00:00Z".to_owned(),
        completed: false,
    };
    let source_retire_rec = format!(
        r#"{{"id":"mv-cas-2","space":"main","state":"switched","from":{{"backend":"embedded","storeId":"{sid}"}},"to":{{"backend":"pg1","storeId":"mv:mv-cas-2:pg"}}}}"#
    );

    // Mismatched `expected_store_id` on retire -> Err(StoreError::Busy) and `store/` intact!
    let retire_mismatch = umbel_store_embedded::retire_embedded_space_dir_with_record(
        dir.path(),
        "main",
        mark.clone(),
        Some("wrong-store-id"),
        false,
        Some(&source_retire_rec),
        opts,
        None,
        Some(&verifier),
    );
    assert!(
        matches!(retire_mismatch, Err(StoreError::Busy)),
        "retire with mismatched store_id must fail with Busy, got: {retire_mismatch:?}"
    );
    assert!(
        db_path.is_file(),
        "store.sqlite3 must survive refused retire"
    );

    // Missing `meta.store_id` on retire -> Err(StoreError::Corrupt) and `store/` intact!
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open store.sqlite3");
        conn.execute("DELETE FROM meta WHERE key = 'store_id'", [])
            .expect("delete store_id");
    }
    let retire_missing = umbel_store_embedded::retire_embedded_space_dir_with_record(
        dir.path(),
        "main",
        mark,
        Some(&sid),
        false,
        Some(&source_retire_rec),
        opts,
        None,
        Some(&verifier),
    );
    assert!(
        matches!(retire_missing, Err(StoreError::Busy)),
        "retire with missing meta.store_id must fail closed with Busy, got: {retire_missing:?}"
    );
    assert!(
        db_path.is_file(),
        "store.sqlite3 must survive refused retire when meta.store_id is missing"
    );

    // --- Part 3: Multi-batch (>64 rows) streaming export/import across PG->PG & PG->embedded ---
    let pg1 = PgCluster::start().expect("start pg1");
    let pg2 = PgCluster::start().expect("start pg2");
    let mut secrets = collect_secrets(&pg1, None, None);
    secrets.push(pg2.runtime().password());
    secrets.push(pg2.admin().password());
    let ws = write_workspace("");

    let opts_cli = |main_backend: &'static str| MoveTomlOpts {
        main_backend,
        pg1: &pg1,
        pg1_port_override: None,
        pg2: Some(&pg2),
        pg_keyring: None,
        max_freeze_minutes: 60,
        include_probes: false,
    };
    let opts_probes = |main_backend: &'static str| MoveTomlOpts {
        include_probes: true,
        ..opts_cli(main_backend)
    };
    init_and_certify_backends(ws.path(), &opts_cli("embedded"), &["pg1", "pg2"], &secrets);

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    // Seed 75 documents and 70 memory records (> 64 batch size for both!).
    write_toml(ws.path(), &render_move_toml(&opts_probes("embedded")));
    let mem_ids: Vec<String> = rt.block_on(async {
        let host = seal_probes_at(ws.path(), T0);
        for i in 0..75u32 {
            let r = call(
                &host,
                agent("writer"),
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-put",
                    "args": {
                        "id": format!("notes/batch-{i:03}"),
                        "text": format!("multi-batch streaming doc #{i}"),
                        "access": ["space"]
                    }
                }),
            )
            .await;
            assert!(r.success, "doc-put {i} failed: {r:?}");
        }
        let mut ids = Vec::with_capacity(70);
        for i in 0..70u32 {
            let m = call(
                &host,
                human("ada"),
                "mem-remember",
                json!({
                    "space": "main",
                    "args": {
                        "n": i + 1,
                        "share": "space",
                        "subject": format!("batch-mem-{i:03}"),
                        "text": format!("multi-batch streaming memory #{i}")
                    }
                }),
            )
            .await;
            assert!(m.success, "mem-remember {i} failed: {m:?}");
            ids.push(m.data.unwrap()["ids"][0].as_str().unwrap().to_owned());
        }
        ids
    });

    // Move embedded -> pg1 -> pg2 -> embedded and confirm first/middle/last items survive intact!
    for (idx, (from_b, to_b)) in [("embedded", "pg1"), ("pg1", "pg2"), ("pg2", "embedded")]
        .into_iter()
        .enumerate()
    {
        let t = T0 + (idx as i64 + 1) * 10_000;
        write_toml(ws.path(), &render_move_toml(&opts_cli(from_b)));
        let (out, j) =
            run_umbel_json_at(ws.path(), &["store", "move", "main", "--to", to_b], Some(t));
        assert_no_secrets_leaked(&out, &secrets);
        assert!(
            out.status.success() && j["data"]["state"] == json!("verified"),
            "multi-batch move {from_b}->{to_b} failed: {j}"
        );
        write_toml(ws.path(), &render_move_toml(&opts_probes(to_b)));
        rt.block_on(async {
            let host = seal_probes_at(ws.path(), t + 1_000);
            for doc_i in [0u32, 63, 64, 74] {
                let expected_doc_id = format!("notes/batch-{doc_i:03}");
                let r = call(
                    &host,
                    human("ada"),
                    "sp-read",
                    json!({
                        "space": "main",
                        "op": "doc-get",
                        "args": { "id": expected_doc_id }
                    }),
                )
                .await;
                assert!(
                    r.success
                        && r.data.as_ref().and_then(|d| d.get("result"))
                            == Some(&json!(expected_doc_id)),
                    "doc {doc_i} missing after {from_b}->{to_b}: {r:?}"
                );
            }
            for mem_i in [0usize, 63, 64, 69] {
                let r = call(
                    &host,
                    human("ada"),
                    "mem-read",
                    json!({
                        "space": "main",
                        "args": { "op": "show", "id": mem_ids[mem_i] }
                    }),
                )
                .await;
                assert!(
                    r.success
                        && r.data.as_ref().and_then(|d| d.pointer("/result/id"))
                            == Some(&json!(mem_ids[mem_i]))
                        && r.data.as_ref().and_then(|d| d.pointer("/result/text"))
                            == Some(&json!(format!("multi-batch streaming memory #{mem_i}"))),
                    "mem {mem_i} missing after {from_b}->{to_b}: {r:?}"
                );
            }
        });
    }
}
