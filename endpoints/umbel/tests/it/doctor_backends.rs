//! Integration tests for phase 6 doctor checks (`backends.*`, `keyring.*`, `store.epochs`) and
//! runtime-role keyring separation at startup (phase 6 step 5, #3312).

use std::path::Path;

use afd::fixed_clock;
use serde_json::{Value, json};
use umbel::HostBuilder;
use umbel_store::StoreError;
use umbel_store_postgres::{
    FilesKeyring, KeyringBackend, PgConnectConfig, PgEndpoint, PgPool, PgRoleCredentials,
    check_pooling_roundtrip,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::backends_pg::{
    PgTomlOptions, assert_no_secrets_leaked, collect_secrets, find_check, render_pg_toml,
    run_umbel_json, run_with_isolated_softhsm, runtime_pool, write_workspace,
};
use crate::support::{self, Scripted};

const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;

fn run_doctor_at(dir: &Path, now_ms: i64) -> Value {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let run = rt.block_on(support::cli_with(
        dir,
        &["call", "workspace-doctor"],
        Scripted::no_terminal(),
        |b| b.with_clock(fixed_clock(now_ms)),
    ));
    run.json()
}

/// Tests `backends.{reachable,server,roles,pooling,database,schema,rls}`,
/// `keyring.{opens,root_age,backup}`, and `store.epochs` (fresh, 1 epoch late warn, 4 epochs late
/// fail, and `EpochInUse` fail).
#[test]
fn doctor_backends_roles_pooling_database_schema_rls_and_epochs() {
    let content = PgCluster::start().expect("start content PG cluster");
    let secrets = collect_secrets(&content, None, None);

    // 1. Unreachable backend fails `backends.reachable` and skips dependent checks cleanly.
    {
        let unreachable_toml = render_pg_toml(&PgTomlOptions {
            content: &content,
            pg_keyring: None,
            deletion_delay_days: 0,
            rotate_hours: Some(24),
            recovery_days: Some(30),
            deployment_state: None,
            extra_toml: "",
        })
        .replace(&format!("port = {}", content.port()), "port = 1");
        let ws_bad = write_workspace(&unreachable_toml);
        let (_, doc) = run_umbel_json(ws_bad.path(), &["call", "workspace-doctor"]);
        assert_eq!(
            find_check(&doc, "backends.reachable")["status"],
            json!("fail")
        );
        assert_eq!(find_check(&doc, "backends.server")["status"], json!("skip"));
        assert_eq!(find_check(&doc, "backends.roles")["status"], json!("skip"));
        assert_eq!(
            find_check(&doc, "backends.pooling")["status"],
            json!("skip")
        );
    }

    let toml = render_pg_toml(&PgTomlOptions {
        content: &content,
        pg_keyring: None,
        deletion_delay_days: 0,
        rotate_hours: Some(24),
        recovery_days: Some(30),
        deployment_state: None,
        extra_toml: "",
    });
    let ws = write_workspace(&toml);

    // 2. Before `store-init`: reachable/server/roles/pooling/database pass; schema & keyring fail.
    {
        let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        assert_eq!(
            find_check(&doc, "backends.reachable")["status"],
            json!("pass")
        );
        assert_eq!(find_check(&doc, "backends.server")["status"], json!("pass"));
        assert_eq!(find_check(&doc, "backends.roles")["status"], json!("pass"));
        assert_eq!(
            find_check(&doc, "backends.pooling")["status"],
            json!("pass")
        );
        assert_eq!(
            find_check(&doc, "backends.database")["status"],
            json!("pass")
        );
        assert_eq!(find_check(&doc, "backends.schema")["status"], json!("fail"));
        assert_eq!(find_check(&doc, "keyring.opens")["status"], json!("fail"));
    }

    // 3. Run `store-init`.
    let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
    assert_no_secrets_leaked(&init_out, &secrets);
    assert!(
        init_out.status.success() && init_json["success"] == json!(true),
        "store-init failed: {init_json}"
    );

    // Find main's schema name (`us_<26 base32 chars>`) created by `store-init`.
    let space_schema = content
        .run_sql_socket(
            content.superuser(),
            content.database(),
            "SELECT nspname FROM pg_namespace WHERE nspname LIKE 'us\\_%' ESCAPE '\\' LIMIT 1",
        )
        .expect("query space schema")
        .trim()
        .to_owned();
    assert!(
        space_schema.starts_with("us_"),
        "expected space schema, got: {space_schema:?}"
    );

    // After `store-init`: schema, rls, keyring.opens, keyring.separate, keyring.key_service,
    // keyring.root_age, store.epochs pass; keyring.backup warns; backends.certified fails.
    {
        let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        assert_eq!(find_check(&doc, "backends.schema")["status"], json!("pass"));
        assert_eq!(find_check(&doc, "backends.rls")["status"], json!("pass"));
        assert_eq!(
            find_check(&doc, "backends.certified")["status"],
            json!("fail")
        );
        assert_eq!(find_check(&doc, "keyring.opens")["status"], json!("pass"));
        assert_eq!(
            find_check(&doc, "keyring.separate")["status"],
            json!("pass")
        );
        assert_eq!(
            find_check(&doc, "keyring.key_service")["status"],
            json!("pass")
        );
        assert_eq!(
            find_check(&doc, "keyring.root_age")["status"],
            json!("pass")
        );
        assert_eq!(find_check(&doc, "keyring.backup")["status"], json!("warn"));
        assert_eq!(find_check(&doc, "store.epochs")["status"], json!("pass"));
    }

    // 4. `backends.roles`: over-privileged runtime role flags fail doctor cleanly.
    let runtime_user = content.runtime().user();
    for (grant_sql, revoke_sql, expected_token) in [
        (
            format!("ALTER ROLE \"{runtime_user}\" BYPASSRLS"),
            format!("ALTER ROLE \"{runtime_user}\" NOBYPASSRLS"),
            "BYPASSRLS",
        ),
        (
            format!("ALTER ROLE \"{runtime_user}\" CREATEROLE"),
            format!("ALTER ROLE \"{runtime_user}\" NOCREATEROLE"),
            "CREATEROLE",
        ),
        (
            format!("ALTER ROLE \"{runtime_user}\" CREATEDB"),
            format!("ALTER ROLE \"{runtime_user}\" NOCREATEDB"),
            "CREATEDB",
        ),
        (
            format!("ALTER ROLE \"{runtime_user}\" SUPERUSER"),
            format!("ALTER ROLE \"{runtime_user}\" NOSUPERUSER"),
            "superuser",
        ),
        (
            format!("GRANT CREATE ON SCHEMA umbel_meta TO \"{runtime_user}\""),
            format!("REVOKE CREATE ON SCHEMA umbel_meta FROM \"{runtime_user}\""),
            "CREATE",
        ),
    ] {
        content
            .run_sql_socket(content.superuser(), content.database(), &grant_sql)
            .expect("grant test privilege");
        let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        let check = find_check(&doc, "backends.roles");
        assert_eq!(
            check["status"],
            json!("fail"),
            "backends.roles must fail on {expected_token}: {check}"
        );
        assert!(
            check["message"]
                .as_str()
                .unwrap_or("")
                .contains(expected_token),
            "backends.roles message should name {expected_token}: {check}"
        );
        content
            .run_sql_socket(content.superuser(), content.database(), &revoke_sql)
            .expect("revoke test privilege");
    }

    // 5. `backends.pooling`: direct passes, simulated transaction-pooling proxy fails roundtrip,
    // and broken session advisory lock fails `backends.pooling` in doctor.
    {
        let pool = runtime_pool(&content);
        pool.check_pooling()
            .expect("direct connection passes pooling probe");

        let cfg = PgConnectConfig::runtime(
            PgEndpoint::Tcp {
                host: content.host().to_owned(),
                port: content.port(),
            },
            content.database(),
            PgRoleCredentials::with_password(
                content.runtime().user(),
                content.runtime().password(),
            ),
        )
        .with_ca_file(content.tls().ca_file());
        let p1 = PgPool::connect_runtime(cfg.clone()).expect("pool 1");
        let p2 = PgPool::connect_runtime(cfg.clone()).expect("pool 2");
        let p3 = PgPool::connect_runtime(cfg).expect("pool 3");
        let proxy_res = pool.runtime().block_on(async move {
            let tx1 = p1.inner().get().await.unwrap();
            let tx2 = p2.inner().get().await.unwrap();
            let obs = p3.inner().get().await.unwrap();
            check_pooling_roundtrip(&tx1, &tx2, &obs).await
        });
        assert!(
            matches!(proxy_res, Err(StoreError::Invalid(ref m)) if m.contains("backends.pooling")),
            "simulated transaction-pooling proxy must fail backends.pooling: {proxy_res:?}"
        );

        // Revoking session advisory lock breaks `backends.pooling` inside `workspace-doctor`.
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                &format!(
                    "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_try_advisory_lock(integer, integer) \
                     FROM PUBLIC, \"{runtime_user}\""
                ),
            )
            .expect("revoke pg_try_advisory_lock");
        let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        assert_eq!(
            find_check(&doc, "backends.pooling")["status"],
            json!("fail"),
            "backends.pooling must fail when session advisory lock cannot be held"
        );
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                "GRANT EXECUTE ON FUNCTION pg_catalog.pg_try_advisory_lock(integer, integer) TO PUBLIC",
            )
            .expect("restore pg_try_advisory_lock");
    }

    // 6. `backends.database`: unrelated non-Umbel schema warns, dropping it restores pass.
    {
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                "CREATE SCHEMA rogue_unrelated_app",
            )
            .expect("create extra schema");
        let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        let check = find_check(&doc, "backends.database");
        assert_eq!(check["status"], json!("warn"), "{check}");
        assert!(
            check["message"]
                .as_str()
                .unwrap_or("")
                .contains("rogue_unrelated_app"),
            "{check}"
        );
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                "DROP SCHEMA rogue_unrelated_app",
            )
            .expect("drop extra schema");
        let (_, doc2) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        assert_eq!(
            find_check(&doc2, "backends.database")["status"],
            json!("pass")
        );
    }

    // 7. `backends.rls`: disabling FORCE ROW LEVEL SECURITY on a table fails doctor cleanly.
    {
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                &format!("ALTER TABLE {space_schema}.documents NO FORCE ROW LEVEL SECURITY"),
            )
            .expect("disable force RLS");
        let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        let check = find_check(&doc, "backends.rls");
        assert_eq!(check["status"], json!("fail"), "{check}");
        assert!(
            check["message"]
                .as_str()
                .unwrap_or("")
                .contains("documents"),
            "{check}"
        );
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                &format!("ALTER TABLE {space_schema}.documents FORCE ROW LEVEL SECURITY"),
            )
            .expect("restore force RLS");
        let (_, doc2) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
        assert_eq!(find_check(&doc2, "backends.rls")["status"], json!("pass"));
    }

    // 8. `keyring.backup` & `keyring.root_age` & `store.epochs` (warn at 1 late, fail at 4 late).
    let kr_dir = ws.path().join("state").join("keys").join("keyring");
    let files_kr = FilesKeyring::open(&kr_dir).expect("open files keyring");
    let root_created = files_kr
        .root_key_info()
        .expect("root_key_info")
        .created_at_ms;
    files_kr
        .record_backup_verified(root_created + 1000)
        .expect("record backup verified");

    // Fresh clock: backup now passes and reports its verified age, root_age & store.epochs pass.
    {
        let doc = run_doctor_at(ws.path(), root_created + MS_PER_HOUR);
        let bak = find_check(&doc, "keyring.backup");
        assert_eq!(bak["status"], json!("pass"));
        assert!(
            bak["message"].as_str().unwrap_or("").contains("ago"),
            "keyring.backup must report verified copy age: {bak}"
        );
        assert_eq!(
            find_check(&doc, "keyring.root_age")["status"],
            json!("pass")
        );
        assert_eq!(find_check(&doc, "store.epochs")["status"], json!("pass"));
    }
    // Clock + 49 hours (rotate_hours = 24 -> >1 epoch overdue): `store.epochs` WARNS.
    {
        let doc = run_doctor_at(ws.path(), root_created + 49 * MS_PER_HOUR);
        assert_eq!(
            find_check(&doc, "store.epochs")["status"],
            json!("warn"),
            "1 epoch late must warn"
        );
    }
    // Clock + 121 hours (rotate_hours = 24 -> 4 epochs overdue): `store.epochs` FAILS.
    {
        let doc = run_doctor_at(ws.path(), root_created + 121 * MS_PER_HOUR);
        assert_eq!(
            find_check(&doc, "store.epochs")["status"],
            json!("fail"),
            "4 epochs late must fail"
        );
    }
    // Clock + 401 days: `keyring.root_age` WARNS.
    {
        let doc = run_doctor_at(ws.path(), root_created + 401 * MS_PER_DAY);
        assert_eq!(
            find_check(&doc, "keyring.root_age")["status"],
            json!("warn"),
            "root key older than 400 days must warn"
        );
    }

    // 9. `store.epochs` fails on `EpochInUse` when a retired epoch still has referencing rows.
    {
        content
            .run_sql_socket(
                content.superuser(),
                content.database(),
                &format!(
                    "INSERT INTO {space_schema}.documents \
                     (id_lookup, rev, epoch, collection, doc_type, status, sensitivity, flags, padded_size, updated_at, access, wrapped_key, sealed_id, sealed_body, sealed_meta, sealed_mirror) \
                     VALUES (E'\\\\x01', 1, 1, 'notes', 'doc', 'active', 'standard', 0, 64, {root_created}, ARRAY[E'\\\\x01'::bytea], E'\\\\x01', E'\\\\x01', E'\\\\x01', E'\\\\x01', E'\\\\x01'); \
                     INSERT INTO umbel_meta.epochs (schema_name, epoch, state, created_at, switched_at, retired_at) \
                     VALUES ('{space_schema}', 1, 'retired', {root_created}, {root_created}, {root_created}) \
                     ON CONFLICT (schema_name, epoch) DO UPDATE SET state = 'retired', retired_at = {root_created};"
                ),
            )
            .expect("seed EpochInUse condition");
        let doc = run_doctor_at(ws.path(), root_created + MS_PER_HOUR);
        let check = find_check(&doc, "store.epochs");
        assert_eq!(check["status"], json!("fail"), "{check}");
        assert!(
            check["message"]
                .as_str()
                .unwrap_or("")
                .contains("EpochInUse"),
            "store.epochs must explicitly report EpochInUse: {check}"
        );
    }

    // 10. Mixed-backend safety: when one assigned backend (`pg`) is initialized and a second
    // assigned backend (`pg2`) has no initialized `umbel_meta` schema yet, BOTH `backends.rls`
    // and `store.epochs` MUST FAIL (never report `pass` while skipping the second space!).
    {
        let content2 = PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
            .expect("start second uninitialized content PG cluster");
        let extra_second = format!(
            r#"[spaces.secondary]
title = "Secondary"
backend = "pg2"

[backends.pg2]
kind = "postgres"
host = "{host}"
port = {port}
database = "{db}"
user = "{user}"
password_file = "{pw}"
ca_file = "{ca}"
"#,
            host = content2.host(),
            port = content2.port(),
            db = content2.database(),
            user = content2.runtime().user(),
            pw = content2.runtime().password_file().display(),
            ca = content2.tls().ca_file().display(),
        );
        let mixed_toml = render_pg_toml(&PgTomlOptions {
            content: &content,
            pg_keyring: None,
            deletion_delay_days: 0,
            rotate_hours: Some(24),
            recovery_days: Some(30),
            deployment_state: None,
            extra_toml: &extra_second,
        });
        let ws_mixed = write_workspace(&mixed_toml);
        // Share the initialized files keyring so `pg`'s `main` schema resolves cleanly while
        // `pg2` has never been initialized.
        let src_kr = ws.path().join("state").join("keys").join("keyring");
        let dst_kr = ws_mixed.path().join("state").join("keys").join("keyring");
        copy_dir_recursive(&src_kr, &dst_kr);
        let doc = run_doctor_at(ws_mixed.path(), root_created + MS_PER_HOUR);
        let rls_check = find_check(&doc, "backends.rls");
        assert_eq!(
            rls_check["status"],
            json!("fail"),
            "backends.rls must fail when a second assigned backend is uninitialized: {rls_check}"
        );
        assert!(
            rls_check["message"].as_str().unwrap_or("").contains("pg2"),
            "backends.rls should name the uninitialized assigned backend: {rls_check}"
        );
        let ep_check = find_check(&doc, "store.epochs");
        assert_eq!(
            ep_check["status"],
            json!("fail"),
            "store.epochs must fail when a second assigned backend is uninitialized: {ep_check}"
        );
        assert!(
            ep_check["message"].as_str().unwrap_or("").contains("pg2"),
            "store.epochs should name the uninitialized assigned backend: {ep_check}"
        );
    }

    // 11. Read-only doctor: removing `naming` (`6e616d696e67.key`) from the files keyring MUST NOT
    // cause doctor to mint a replacement `naming` key, MUST fail `backends.rls` and
    // `store.epochs`, and MUST advise restoring the original naming key rather than `store-init`.
    {
        let naming_key_file = kr_dir.join("long_lived").join("6e616d696e67.key");
        assert!(
            naming_key_file.exists(),
            "expected files keyring naming key at {}",
            naming_key_file.display()
        );
        std::fs::remove_file(&naming_key_file).expect("remove naming key file");

        let doc = run_doctor_at(ws.path(), root_created + MS_PER_HOUR);
        let rls_check = find_check(&doc, "backends.rls");
        assert_eq!(
            rls_check["status"],
            json!("fail"),
            "backends.rls must fail when naming key is missing: {rls_check}"
        );
        let rls_fix = rls_check["suggestion"].as_str().unwrap_or("");
        assert!(
            rls_fix.contains("Restore") && !rls_fix.contains("umbel call store-init"),
            "backends.rls must direct recovery of the original naming key, not store-init: {rls_check}"
        );
        let ep_check = find_check(&doc, "store.epochs");
        assert_eq!(
            ep_check["status"],
            json!("fail"),
            "store.epochs must fail when naming key is missing: {ep_check}"
        );
        let ep_fix = ep_check["suggestion"].as_str().unwrap_or("");
        assert!(
            ep_fix.contains("Restore") && !ep_fix.contains("umbel call store-init"),
            "store.epochs must direct recovery of the original naming key, not store-init: {ep_check}"
        );
        assert!(
            !naming_key_file.exists(),
            "workspace-doctor must never create a replacement naming key during inspection"
        );
    }
}

/// A workspace whose default space `garden` is on a PostgreSQL backend nothing listens at, with
/// `space` appended to the space and `rest` to the file. It needs no cluster.
fn unreachable_workspace(space: &str, rest: &str) -> tempfile::TempDir {
    let cert = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
    let dir = write_workspace(&format!(
        r#"config_version = 10
default_space = "garden"

[spaces.garden]
backend = "pg"
{space}

[backends.pg]
kind = "postgres"
host = "127.0.0.1"
port = 1
database = "umbel"
user = "umbel"
password_file = "pg.pw"
admin_user = "umbel_admin"
admin_password_file = "pg.pw"
ca_file = "ca.pem"

[keyring]
kind = "files"
{rest}"#
    ));
    let password = dir.path().join("pg.pw");
    std::fs::write(&password, "unused\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&password, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    std::fs::write(dir.path().join("ca.pem"), cert.cert.pem()).unwrap();
    dir
}

/// The statuses of `records.declared` and `records.own` in the doctor's report on `dir`, on a
/// host with the `notes` fixture compiled in.
fn record_statuses(dir: &Path) -> [Value; 2] {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let doc = rt
        .block_on(support::cli_with(
            dir,
            &["call", "workspace-doctor"],
            Scripted::no_terminal(),
            |b| b.with_compiled(umbel::plugins::sdk(support::records::Notes::new())),
        ))
        .json();
    ["records.declared", "records.own"].map(|id| find_check(&doc, id)["status"].clone())
}

/// An unreachable space fails only the record checks that would have read something there (#6276).
#[test]
fn an_unreachable_space_fails_only_the_record_checks_it_has_something_for() {
    let neither = unreachable_workspace("", "");
    assert_eq!(
        record_statuses(neither.path()),
        [json!("pass"), json!("pass")]
    );

    let owns = unreachable_workspace(
        "person = \"human:local\"\n[spaces.garden.collections.journal]\nroot = \"content/journal\"\nown = true",
        "",
    );
    assert_eq!(record_statuses(owns.path()), [json!("pass"), json!("fail")]);

    let declares = unreachable_workspace(
        "",
        "[plugins]\nenabled = [\"notes\"]\n[plugins.notes]\nsource = \"compiled:notes\"\n[plugins.notes.grants.records_write]\nallow = [\"garden\"]\n",
    );
    assert_eq!(
        record_statuses(declares.path()),
        [json!("fail"), json!("pass")]
    );
}

fn copy_dir_recursive(src: &Path, dst: &Path) {
    std::fs::create_dir_all(dst).expect("create dst dir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dst, std::fs::Permissions::from_mode(0o700));
    }
    for entry in std::fs::read_dir(src).expect("read src dir") {
        let entry = entry.expect("dir entry");
        let ty = entry.file_type().expect("file type");
        let target = dst.join(entry.file_name());
        if ty.is_dir() {
            copy_dir_recursive(&entry.path(), &target);
        } else if ty.is_file() {
            std::fs::copy(entry.path(), &target).expect("copy file");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600));
            }
        }
    }
}

/// Tests `keyring.separate` (same-cluster refusal, distinct-cluster pass, and fail-closed on
/// revoked `pg_control_system()` under the runtime role in BOTH doctor AND `check_backends_at_start`),
/// plus `keyring.key_service` software-token handling (SoftHSM refused outside `testkit` builds).
#[test]
fn doctor_keyring_separation_revoked_pg_control_system_and_software_token() {
    run_with_isolated_softhsm(
        "doctor_backends::doctor_keyring_separation_revoked_pg_control_system_and_software_token",
        |hsm| {
            let [content, keyring] = PgCluster::start_many().expect("start PostgreSQL clusters");

            // 1. Same cluster for content AND keyring: `keyring.separate` MUST FAIL, and
            // `store-init` / `check_backends_at_start` must also fail closed!
            {
                let same_cluster_toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&content, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: None,
                    extra_toml: "",
                });
                let ws_same = write_workspace(&same_cluster_toml);
                let (init_out, init_json) = run_umbel_json(ws_same.path(), &["call", "store-init"]);
                assert!(
                    !init_out.status.success() && init_json["success"] == json!(false),
                    "store-init must refuse same cluster for content and keyring: {init_json}"
                );
            }

            // 2. Distinct clusters: `store-init` succeeds and `keyring.separate` PASSES.
            let sep_toml = render_pg_toml(&PgTomlOptions {
                content: &content,
                pg_keyring: Some((&keyring, &hsm)),
                deletion_delay_days: 7,
                rotate_hours: Some(24),
                recovery_days: Some(30),
                deployment_state: None,
                extra_toml: "",
            });
            let ws = write_workspace(&sep_toml);
            let (init_out, init_json) = run_umbel_json(ws.path(), &["call", "store-init"]);
            assert!(
                init_out.status.success() && init_json["success"] == json!(true),
                "store-init with separate clusters failed: {init_json}"
            );

            {
                let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
                assert_eq!(
                    find_check(&doc, "backends.database")["status"],
                    json!("pass")
                );
                assert_eq!(find_check(&doc, "keyring.opens")["status"], json!("pass"));
                assert_eq!(
                    find_check(&doc, "keyring.separate")["status"],
                    json!("pass")
                );
                // `cargo test` enables `umbel/testkit` via `[dev-dependencies]`, so SoftHSM is
                // admitted as a testkit token (non-testkit refusal is unit-tested in `backends::doctor`).
                assert_eq!(
                    find_check(&doc, "keyring.key_service")["status"],
                    json!("pass")
                );
            }

            // 3. Revoking `pg_catalog.pg_control_system()` from the runtime role MUST FAIL CLOSED
            // in BOTH `workspace-doctor`'s `keyring.separate` AND `Host::check_backends_at_start()`,
            // naming the `GRANT EXECUTE` statement to restore (spec §4.7 follow-up).
            let runtime_user = content.runtime().user();
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() \
                         FROM PUBLIC, \"{runtime_user}\""
                    ),
                )
                .expect("revoke pg_control_system");

            {
                let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
                let sep = find_check(&doc, "keyring.separate");
                assert_eq!(
                    sep["status"],
                    json!("fail"),
                    "revoked pg_control_system() must fail closed in doctor: {sep}"
                );
                let msg = sep["message"].as_str().unwrap_or("");
                let sug = sep["suggestion"].as_str().unwrap_or("");
                assert!(
                    msg.contains("pg_control_system") && sug.contains("GRANT EXECUTE"),
                    "revoked pg_control_system() must name the grant to restore: {sep}"
                );

                let host = HostBuilder::open(ws.path()).unwrap().seal().unwrap();
                let start_err = host
                    .check_backends_at_start()
                    .expect_err("revoked pg_control_system() must fail closed at start");
                assert!(
                    start_err.message().contains("pg_control_system"),
                    "startup failure must name pg_control_system(): {start_err:?}"
                );
            }

            // Restore grant -> `keyring.separate` passes again.
            content
                .run_sql_socket(
                    content.superuser(),
                    content.database(),
                    &format!(
                        "GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO \"{runtime_user}\""
                    ),
                )
                .expect("restore pg_control_system");
            {
                let (_, doc) = run_umbel_json(ws.path(), &["call", "workspace-doctor"]);
                assert_eq!(
                    find_check(&doc, "keyring.separate")["status"],
                    json!("pass")
                );
            }

            // 4. Same-cluster failure in doctor & startup when a workspace points `[keyring]` at
            // the content cluster (with `umbel_keyring` initialized on the content cluster too).
            {
                // Initialize `umbel_keyring` on `content` directly via `store-init` on a dummy
                // workspace or simply point `[backends.pg]` at `keyring` (which ALREADY has
                // `umbel_keyring` initialized!).
                let same_toml = render_pg_toml(&PgTomlOptions {
                    content: &keyring,
                    pg_keyring: Some((&keyring, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: None,
                    extra_toml: "",
                });
                let ws_same = write_workspace(&same_toml);
                let (_, doc) = run_umbel_json(ws_same.path(), &["call", "workspace-doctor"]);
                let sep = find_check(&doc, "keyring.separate");
                assert_eq!(
                    sep["status"],
                    json!("fail"),
                    "same PG cluster for content and keyring must fail keyring.separate: {sep}"
                );
                let host = HostBuilder::open(ws_same.path()).unwrap().seal().unwrap();
                host.check_backends_at_start()
                    .expect_err("same PG cluster must fail startup check");
            }

            // 5. Unassigned declared backend sharing the keyring cluster MUST STILL fail startup
            // keyring separation even though no space maps to it yet!
            {
                let extra_same_backend = format!(
                    r#"[backends.unused]
kind = "postgres"
host = "{host}"
port = {port}
database = "{db}"
user = "{user}"
password_file = "{pw}"
ca_file = "{ca}"
"#,
                    host = keyring.host(),
                    port = keyring.port(),
                    db = keyring.database(),
                    user = keyring.runtime().user(),
                    pw = keyring.runtime().password_file().display(),
                    ca = keyring.tls().ca_file().display(),
                );
                let toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&keyring, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: None,
                    extra_toml: &extra_same_backend,
                });
                let ws_extra = write_workspace(&toml);
                let host = HostBuilder::open(ws_extra.path()).unwrap().seal().unwrap();
                let err = host
                    .check_backends_at_start()
                    .expect_err("unassigned declared backend on keyring cluster must fail start");
                assert!(
                    err.message().contains("unused") && err.message().contains("separation"),
                    "startup refusal should name the unassigned backend separation failure: {err:?}"
                );

                // A bare `Host::mcp_server()` embedder MUST ALSO enforce the all-declared-backend
                // separation preflight before serving any non-repair command (including
                // `space-list`, which does not target `unused`).
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("tokio runtime");
                let mcp_result = rt.block_on(async {
                    use rmcp::ServiceExt;
                    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                    let server = host.mcp_server();
                    let (mut client_w, server_r) = tokio::io::duplex(1 << 16);
                    let (server_w, client_r) = tokio::io::duplex(1 << 16);
                    let handle = tokio::spawn(async move {
                        if let Ok(running) = server.serve((server_r, server_w)).await {
                            let _ = running.waiting().await;
                        }
                    });
                    let mut reader = BufReader::new(client_r);
                    async fn send(w: &mut tokio::io::DuplexStream, msg: Value) {
                        let mut line = serde_json::to_string(&msg).unwrap();
                        line.push('\n');
                        w.write_all(line.as_bytes()).await.unwrap();
                        w.flush().await.unwrap();
                    }
                    send(
                        &mut client_w,
                        json!({
                            "jsonrpc": "2.0",
                            "id": 1,
                            "method": "initialize",
                            "params": {
                                "protocolVersion": "2025-11-25",
                                "capabilities": {},
                                "clientInfo": { "name": "test-embedder", "version": "0" }
                            }
                        }),
                    )
                    .await;
                    let mut line = String::new();
                    reader.read_line(&mut line).await.unwrap();
                    send(
                        &mut client_w,
                        json!({
                            "jsonrpc": "2.0",
                            "method": "notifications/initialized"
                        }),
                    )
                    .await;
                    send(
                        &mut client_w,
                        json!({
                            "jsonrpc": "2.0",
                            "id": 2,
                            "method": "tools/call",
                            "params": {
                                "name": "afd-call",
                                "arguments": { "command": "space-list", "input": {} }
                            }
                        }),
                    )
                    .await;
                    line.clear();
                    reader.read_line(&mut line).await.unwrap();
                    drop(client_w);
                    let _ = handle.await;
                    serde_json::from_str::<Value>(&line).expect("jsonrpc response")
                });
                let text = mcp_result["result"]["content"][0]["text"]
                    .as_str()
                    .unwrap_or("");
                let inner: Value =
                    serde_json::from_str(text).unwrap_or_else(|_| mcp_result.clone());
                assert_eq!(
                    inner["success"],
                    json!(false),
                    "bare Host::mcp_server() must refuse serving when an unassigned backend fails separation: {mcp_result}"
                );
            }

            // 6. Keyring outage returns retryable `KEYRING_UNAVAILABLE` across startup,
            // `store-init`, and `store-certify` (distinct from `STORE_UNAVAILABLE`).
            {
                let unreachable_kr_toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&keyring, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: None,
                    extra_toml: "",
                })
                .replace(&format!("port = {}", keyring.port()), "port = 1");
                let ws_kr_down = write_workspace(&unreachable_kr_toml);
                let host = HostBuilder::open(ws_kr_down.path())
                    .unwrap()
                    .seal()
                    .unwrap();
                let err = host
                    .check_backends_at_start()
                    .expect_err("unreachable keyring must fail startup");
                assert_eq!(
                    err.code(),
                    "KEYRING_UNAVAILABLE",
                    "keyring outage must report KEYRING_UNAVAILABLE, not STORE_UNAVAILABLE: {err:?}"
                );
                assert!(
                    err.retryable(),
                    "startup KEYRING_UNAVAILABLE must preserve retryable=true: {err:?}"
                );

                let (init_out, init_json) =
                    run_umbel_json(ws_kr_down.path(), &["call", "store-init"]);
                assert!(!init_out.status.success(), "{init_json}");
                assert_eq!(
                    init_json["error"]["code"],
                    json!("KEYRING_UNAVAILABLE"),
                    "store-init keyring outage must report KEYRING_UNAVAILABLE: {init_json}"
                );
                assert_eq!(
                    init_json["error"]["retryable"],
                    json!(true),
                    "store-init KEYRING_UNAVAILABLE must be retryable: {init_json}"
                );

                // Initialize content metadata first (using the reachable keyring) so
                // `store-certify` reaches its keyring open step and reports `KEYRING_UNAVAILABLE`.
                let live_toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&keyring, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: None,
                    extra_toml: "",
                });
                let ws_live = write_workspace(&live_toml);
                let (ok_out, ok_json) = run_umbel_json(ws_live.path(), &["call", "store-init"]);
                assert!(ok_out.status.success(), "seed store-init failed: {ok_json}");

                let (cert_out, cert_json) =
                    run_umbel_json(ws_kr_down.path(), &["call", "store-certify", "backend=pg"]);
                assert!(!cert_out.status.success(), "{cert_json}");
                assert_eq!(
                    cert_json["error"]["code"],
                    json!("KEYRING_UNAVAILABLE"),
                    "store-certify keyring outage must report KEYRING_UNAVAILABLE: {cert_json}"
                );
                assert_eq!(
                    cert_json["error"]["retryable"],
                    json!(true),
                    "store-certify KEYRING_UNAVAILABLE must be retryable: {cert_json}"
                );
            }

            // 7. Content outage (with keyring reachable!) returns retryable `STORE_UNAVAILABLE`
            // across startup, `store-init`, and `store-certify` (never mislabelled
            // `KEYRING_UNAVAILABLE`).
            {
                let unreachable_content_toml = render_pg_toml(&PgTomlOptions {
                    content: &content,
                    pg_keyring: Some((&keyring, &hsm)),
                    deletion_delay_days: 7,
                    rotate_hours: Some(24),
                    recovery_days: Some(30),
                    deployment_state: None,
                    extra_toml: "",
                })
                .replace(&format!("port = {}", content.port()), "port = 1");
                let ws_db_down = write_workspace(&unreachable_content_toml);
                let host = HostBuilder::open(ws_db_down.path())
                    .unwrap()
                    .seal()
                    .unwrap();
                let err = host
                    .check_backends_at_start()
                    .expect_err("unreachable content DB must fail startup");
                assert_eq!(
                    err.code(),
                    "STORE_UNAVAILABLE",
                    "content outage must report STORE_UNAVAILABLE, not KEYRING_UNAVAILABLE: {err:?}"
                );
                assert!(
                    err.retryable(),
                    "startup STORE_UNAVAILABLE must preserve retryable=true: {err:?}"
                );

                let (init_out, init_json) =
                    run_umbel_json(ws_db_down.path(), &["call", "store-init"]);
                assert!(!init_out.status.success(), "{init_json}");
                assert_eq!(
                    init_json["error"]["code"],
                    json!("STORE_UNAVAILABLE"),
                    "store-init content outage must report STORE_UNAVAILABLE: {init_json}"
                );
                assert_eq!(
                    init_json["error"]["retryable"],
                    json!(true),
                    "store-init STORE_UNAVAILABLE must be retryable: {init_json}"
                );

                let (cert_out, cert_json) =
                    run_umbel_json(ws_db_down.path(), &["call", "store-certify", "backend=pg"]);
                assert!(!cert_out.status.success(), "{cert_json}");
                assert_eq!(
                    cert_json["error"]["code"],
                    json!("STORE_UNAVAILABLE"),
                    "store-certify content outage must report STORE_UNAVAILABLE: {cert_json}"
                );
                assert_eq!(
                    cert_json["error"]["retryable"],
                    json!(true),
                    "store-certify STORE_UNAVAILABLE must be retryable: {cert_json}"
                );
            }
        },
    );
}
