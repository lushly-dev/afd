//! Pass 10 regression tests for space moves (#3319):
//! - `#186`: Retiring an aborted embedded target preserves the signed `aborted` `MoveRecord` inside
//!   `move.json` so authenticated lookup still verifies it after `store.sqlite3` is deleted, and
//!   tampering with `move.json`'s `moveRecord` fails closed with `STORE_CORRUPT`.
//! - `#189`: Under D240, opening a fresh `SqliteMemoryStore`, reading an absent memory store, and
//!   calling `read_embedded_memory_store_id_fast` on a quiescent documents-only space touch no
//!   SQLite database and create zero files (`move.lock`, `memory.sqlite3`, `-wal`/`-shm`); fast
//!   `store.sqlite3` identity probes create no `move.lock` or `memory.sqlite3`.
//! - `#190`: On Unix, an absent-memory read and fast `store_id` probe on a directory containing a
//!   literal `\` still detect `move.json` retirement and read `store.sqlite3` cleanly.
//! - `#187`: Hosted (`[auth] mode = "oauth"`) move exit-criterion check with operator and
//!   non-operator readers comparing complete `event-list`, `space-list`, document, graph, lexical,
//!   and memory results across `embedded -> pg1`, verifying sealed `v1.` cursors are issued before
//!   switch and accepted seamlessly after switch.

use std::collections::BTreeSet;

use serde_json::{Value, json};
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, MemoryStore as _, ReadFlags};
use umbel_store::{DocumentStore as _, Expect, ReaderFilter, StoreError};
use umbel_store_postgres::{ATTEST_KEY, FilesKeyring, KeyringBackend};
use umbel_testkit_pg::PgCluster;

use super::*;
use crate::backends_pg::{assert_no_secrets_leaked, collect_secrets, write_workspace};

fn list_dir_recursive(root: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("read_dir") {
            let path = entry.expect("dir entry").path();
            let rel = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .into_owned();
            if path.is_dir() {
                stack.push(path);
            }
            out.insert(rel);
        }
    }
    out
}

/// 1. `#186`: Aborting a move into `embedded` preserves the signed `aborted` `MoveRecord` in
///    `move.json` even after `store.sqlite3` is deleted, and tampering with it fails closed.
/// 2. `#189`: Opening a fresh `SqliteMemoryStore`, reading an absent memory store, and calling
///    fast identity probes on a quiescent docs-only space create ZERO files (`-wal`/`-shm`).
/// 3. `#190`: On Unix, a directory path containing a literal `\` still observes `move.json`
///    retirement on an absent-memory read.
#[test]
fn aborted_embedded_target_preserves_signed_record_quiescent_probe_and_unix_backslash() {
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
    init_and_certify_backends(ws.path(), &opts_cli("pg1"), &["pg1"], &secrets);

    let emb_opts = umbel_store_embedded::StoreOptions::default();
    let space_dir = ws.path().join("state/spaces/main");

    // --- Part A (`#186`): move `pg1 -> embedded`, then abort, and verify signed record in `move.json` ---
    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "embedded"],
        Some(T0 + 100),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "move pg1 -> embedded failed: {mv_json}"
    );
    let move_id = mv_json["data"]["moveId"]
        .as_str()
        .expect("moveId")
        .to_owned();

    let (ab_out, ab_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-move-abort", "space=main"],
        Some(T0 + 200),
    );
    assert_no_secrets_leaked(&ab_out, &secrets);
    assert!(
        ab_out.status.success(),
        "store-move-abort failed: {ab_json}"
    );
    assert!(
        !space_dir.join("store/store.sqlite3").exists(),
        "aborted embedded target store.sqlite3 must be deleted"
    );

    let moved_raw = std::fs::read_to_string(space_dir.join("move.json")).expect("read move.json");
    let moved_val: Value = serde_json::from_str(&moved_raw).expect("parse move.json");
    assert_eq!(moved_val["state"], json!("retired"));
    assert_eq!(moved_val["aborted"], json!(true));
    assert!(
        moved_val["moveRecord"].is_string(),
        "move.json for aborted embedded target MUST preserve signed moveRecord: {moved_val}"
    );

    let state = umbel_store_embedded::inspect_embedded_move_state(&space_dir, emb_opts)
        .expect("inspect retired embedded target");
    assert!(state.retired_aborted);
    let preserved_raw = state
        .move_record_json
        .expect("inspect_embedded_move_state MUST expose preserved signed move_record_json");
    let preserved_val: Value = serde_json::from_str(&preserved_raw).expect("parse moveRecord");
    assert_eq!(preserved_val["id"], json!(move_id));
    assert_eq!(preserved_val["state"], json!("aborted"));
    assert!(
        preserved_val["mac"].as_str().is_some_and(|m| !m.is_empty()),
        "preserved moveRecord must carry its HMAC: {preserved_val}"
    );

    // Verify attest key exists and tampering with `move.json`'s `moveRecord` fails closed with `STORE_CORRUPT`!
    let files_kr = FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open keyring");
    let _attest = files_kr
        .get_or_create_long_lived(ATTEST_KEY)
        .expect("attest key");
    let mut tampered = moved_val.clone();
    tampered["moveRecord"] = json!(preserved_raw.replace("\"aborted\"", "\"switched\""));
    std::fs::write(
        space_dir.join("move.json"),
        serde_json::to_vec_pretty(&tampered).unwrap(),
    )
    .expect("write tampered move.json");
    write_toml(ws.path(), &render_move_toml(&opts_cli("embedded")));
    let (tamp_out, tamp_json) = run_umbel_json_at(
        ws.path(),
        &["call", "store-show", "space=main"],
        Some(T0 + 300),
    );
    assert_no_secrets_leaked(&tamp_out, &secrets);
    assert!(
        !tamp_out.status.success() && tamp_json["error"]["code"] == json!("STORE_CORRUPT"),
        "tampered move.json moveRecord MUST fail closed with STORE_CORRUPT: {tamp_json}"
    );

    // --- Part B (`#189`): quiescent docs-only space open + read + fast probes create ZERO files ---
    let quiet_td = tempfile::tempdir().expect("quiescent tempdir");
    let quiet_dir = quiet_td.path().join("space-main");
    {
        let sqlite = umbel_store_embedded::SqliteStore::open(&quiet_dir, "main", emb_opts)
            .expect("open quiescent sqlite");
        let mut doc = samples::document("notes/q", &["space"], "quiescent doc", "q-1");
        doc.space = "main".to_owned();
        doc.envelope.space = "main".to_owned();
        sqlite.put_document(doc, Expect::Absent).expect("put doc");
    }
    // Remove `move.lock` if created during open so we confirm NONE of the read-only probes create
    // `move.lock`, `store.sqlite3-wal`, or `store.sqlite3-shm`!
    let _ = std::fs::remove_file(quiet_dir.join("move.lock"));
    let before_files = list_dir_recursive(&quiet_dir);
    assert!(
        !before_files
            .iter()
            .any(|p| p.ends_with("-wal") || p.ends_with("-shm")),
        "precondition: quiescent store has no -wal/-shm sidecars: {before_files:?}"
    );

    let reader_ada =
        ReaderFilter::tokens(vec!["space".to_owned(), "principal:human:ada".to_owned()])
            .expect("reader");
    let mem = umbel_store_embedded::SqliteMemoryStore::open(&quiet_dir, "main", emb_opts)
        .expect("open fresh SqliteMemoryStore");
    assert!(
        !quiet_dir.join("move.lock").exists()
            && !quiet_dir.join("store/memory.sqlite3").exists()
            && !quiet_dir.join("store/memory.keys").exists(),
        "SqliteMemoryStore::open must not create move.lock, memory.sqlite3, or memory.keys"
    );
    // Re-snapshot after open (D240 forbids `immutable=1`, so open's interrupted-import check on
    // `store.sqlite3` may create WAL sidecars, while subsequent absent-memory reads and memory
    // probes must touch ZERO SQLite DBs and create ZERO files!).
    let _ = std::fs::remove_file(quiet_dir.join("store/store.sqlite3-wal"));
    let _ = std::fs::remove_file(quiet_dir.join("store/store.sqlite3-shm"));
    let before_read_files = list_dir_recursive(&quiet_dir);
    assert_eq!(before_read_files, before_files);
    let err = mem
        .get("mem-missing", AsOf::at(T0), ReadFlags::at(T0), &reader_ada)
        .expect_err("absent memory read");
    assert!(matches!(err, StoreError::NotProvisioned));
    assert_eq!(
        umbel_store_embedded::read_embedded_memory_store_id_fast(&quiet_dir, emb_opts)
            .expect("read_embedded_memory_store_id_fast"),
        None
    );
    let after_mem_files = list_dir_recursive(&quiet_dir);
    assert_eq!(
        after_mem_files, before_read_files,
        "D240: absent memory read + absent memory identity probe MUST touch no SQLite DB and create zero files"
    );

    // Fast `store.sqlite3` probes use normal read-only SQLite (D240 forbids `immutable=1`) and
    // must still create neither `move.lock` nor `memory.sqlite3`.
    let (sid, rec) = umbel_store_embedded::read_embedded_store_binding_fast(&quiet_dir, emb_opts)
        .expect("read_embedded_store_binding_fast");
    assert!(sid.is_some() && rec.is_none());
    assert_eq!(
        umbel_store_embedded::read_embedded_store_id_fast(&quiet_dir, emb_opts)
            .expect("read_embedded_store_id_fast"),
        sid
    );
    assert!(
        !quiet_dir.join("move.lock").exists() && !quiet_dir.join("store/memory.sqlite3").exists(),
        "fast store identity probes must not create move.lock or memory.sqlite3"
    );

    // --- Part C (`#190`): Unix directory name containing literal `\` still observes retirement ---
    #[cfg(unix)]
    {
        let bs_td = tempfile::tempdir().expect("backslash tempdir");
        let bs_dir = bs_td.path().join(r"ws\with\backslash").join("main");
        {
            let sqlite = umbel_store_embedded::SqliteStore::open(&bs_dir, "main", emb_opts)
                .expect("open sqlite under backslash dir");
            let mut doc = samples::document("notes/bs", &["space"], "backslash doc", "bs-1");
            doc.space = "main".to_owned();
            doc.envelope.space = "main".to_owned();
            sqlite.put_document(doc, Expect::Absent).expect("put doc");
        }
        // Write D240 `retiring` `move.json` cleanly while `store.sqlite3` has no `-wal`/`-shm`,
        // verifying that a Unix directory path containing literal `\` still observes retirement.
        let live_sid: String = {
            let conn = rusqlite::Connection::open(bs_dir.join("store/store.sqlite3"))
                .expect("open store.sqlite3");
            let sid: String = conn
                .query_row("SELECT value FROM meta WHERE key = 'store_id'", [], |r| {
                    r.get(0)
                })
                .expect("read store_id");
            let _: i64 = conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| r.get(0))
                .expect("checkpoint");
            sid
        };
        // Open a lazy memory handle (with verifier) before writing `retiring` `move.json` so we
        // exercise both fast `store_id` lookup and absent-memory retirement detection under a Unix
        // path containing literal `\` (`#190`).
        assert_eq!(
            umbel_store_embedded::read_embedded_store_id_fast(&bs_dir, emb_opts)
                .expect("fast store_id probe under backslash dir"),
            Some(live_sid.clone())
        );
        let mem_bs = umbel_store_embedded::SqliteMemoryStore::open(&bs_dir, "main", emb_opts)
            .expect("open memory handle under backslash dir")
            .with_move_record_verifier(test_move_record_verifier());
        let move_rec_json = format!(
            r#"{{"id":"mv-bs-190","space":"main","state":"switched","from":{{"backend":"embedded","storeId":"{live_sid}"}},"to":{{"backend":"pg1","storeId":"mv:mv-bs-190:pg"}}}}"#
        );
        std::fs::write(
            bs_dir.join("move.json"),
            serde_json::to_vec_pretty(&json!({
                "version": 1,
                "state": "retiring",
                "moveId": "mv-bs-190",
                "storeId": live_sid,
                "targetBackend": "pg1",
                "retiredAt": "2026-12-01T00:00:00.000Z",
                "aborted": false,
                "moveRecord": move_rec_json
            }))
            .unwrap(),
        )
        .expect("write retiring move.json");
        let retired_err = mem_bs
            .get("mem-missing", AsOf::at(T0), ReadFlags::at(T0), &reader_ada)
            .expect_err("absent memory read under backslash dir must observe retiring move.json");
        assert!(
            matches!(retired_err, StoreError::Retired { to: Some(ref t) } if t == "pg1"),
            "expected StoreError::Retired(pg1) under Unix backslash path, got: {retired_err:?}"
        );
    }
}

fn render_hosted_move_toml(main_backend: &str, pg1: &PgCluster, include_probes: bool) -> String {
    let mut s = String::from("config_version = 10\ndefault_space = \"main\"\n");
    s.push_str("\n[principal]\nlocal_id = \"corp/ada\"\n");
    s.push_str(
        "\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[auth]\nmode = \"oauth\"\n[auth.namespaces.corp]\n[auth.issuers.corp-idp]\nissuer = \"https://idp.example.com\"\naccess_tokens = true\nnamespace = \"corp\"\n",
    );
    s.push_str("\n[store]\nmax_freeze_minutes = 60\n");

    s.push_str("\n[spaces.main]\n");
    if main_backend != "embedded" {
        s.push_str(&format!("backend = {}\n", toml_str(main_backend)));
    }
    s.push_str("readers = [\"human:corp/ada\", \"human:corp/bob\", \"human:corp/cy\"]\n");
    if include_probes {
        s.push_str("[spaces.main.collections.notes]\nroot = \"spaces/main/notes\"\n");
    }

    s.push_str(
        "\n[spaces.private]\ntitle = \"Operator-only space\"\nreaders = [\"human:corp/ada\"]\n",
    );

    s.push_str(&format!(
        "\n[backends.pg1]\nkind = \"postgres\"\nhost = {}\nport = {}\ndatabase = {}\nuser = {}\npassword_file = {}\nadmin_user = {}\nadmin_password_file = {}\nca_file = {}\n",
        toml_str(pg1.host()),
        pg1.port(),
        toml_str(pg1.database()),
        toml_str(pg1.runtime().user()),
        toml_str(&pg1.runtime().password_file().display().to_string()),
        toml_str(pg1.admin().user()),
        toml_str(&pg1.admin().password_file().display().to_string()),
        toml_str(&pg1.tls().ca_file().display().to_string()),
    ));
    s.push_str("\n[keyring]\nkind = \"files\"\n");
    if include_probes {
        s.push_str(
            r#"
[plugins]
enabled = ["sp", "mem"]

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

[plugins.mem]
source = "compiled:mem"

[plugins.mem.grants.memory_write]
allow = ["main"]
"#,
        );
    }
    s
}

async fn snapshot_hosted_reader(host: &Host, actor: Actor) -> Value {
    let docs = call(
        host,
        actor.clone(),
        "sp-read",
        json!({ "space": "main", "op": "doc-list", "args": {} }),
    )
    .await;
    assert!(docs.success, "doc-list failed: {docs:?}");
    let search = call(
        host,
        actor.clone(),
        "sp-read",
        json!({ "space": "main", "op": "index-search-scores", "args": { "text": "hosted shared" } }),
    )
    .await;
    assert!(search.success, "index-search failed: {search:?}");
    let graph = call(
        host,
        actor.clone(),
        "sp-read",
        json!({ "space": "main", "op": "graph-neighbors", "args": { "node": "notes/shared-1" } }),
    )
    .await;
    assert!(graph.success, "graph-neighbors failed: {graph:?}");
    let mem = call(
        host,
        actor.clone(),
        "mem-read",
        json!({ "space": "main", "args": { "op": "recall", "query": "hosted" } }),
    )
    .await;
    assert!(mem.success, "mem-read failed: {mem:?}");
    let events = call(
        host,
        actor.clone(),
        "event-list",
        json!({ "space": "main", "limit": 100 }),
    )
    .await;
    assert!(events.success, "event-list failed: {events:?}");
    let spaces = call(host, actor, "space-list", json!({})).await;
    assert!(spaces.success, "space-list failed: {spaces:?}");

    json!({
        "docs": docs.data,
        "search": search.data,
        "graph": graph.data,
        "mem": mem.data,
        "events": events.data,
        "spaces": spaces.data,
    })
}

/// Capture the genuine operator CLI view (`Transport::Cli` + `AuthMethod::Process`):
/// - `space-list` (MUST include operator-only `private` space hidden from non-operator readers),
/// - `event-list` full list (MUST include ALL events across both `corp/bob` and `corp/ada`),
/// - `event-list limit=1` cursor (MUST be unsealed, unlike non-operator `v1.` sealed cursors).
fn snapshot_operator_cli(ws: &std::path::Path, now_ms: i64) -> (Value, Value, String) {
    let (sp_out, sp_json) = run_umbel_json_at(ws, &["call", "space-list"], Some(now_ms));
    assert!(
        sp_out.status.success(),
        "operator space-list failed: {sp_json}"
    );
    let spaces = sp_json["data"].clone();
    let space_list = spaces["spaces"].as_array().expect("operator spaces array");
    assert!(
        space_list.iter().any(|s| s["id"] == json!("private")),
        "CLI operator MUST see operator-only `private` space: {space_list:?}"
    );

    let (ev_out, ev_json) = run_umbel_json_at(
        ws,
        &["call", "event-list", "space=main", "limit=100"],
        Some(now_ms),
    );
    assert!(
        ev_out.status.success(),
        "operator event-list failed: {ev_json}"
    );
    let events = ev_json["data"].clone();

    let (p1_out, p1_json) = run_umbel_json_at(
        ws,
        &["call", "event-list", "space=main", "limit=1"],
        Some(now_ms),
    );
    assert!(
        p1_out.status.success(),
        "operator event-list page1 failed: {p1_json}"
    );
    let cursor = p1_json["data"]["cursor"]
        .as_str()
        .expect("operator event-list page1 cursor")
        .to_owned();
    assert!(
        !cursor.starts_with("v1."),
        "CLI operator cursor MUST be unsealed (not `v1.`), got: {cursor:?}"
    );
    (spaces, events, cursor)
}

/// `#187` / `#203`: Hosted (`[auth] mode = "oauth"`) move exit-criterion test with a genuine CLI
/// operator view (`Transport::Cli` + `AuthMethod::Process`) AND three non-operator OAuth readers
/// (`corp/ada`, `corp/bob`, `corp/cy`): compares full `event-list`, `space-list`, documents,
/// graph, lexical search, and memory across `embedded -> pg1`, confirms operator sees
/// operator-only `private` space + unsealed cursor while non-operator cursors are sealed (`v1.`),
/// and uses Bob's pre-move sealed cursor AFTER switch.
#[tokio::test]
async fn hosted_sealed_positions_non_operator_readers_and_pre_move_cursor_across_move() {
    let pg1 = PgCluster::start().expect("start pg1");
    let secrets = collect_secrets(&pg1, None, None);
    let ws = write_workspace("");

    // Initialize workspace & certify `pg1` using hosted OAuth config.
    write_toml(ws.path(), &render_hosted_move_toml("embedded", &pg1, false));
    let (init_out, init_json) = run_umbel_json_at(ws.path(), &["call", "store-init"], Some(T0));
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(init_out.status.success(), "store-init failed: {init_json}");
    umbel_store::blocking::in_blocking(|| {
        let kr = Keyring::new(std::sync::Arc::new(
            FilesKeyring::open(ws.path().join("state/keys/keyring")).expect("open files keyring"),
        ));
        certify_cluster_with_scope(&kr, &pg1, CertificationScope::Space);
    });

    write_toml(ws.path(), &render_hosted_move_toml("embedded", &pg1, true));
    let ada = human("corp/ada");
    let bob = human("corp/bob");
    let cy = human("corp/cy");

    let (before_ada, before_bob, before_cy, bob_pre_move_cursor, bob_page2_before) = {
        let host = seal_probes_at(ws.path(), T0 + 10);

        // Seed 4 documents (producing 4 events with mixed visibility!) + lexical index + graph + memory.
        for (doc_id, body, access) in [
            ("notes/shared-1", "hosted shared one", json!(["space"])),
            (
                "notes/bob-1",
                "hosted bob private note",
                json!(["principal:human:corp/bob"]),
            ),
            (
                "notes/ada-1",
                "hosted ada secret note",
                json!(["principal:human:corp/ada"]),
            ),
            ("notes/shared-2", "hosted shared two", json!(["space"])),
        ] {
            let r = call(
                &host,
                ada.clone(),
                "sp-write",
                json!({
                    "space": "main",
                    "op": "doc-put",
                    "args": { "id": doc_id, "text": body, "access": access }
                }),
            )
            .await;
            assert!(r.success, "put {doc_id} failed: {r:?}");
        }
        let idx = call(
            &host,
            ada.clone(),
            "sp-write",
            json!({
                "space": "main",
                "op": "index-replace",
                "args": {
                    "id": "notes/shared-1",
                    "text": "hosted shared one",
                    "applied": 4
                }
            }),
        )
        .await;
        assert!(idx.success, "index put failed: {idx:?}");
        let gr = call(
            &host,
            ada.clone(),
            "sp-write",
            json!({
                "space": "main",
                "op": "graph-apply",
                "args": {
                    "applied": 4,
                    "edges": [{
                        "from": "notes/shared-1",
                        "to": "notes/shared-2",
                        "kind": "references",
                        "access": ["space"]
                    }]
                }
            }),
        )
        .await;
        assert!(gr.success, "graph apply failed: {gr:?}");
        let mem_shared = call(
            &host,
            ada.clone(),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 1,
                    "share": "space",
                    "subject": "hosted-shared",
                    "text": "hosted shared memory entry",
                    "tags": ["hosted"]
                }
            }),
        )
        .await;
        assert!(mem_shared.success, "mem write failed: {mem_shared:?}");
        let mem_bob = call(
            &host,
            bob.clone(),
            "mem-remember",
            json!({
                "space": "main",
                "args": {
                    "n": 2,
                    "share": "private",
                    "subject": "hosted-bob",
                    "text": "hosted bob personal memory",
                    "tags": ["hosted"]
                }
            }),
        )
        .await;
        assert!(mem_bob.success, "bob mem write failed: {mem_bob:?}");

        let snap_ada = snapshot_hosted_reader(&host, ada.clone()).await;
        let snap_bob = snapshot_hosted_reader(&host, bob.clone()).await;
        let snap_cy = snapshot_hosted_reader(&host, cy.clone()).await;

        // Verify non-operator `corp/bob` receives a SEALED (`v1.`) cursor on `event-list`!
        let page1 = call(
            &host,
            bob.clone(),
            "event-list",
            json!({ "space": "main", "limit": 1 }),
        )
        .await;
        assert!(page1.success, "bob page1 failed: {page1:?}");
        let page1_data = page1.data.expect("page1 data");
        let cursor = page1_data["cursor"]
            .as_str()
            .expect("bob page1 cursor")
            .to_owned();
        assert!(
            cursor.starts_with("v1.") && cursor.len() >= 58,
            "hosted non-operator cursor MUST be sealed (v1.), got: {cursor:?}"
        );
        // Verify non-operator `corp/bob` does NOT see operator-only `private` space in `space-list`.
        let bob_spaces = snap_bob["spaces"]["spaces"].as_array().expect("bob spaces");
        assert!(
            !bob_spaces.iter().any(|s| s["id"] == json!("private")),
            "non-operator bob must not see operator-only space: {bob_spaces:?}"
        );
        // Also capture page 2 using that exact sealed cursor BEFORE the move for parity check.
        let page2_before = call(
            &host,
            bob.clone(),
            "event-list",
            json!({ "space": "main", "limit": 100, "after": cursor }),
        )
        .await;
        assert!(
            page2_before.success,
            "bob page2 before failed: {page2_before:?}"
        );

        (
            snap_ada,
            snap_bob,
            snap_cy,
            cursor,
            page2_before.data.expect("page2 before data"),
        )
    };

    // Capture genuine CLI operator view BEFORE move (sees operator-only `private` space and
    // unsealed `v0:` event-list cursors, `#203`), then execute `store-move main --to pg1` via CLI,
    // switch config to `pg1`, capture CLI operator view AFTER move, and reopen hosted Host for
    // OAuth readers.
    write_toml(ws.path(), &render_hosted_move_toml("embedded", &pg1, false));
    let (op_spaces_before, op_events_before, op_cursor_before) =
        snapshot_operator_cli(ws.path(), T0 + 50);
    assert!(
        op_cursor_before.starts_with("v0:main:"),
        "CLI operator event-list cursor must be unsealed `v0:main:...`, got: {op_cursor_before:?}"
    );
    let cy_cursor = before_cy["events"]["cursor"]
        .as_str()
        .expect("cy event-list cursor");
    assert!(
        cy_cursor.starts_with("v1."),
        "non-operator cy event-list cursor must be sealed `v1.`, got: {cy_cursor:?}"
    );

    let (mv_out, mv_json) = run_umbel_json_at(
        ws.path(),
        &["store", "move", "main", "--to", "pg1"],
        Some(T0 + 100),
    );
    assert_no_secrets_leaked(&mv_out, &secrets);
    assert!(
        mv_out.status.success() && mv_json["data"]["state"] == json!("verified"),
        "hosted move embedded -> pg1 failed: {mv_json}"
    );
    let move_id = mv_json["data"]["moveId"]
        .as_str()
        .expect("hosted moveId")
        .to_owned();

    // First switch config to `pg1` and run content reads on `host_after`, triggering the actual
    // `verified -> switched -> retired` transition and source retirement (`#215`).
    write_toml(ws.path(), &render_hosted_move_toml("pg1", &pg1, true));
    let host_after = seal_probes_at(ws.path(), T0 + 200);

    let after_ada = snapshot_hosted_reader(&host_after, ada.clone()).await;
    let after_bob = snapshot_hosted_reader(&host_after, bob.clone()).await;
    let after_cy = snapshot_hosted_reader(&host_after, cy.clone()).await;

    assert_eq!(
        after_ada, before_ada,
        "non-operator OAuth reader ada full hosted view diverged across move"
    );
    assert_eq!(
        after_bob, before_bob,
        "non-operator OAuth reader bob full hosted view diverged across move"
    );
    assert_eq!(
        after_cy, before_cy,
        "non-operator OAuth reader cy full hosted view diverged across move"
    );

    // Confirm durable move state on `pg1` reached `retired` BEFORE running post-move CLI operator
    // assertions (`#215`), so operator reads truly execute after switch & retirement.
    let post_move_state = umbel_store::blocking::in_blocking(|| {
        let pool = runtime_pool(&pg1);
        umbel_store_postgres::load_move_record(&pool, &move_id)
            .expect("load move record after switch")
            .expect("move row present")
            .state
    });
    assert_eq!(
        post_move_state, "retired",
        "move MUST have switched and retired before post-move CLI operator assertions (#215)"
    );

    // Pass `corp/bob`'s PRE-MOVE sealed cursor AFTER the move and confirm exact match!
    let page2_after = call(
        &host_after,
        bob.clone(),
        "event-list",
        json!({ "space": "main", "limit": 100, "after": bob_pre_move_cursor }),
    )
    .await;
    assert!(
        page2_after.success,
        "pre-move sealed cursor MUST work after switch to pg1: {page2_after:?}"
    );
    assert_eq!(
        page2_after.data.expect("page2 after data"),
        bob_page2_before,
        "pre-move sealed cursor MUST resume at the exact same position after move"
    );
    drop(host_after);

    // Now run the post-move CLI operator view AFTER the switch + retirement completed (`#215`).
    write_toml(ws.path(), &render_hosted_move_toml("pg1", &pg1, false));
    let (op_spaces_after, op_events_after, op_cursor_after) =
        snapshot_operator_cli(ws.path(), T0 + 250);
    assert_eq!(
        op_spaces_after, op_spaces_before,
        "CLI operator space-list diverged across move"
    );
    assert_eq!(
        op_events_after, op_events_before,
        "CLI operator event-list diverged across move"
    );
    assert_eq!(
        op_cursor_after, op_cursor_before,
        "CLI operator unsealed cursor diverged across move"
    );
}
