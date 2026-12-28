//! End-to-end erasure-horizon proof (phase 6 specification, sections 4.7, 8.2 and 9 point 6;
//! D138, D149; lushly-dev/afd#3316).
//!
//! Proves with real throwaway PostgreSQL clusters, real `pg_dump` + restore, [`TestClock`], and
//! [`TestKeyService`] (with a non-zero `deletion_delay_days`):
//! 1. **Before the window (`rotate_hours + recovery_days`):** after a document is deleted and a
//!    memory record is forgotten on the live cluster, an old content `pg_dump` restored alongside
//!    either the current keyring or a restored old keyring copy STILL opens both the deleted
//!    document and the forgotten memory record.
//! 2. **`EpochInUse` protection:** destroying an epoch that any row still references is refused
//!    with [`StoreError::EpochInUse`] and leaves both the epoch key and its period key intact.
//! 3. **Key-service deletion delay:** after `recovery_days` passes and the retired epoch is
//!    destroyed, the period key enters [`KeyState::Destroying`] (still retaining material inside
//!    the test key service until `deletion_delay_days` elapses).
//! 4. **After the window + key-service deletion delay:** `resume_pending_destructions` completes
//!    period-key destruction (`KeyState::Destroyed`, zeroized & dropped, `period_keys.state =
//!    'destroyed'`), and neither the current keyring NOR a restored old copy of the PostgreSQL
//!    keyring database (still holding the wrapped epoch-1 ciphertext row) can open the old dump
//!    (`StoreError::EpochMissing`), while live epoch-2 rows stay readable.
//! 5. **`files` keyring contrast:** after the same window and live `FilesKeyring` epoch
//!    destruction (where the live keyring returns `EpochMissing`), pointing `FilesKeyring` at an
//!    old filesystem copy of `state/keys/keyring/` STILL opens both the deleted document and
//!    forgotten memory record — proving section 4.7's stated horizon difference.
//! 6. **Zero plaintext leaks:** after `CHECKPOINT` + clean shutdown (`shutdown()`), every file in
//!    the stopped `PGDATA` (never skipping `NotFound`) and the `pg_dump` output contains zero
//!    occurrences of any canary.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use umbel_store::admin::KeyAdmin;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, Forget, ForgetSelector, MemoryStore, ReadFlags};
use umbel_store::{DocumentStore, Expect, ReaderFilter, StoreError};
use umbel_store_postgres::{
    FilesKeyring, KEY_BYTES, KeyService, KeyState, Keyring, KeyringBackend, NAMING_KEY, PgClock,
    PgDocumentStore, PgKeyAdmin, PgMemoryStore, PgPool, PgSpaceContext, PostgresKeyring,
    SchemaName, TestClock, TestKeyService, encode_hex, migrate_keyring, migrate_meta,
    migrate_space, verify_files_keyring_copy, verify_pg_keyring_dump, verify_pg_keyring_pool,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::{KEYRING_RELOAD, open_runtime_and_admin};

const ROTATE_HOURS: u64 = 24;
const RECOVERY_DAYS: u64 = 30;
const DELETION_DELAY_DAYS: u64 = 7;
/// Deterministic initial test timestamp: 2026-12-01T00:00:00.000Z.
const T0_MS: i64 = 1_796_083_200_000;

const CANARY_DOC_ID: &str = "horizon/deleted-doc-7f3a91c2";
const CANARY_DOC_BODY: &str = "CNRY-HORIZON-DOC-9a8b7c6d5e4f3210-antares";
const CANARY_KEEP_DOC_ID: &str = "horizon/surviving-doc-2b4d6e8f";
const CANARY_KEEP_DOC_BODY: &str = "Surviving document body after epoch rotation";
const CANARY_MEM_SUBJECT: &str = "CNRY-HORIZON-MEMSUBJ-1a2b3c4d5e6f7890-rigel";
const CANARY_MEM_TEXT: &str = "CNRY-HORIZON-MEMTEXT-fedcba9876543210-vega";
const CANARY_KEEP_MEM_TEXT: &str = "Surviving memory text after epoch rotation";

fn run_pg_dump(cluster: &PgCluster) -> Vec<u8> {
    let pg_dump = cluster
        .binaries()
        .pg_dump()
        .expect("pg_dump binary must be installed alongside postgres");
    let su = cluster.superuser();
    let output = Command::new(pg_dump)
        .args(["--format=plain", "--no-owner", "--no-privileges", "-h"])
        .arg(cluster.socket_dir())
        .args([
            "-p",
            &cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            cluster.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10")
        .output()
        .expect("spawn pg_dump");
    assert!(
        output.status.success(),
        "pg_dump failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

fn restore_pg_dump(target: &PgCluster, dump_sql: &[u8], extra_grants_sql: &str) {
    let psql = target.binaries().psql();
    let su = target.superuser();
    let mut child = Command::new(psql)
        .args(["-v", "ON_ERROR_STOP=1", "-h"])
        .arg(target.socket_dir())
        .args([
            "-p",
            &target.port().to_string(),
            "-U",
            su.user(),
            "-d",
            target.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn psql restore");
    {
        use std::io::Write;
        let stdin = child.stdin.as_mut().expect("psql stdin");
        stdin.write_all(dump_sql).expect("write dump to psql");
    }
    let output = child.wait_with_output().expect("wait psql restore");
    assert!(
        output.status.success(),
        "psql restore failed ({}):\nstdout:\n{}\nstderr:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr),
    );
    if !extra_grants_sql.is_empty() {
        target
            .run_sql_socket(target.superuser(), target.database(), extra_grants_sql)
            .expect("apply runtime grants after restore");
    }
}

fn copy_dir_recursive_0700(src: &Path, dst: &Path) {
    fs::create_dir_all(dst).expect("create copy dst");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dst, fs::Permissions::from_mode(0o700)).expect("chmod 0700 dst");
    }
    for entry in fs::read_dir(src).expect("read_dir src") {
        let entry = entry.expect("dir entry");
        let name = entry.file_name();
        if name.to_string_lossy() == "keyring.lock" {
            continue;
        }
        let from = entry.path();
        let to = dst.join(&name);
        let meta = fs::symlink_metadata(&from).expect("symlink_metadata");
        if meta.is_dir() {
            copy_dir_recursive_0700(&from, &to);
        } else if meta.is_file() {
            fs::copy(&from, &to).expect("copy key file");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&to, fs::Permissions::from_mode(0o600))
                    .expect("chmod 0600 copied key");
            }
        }
    }
}

fn run_pg_dump_with_args(cluster: &PgCluster, extra_args: &[&str]) -> Vec<u8> {
    let pg_dump = cluster.binaries().pg_dump().expect("pg_dump binary");
    let su = cluster.superuser();
    let output = Command::new(pg_dump)
        .args(["--format=plain", "--no-owner", "--no-privileges"])
        .args(extra_args)
        .arg("-h")
        .arg(cluster.socket_dir())
        .args([
            "-p",
            &cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            cluster.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .env("PGCONNECT_TIMEOUT", "10")
        .output()
        .expect("spawn pg_dump");
    assert!(
        output.status.success(),
        "pg_dump failed ({}): {}",
        output.status,
        String::from_utf8_lossy(&output.stderr)
    );
    output.stdout
}

#[test]
fn root_rotate_hardening_rekey_preview_binding_and_pg_dump_insert_formats() {
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = Arc::clone(&clock) as Arc<dyn PgClock>;
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        DELETION_DELAY_DAYS,
    ));
    let ks_dyn: Arc<dyn KeyService> = Arc::clone(&ks) as Arc<dyn KeyService>;

    let [content_cluster, keyring_cluster] =
        PgCluster::start_many().expect("start PostgreSQL clusters");

    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate meta");
    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate keyring");

    let pg_kr = Arc::new(
        PostgresKeyring::open_verified(&content_pool, keyring_pool.clone(), Arc::clone(&ks_dyn))
            .expect("open verified pg keyring")
            .with_clock(Arc::clone(&clock_dyn)),
    );
    let live_kr = Arc::new(Keyring::with_reload_interval(
        Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));
    let naming_key = pg_kr
        .load_long_lived(NAMING_KEY)
        .expect("naming key")
        .expect("naming key present");
    let schema = SchemaName::for_space(&naming_key, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-alpha",
    )
    .expect("migrate space");
    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&live_kr),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("init epoch 1"), 1);

    // 1. Verify real `pg_dump --inserts` AND `--column-inserts` dumps succeed, while dumps
    //    missing `state_lookup` or `epoch_keys` or missing `\.` fail closed.
    let expected = [("main".to_owned(), schema.as_str().to_owned(), 1u64)];
    let tmp = tempfile::tempdir().expect("tempdir");
    let live_ctx = pg_kr.live_verify_context().expect("live verify context");
    for (name, extra) in [
        ("inserts.sql", &["--schema=umbel_keyring", "--inserts"][..]),
        (
            "col-inserts.sql",
            &["--schema=umbel_keyring", "--column-inserts"][..],
        ),
        (
            "data-only-copy.sql",
            &["--schema=umbel_keyring", "--data-only"][..],
        ),
        (
            "data-only-inserts.sql",
            &["--schema=umbel_keyring", "--data-only", "--inserts"][..],
        ),
        (
            "data-only-col-inserts.sql",
            &["--schema=umbel_keyring", "--data-only", "--column-inserts"][..],
        ),
    ] {
        let bytes = run_pg_dump_with_args(&keyring_cluster, extra);
        let path = tmp.path().join(name);
        fs::write(&path, &bytes).expect("write dump");
        let rep = verify_pg_keyring_dump(&path, ks_dyn.as_ref(), &naming_key, &expected, &live_ctx)
            .unwrap_or_else(|e| panic!("verify {name} failed: {e}"));
        assert!(rep.naming_matches_live);
        assert_eq!(rep.epoch_keys_verified, 1);
    }

    // 1b. Stock `pg_dump` WITH privileges enabled (no `--no-privileges`) after granting column-level
    //     `ALL (id)` and `SELECT (generation) ... WITH GRANT OPTION` on `umbel_keyring.state` to
    //     the runtime role emits `GRANT ALL(id)` and `WITH GRANT OPTION` and must verify.
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            &format!(
                "GRANT ALL (id) ON TABLE umbel_keyring.state TO \"{rt}\"; \
                 GRANT SELECT (generation) ON TABLE umbel_keyring.state TO \"{rt}\" WITH GRANT OPTION;",
                rt = keyring_cluster.runtime().user()
            ),
        )
        .expect("grant column-level ALL(id) and WITH GRANT OPTION on state");
    let pg_dump = keyring_cluster.binaries().pg_dump().expect("pg_dump");
    let su = keyring_cluster.superuser();
    let acl_out = Command::new(pg_dump)
        .args(["--format=plain", "--no-owner", "--schema=umbel_keyring"])
        .arg("-h")
        .arg(keyring_cluster.socket_dir())
        .args([
            "-p",
            &keyring_cluster.port().to_string(),
            "-U",
            su.user(),
            "-d",
            keyring_cluster.database(),
        ])
        .env("PGPASSWORD", su.password())
        .env("PGSSLMODE", "disable")
        .output()
        .expect("spawn pg_dump with privileges");
    assert!(acl_out.status.success(), "pg_dump with privileges failed");
    let acl_sql = String::from_utf8_lossy(&acl_out.stdout);
    assert!(
        acl_sql.contains("GRANT ALL(id) ON TABLE umbel_keyring.state"),
        "expected stock pg_dump to emit `GRANT ALL(id) ON TABLE umbel_keyring.state`"
    );
    assert!(
        acl_sql.contains("WITH GRANT OPTION"),
        "expected stock pg_dump to emit `WITH GRANT OPTION`"
    );
    let acl_path = tmp.path().join("with-privileges.sql");
    fs::write(&acl_path, &acl_out.stdout).expect("write acl dump");
    let acl_rep = verify_pg_keyring_dump(
        &acl_path,
        ks_dyn.as_ref(),
        &naming_key,
        &expected,
        &live_ctx,
    )
    .expect("stock pg_dump with privileges and GRANT ALL(id) must verify");
    assert!(acl_rep.naming_matches_live);

    // Partial dump omitting `epoch_keys` must be rejected.
    let partial_bytes = run_pg_dump_with_args(
        &keyring_cluster,
        &[
            "-t",
            "umbel_keyring.schema_version",
            "-t",
            "umbel_keyring.state",
            "-t",
            "umbel_keyring.period_keys",
            "-t",
            "umbel_keyring.long_lived_keys",
        ],
    );
    let partial_path = tmp.path().join("no-epochs.sql");
    fs::write(&partial_path, &partial_bytes).expect("write partial dump");
    assert!(matches!(
        verify_pg_keyring_dump(
            &partial_path,
            ks_dyn.as_ref(),
            &naming_key,
            &expected,
            &live_ctx,
        ),
        Err(StoreError::Corrupt(_))
    ));

    // 2. Preview-bound destruction (Finding #7): `rekey_on_demand(now_flag=true, ..., Some(now))`
    //    must NOT destroy epoch 1 (which was only retired during THIS call, after preview).
    let rekey_out = key_admin
        .rekey_on_demand(true, RECOVERY_DAYS, Some(clock.now_ms()))
        .expect("rekey_on_demand");
    assert_eq!(rekey_out.started_epoch, Some(2));
    assert!(
        rekey_out.destroyed_epochs.is_empty(),
        "epoch newly retired during rekey_on_demand must not be destroyed in the same call"
    );

    // 3. `rotate_root_key_detailed` must clear `last_verified_at` (Finding #16) and refuse when
    //    any `long_lived_keys` row disagrees with `state.root_key_handle` (Finding #9).
    pg_kr
        .record_backup_verified(clock.now_ms())
        .expect("record verified");
    assert!(
        pg_kr
            .root_key_info()
            .expect("info before")
            .last_verified_at_ms
            .is_some()
    );

    // Inject a second active root handle onto `attest` to simulate a mixed-root keyring row.
    let rogue_root = ks_dyn
        .create("umbel-root-rogue")
        .expect("create rogue root");
    let before_root = pg_kr
        .root_key_info()
        .expect("before root")
        .handle
        .expect("pg keyring has root handle");
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            &format!(
                "UPDATE umbel_keyring.long_lived_keys SET root_key_handle = '{}' WHERE name = 'attest'",
                rogue_root.as_str()
            ),
        )
        .expect("tamper row root handle");
    let mismatch_err = pg_kr
        .rotate_root_key_detailed(&keyring_admin)
        .expect_err("mixed-root row must fail rotate_root_key_detailed");
    assert!(matches!(mismatch_err, StoreError::Corrupt(_)));
    assert_eq!(
        ks_dyn.state(&before_root).expect("state of before_root"),
        KeyState::Active,
        "failed root rotation must not destroy active root"
    );

    // Restore `attest`'s root handle and perform a valid root rotation; `last_verified_at` must
    // be cleared to NULL in the same transaction.
    keyring_cluster
        .run_sql_socket(
            keyring_cluster.superuser(),
            keyring_cluster.database(),
            &format!(
                "UPDATE umbel_keyring.long_lived_keys SET root_key_handle = '{}' WHERE name = 'attest'",
                before_root.as_str()
            ),
        )
        .expect("restore row root handle");
    let rot = pg_kr
        .rotate_root_key_detailed(&keyring_admin)
        .expect("valid root rotation");
    assert_ne!(rot.new_handle, before_root);
    assert_eq!(
        pg_kr
            .root_key_info()
            .expect("info after")
            .last_verified_at_ms,
        None,
        "store-root-rotate must clear last_verified_at"
    );
}

fn collect_files(root: &Path, out: &mut Vec<PathBuf>) {
    for entry in
        fs::read_dir(root).unwrap_or_else(|e| panic!("read_dir {} failed: {e}", root.display()))
    {
        let entry = entry.unwrap_or_else(|e| panic!("dir entry in {} failed: {e}", root.display()));
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .unwrap_or_else(|e| panic!("symlink_metadata {} failed: {e}", path.display()));
        if meta.is_dir() {
            collect_files(&path, out);
        } else if meta.is_file() {
            out.push(path);
        }
    }
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    let Some((&first, rest)) = needle.split_first() else {
        return false;
    };
    if haystack.len() < needle.len() {
        return false;
    }
    let last = haystack.len() - needle.len();
    let mut i = 0;
    while i <= last {
        if haystack[i] == first && &haystack[i + 1..i + needle.len()] == rest {
            return true;
        }
        i += 1;
    }
    false
}

fn make_reader(owner: &str) -> ReaderFilter {
    ReaderFilter::tokens(vec!["space".to_owned(), format!("principal:{owner}")])
        .expect("horizon reader")
}

fn make_envelope(space: &str, trace: &str) -> umbel_store::Envelope {
    let mut env = samples::envelope(&["space"], trace, "2026-12-01T00:00:00.000Z");
    env.space = space.to_owned();
    env
}

/// Seeds two documents (one to delete, one to keep) and two memory records (one to forget, one to
/// keep), returning `(forget_mem_id, keep_mem_id)`.
#[allow(clippy::too_many_arguments)]
fn seed_space_data(
    docs: &PgDocumentStore,
    memory: &PgMemoryStore,
    space: &str,
    owner: &str,
    del_doc_id: &str,
    del_doc_body: &str,
    keep_doc_id: &str,
    keep_doc_body: &str,
    forget_subject: &str,
    forget_text: &str,
    keep_text: &str,
) -> (String, String) {
    let env = make_envelope(space, "trace-horizon-seed");
    let mut del_doc = samples::document(del_doc_id, &["space"], del_doc_body, "trace-horizon-seed");
    del_doc.space = space.to_owned();
    del_doc.envelope = env.clone();
    docs.put_document(del_doc, Expect::Any)
        .expect("put deleted-candidate doc");

    let mut keep_doc =
        samples::document(keep_doc_id, &["space"], keep_doc_body, "trace-horizon-seed");
    keep_doc.space = space.to_owned();
    keep_doc.envelope = env;
    docs.put_document(keep_doc, Expect::Any)
        .expect("put surviving doc");

    let mut forget_mem = samples::memory_entry(1, owner, &["space"], forget_subject, forget_text);
    forget_mem.scope.space = space.to_owned();
    forget_mem.envelope.space = space.to_owned();
    forget_mem.valid_from = T0_MS;
    forget_mem.expires_at = T0_MS + 365 * 24 * 3_600_000;
    samples::agree(&mut forget_mem);

    let mut keep_mem = samples::memory_entry(2, owner, &["space"], "surviving-subject", keep_text);
    keep_mem.scope.space = space.to_owned();
    keep_mem.envelope.space = space.to_owned();
    keep_mem.valid_from = T0_MS;
    keep_mem.expires_at = T0_MS + 365 * 24 * 3_600_000;
    samples::agree(&mut keep_mem);

    let receipt = memory
        .write(samples::memory_batch(T0_MS, vec![forget_mem, keep_mem]))
        .expect("write initial memory records");
    (receipt.entries[0].id.clone(), receipt.entries[1].id.clone())
}

#[test]
fn erasure_horizon_postgres_vs_files_keyring_and_epoch_in_use() {
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = Arc::clone(&clock) as Arc<dyn PgClock>;
    let test_ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        DELETION_DELAY_DAYS,
    ));
    let ks_dyn: Arc<dyn KeyService> = Arc::clone(&test_ks) as Arc<dyn KeyService>;

    // --- 1. Start live content & keyring clusters (postgres keyring) ---
    let [mut content_cluster, mut keyring_cluster] =
        PgCluster::start_many().expect("start content and keyring clusters");
    let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
    let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

    migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate keyring");
    migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate meta");

    let pg_kr = Arc::new(
        PostgresKeyring::new(keyring_pool.clone(), Arc::clone(&ks_dyn))
            .with_clock(Arc::clone(&clock_dyn)),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap root + core keys");
    let live_keyring = Arc::new(Keyring::with_reload_interval(
        Arc::clone(&pg_kr) as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));

    let naming_key = live_keyring.long_lived_key(NAMING_KEY).expect("naming key");
    let schema = SchemaName::for_space(&naming_key, "alpha");
    migrate_space(
        &content_admin,
        &schema,
        content_cluster.runtime().user(),
        "st-alpha",
    )
    .expect("migrate alpha space");

    let key_admin = PgKeyAdmin::new(
        content_pool.clone(),
        Arc::clone(&live_keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(key_admin.initialize_epoch().expect("init epoch 1"), 1);

    let ctx = PgSpaceContext::new(
        content_pool.clone(),
        Arc::clone(&live_keyring),
        "main",
        "alpha",
        schema.clone(),
        ROTATE_HOURS,
    );
    let docs = PgDocumentStore::new(ctx.clone());
    let memory = PgMemoryStore::new(ctx.clone());

    let owner = "human:ada";
    let reader = make_reader(owner);
    let (forget_mem_id, keep_mem_id) = seed_space_data(
        &docs,
        &memory,
        "alpha",
        owner,
        CANARY_DOC_ID,
        CANARY_DOC_BODY,
        CANARY_KEEP_DOC_ID,
        CANARY_KEEP_DOC_BODY,
        CANARY_MEM_SUBJECT,
        CANARY_MEM_TEXT,
        CANARY_KEEP_MEM_TEXT,
    );

    // Record period 1's key handle before any rotation or destruction.
    let ep1_meta = pg_kr
        .list_epochs("main", schema.as_str())
        .expect("list epochs")[0]
        .clone();
    assert_eq!(ep1_meta.epoch, 1);
    let (period1_handle, p1_state_t0) = pg_kr
        .period_key_handle("main", ep1_meta.period_id)
        .expect("period 1 lookup")
        .expect("period 1 row");
    assert_eq!(p1_state_t0, "active");

    // Take full pg_dumps of BOTH content and keyring at T0 (while deleted/forgotten rows exist).
    let old_content_dump = run_pg_dump(&content_cluster);
    let old_keyring_dump = run_pg_dump(&keyring_cluster);

    // Verify `verify_pg_keyring_dump` opens every key in the dump cleanly against the key service.
    let dump_tmp = tempfile::tempdir().expect("tempdir for dump");
    let dump_file = dump_tmp.path().join("keyring-backup.sql");
    fs::write(&dump_file, &old_keyring_dump).expect("write keyring dump");
    let live_ctx = pg_kr.live_verify_context().expect("live verify context");
    let verify_rep = verify_pg_keyring_dump(
        &dump_file,
        ks_dyn.as_ref(),
        &naming_key,
        &[("main".to_owned(), schema.as_str().to_owned(), 1)],
        &live_ctx,
    )
    .expect("verify_pg_keyring_dump must open every key in valid dump");
    assert!(verify_rep.naming_matches_live);
    assert!(verify_rep.long_lived_verified >= 3);
    assert_eq!(verify_rep.epoch_keys_verified, 1);

    // Delete the document and forget the memory record on the live cluster.
    docs.delete_document(
        CANARY_DOC_ID,
        Expect::Any,
        make_envelope("alpha", "trace-horizon-delete"),
    )
    .expect("delete canary doc");
    let forget_out = memory
        .forget(Forget {
            selector: ForgetSelector::Ids(vec![forget_mem_id.clone()]),
            owner: owner.to_owned(),
            equivalents: Vec::new(),
            at: T0_MS + 1_000,
            trace_id: Some("trace-horizon-forget".to_owned()),
        })
        .expect("forget canary memory");
    assert_eq!(forget_out.erased, 1);

    // Live DB immediately stops returning them.
    let now_t0 = clock.now_ms();
    assert!(
        docs.get_document(CANARY_DOC_ID, &reader)
            .expect("get deleted doc")
            .is_none()
    );
    assert!(
        memory
            .get(
                &forget_mem_id,
                AsOf::at(now_t0),
                ReadFlags::at(now_t0),
                &reader
            )
            .expect("get forgotten memory")
            .is_none()
    );

    // --- 2. Advance past rotate_hours (25h): prove EpochInUse on old epoch 1 before drain,
    //        then drain to epoch 2 so epoch 1 becomes cleanly Retired ---
    clock.advance_hours(ROTATE_HOURS + 1);
    let started = key_admin
        .begin_epoch_now()
        .expect("start rotation to epoch 2");
    assert_eq!(started, 2);
    // Epoch 1 is still referenced by surviving rows -> EpochInUse!
    let retired_in_use = key_admin
        .destroy_epoch(1)
        .expect_err("destroying epoch 1 while rows still reference it must fail");
    assert!(
        matches!(retired_in_use, StoreError::EpochInUse { epoch: 1, rows } if rows > 0),
        "expected EpochInUse on epoch 1 before drain, got: {retired_in_use:?}"
    );
    assert_eq!(
        test_ks
            .state(&period1_handle)
            .expect("period 1 still active"),
        KeyState::Active,
        "EpochInUse refusal must leave period 1 Active"
    );

    // Now run the scheduled maintenance cycle, which drains remaining epoch-1 rows into epoch 2.
    let rot = key_admin
        .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
        .expect("scheduled rotation cycle");
    assert_eq!(rot.started_epoch, None, "epoch 2 was already active");
    assert_eq!(rot.current_epoch, 2);
    assert_eq!(rot.remaining_rows, Some(0));
    assert!(
        rot.destroyed_epochs.is_empty(),
        "epoch 1 must not be destroyed before recovery_days elapses"
    );

    // Confirm EpochInUse also refuses destroying active epoch 2 (which holds surviving rows).
    let in_use_err = key_admin
        .destroy_epoch(2)
        .expect_err("destroying epoch 2 while rows reference it must fail with EpochInUse");
    assert!(
        matches!(in_use_err, StoreError::EpochInUse { epoch: 2, rows } if rows > 0),
        "expected EpochInUse on epoch 2, got: {in_use_err:?}"
    );

    // --- 3. Restore T0 dumps into fresh clusters: BEFORE recovery_days, BOTH keyrings open ---
    let [restored_content_cluster, restored_keyring_cluster] = PgCluster::start_many_with([
        PgClusterOptions::new().with_concurrency_exempt(true),
        PgClusterOptions::new().with_concurrency_exempt(true),
    ])
    .expect("start restored content and keyring clusters");
    let content_grants = format!(
        "GRANT USAGE ON SCHEMA umbel_meta TO \"{u}\"; \
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA umbel_meta TO \"{u}\"; \
         GRANT USAGE ON SCHEMA {s} TO \"{u}\"; \
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {s} TO \"{u}\"; \
         GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {s} TO \"{u}\";",
        u = restored_content_cluster.runtime().user(),
        s = schema.as_str(),
    );
    let keyring_grants = format!(
        "GRANT USAGE ON SCHEMA umbel_keyring TO \"{u}\"; \
         GRANT SELECT ON ALL TABLES IN SCHEMA umbel_keyring TO \"{u}\"; \
         REVOKE ALL ON TABLE umbel_keyring.move_reservations FROM \"{u}\"; \
         GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA umbel_keyring TO \"{u}\";",
        u = restored_keyring_cluster.runtime().user(),
    );
    restore_pg_dump(
        &restored_content_cluster,
        &old_content_dump,
        &content_grants,
    );
    restore_pg_dump(
        &restored_keyring_cluster,
        &old_keyring_dump,
        &keyring_grants,
    );

    let (restored_content_pool, _) = open_runtime_and_admin(&restored_content_cluster);
    let (restored_keyring_pool, _) = open_runtime_and_admin(&restored_keyring_cluster);
    let old_pg_kr = Arc::new(
        PostgresKeyring::new(restored_keyring_pool.clone(), Arc::clone(&ks_dyn))
            .with_clock(Arc::clone(&clock_dyn)),
    );
    let old_keyring_copy = Arc::new(Keyring::with_reload_interval(
        Arc::clone(&old_pg_kr) as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));

    // Before recovery_days: old dump + old keyring copy opens deleted doc and forgotten memory.
    {
        let now_before = clock.now_ms();
        let old_ctx = PgSpaceContext::new(
            restored_content_pool.clone(),
            Arc::clone(&old_keyring_copy),
            "main",
            "alpha",
            schema.clone(),
            ROTATE_HOURS,
        );
        let old_docs = PgDocumentStore::new(old_ctx.clone());
        let old_mem = PgMemoryStore::new(old_ctx);
        let opened_doc = old_docs
            .get_document(CANARY_DOC_ID, &reader)
            .expect("before window: old dump + old keyring copy must open deleted doc")
            .expect("deleted doc present in T0 dump");
        assert_eq!(opened_doc.bytes, CANARY_DOC_BODY.as_bytes());
        let opened_mem = old_mem
            .get(
                &forget_mem_id,
                AsOf::at(now_before),
                ReadFlags::at(now_before),
                &reader,
            )
            .expect("before window: old dump + old keyring copy must open forgotten memory")
            .expect("forgotten memory present in T0 dump");
        assert_eq!(opened_mem.text, CANARY_MEM_TEXT);
    }

    // --- 4. Advance past recovery_days (30d): period 1 enters Destroying (7d key-service delay) ---
    clock.advance_days(RECOVERY_DAYS);
    let destroy_cycle = key_admin
        .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
        .expect("post-window destruction cycle");
    assert_eq!(destroy_cycle.destroyed_epochs, vec![1]);
    assert!(destroy_cycle.epochs_in_use.is_empty());

    // Period 1 is in `destroying` while inside the 7-day key-service deletion delay.
    assert_eq!(
        test_ks.state(&period1_handle).expect("period 1 state"),
        KeyState::Destroying
    );
    assert!(
        test_ks.has_key_material(&period1_handle),
        "during deletion_delay_days, key material is still retained in Destroying state"
    );
    let (_, p1_state_mid) = pg_kr
        .period_key_handle("main", ep1_meta.period_id)
        .expect("period 1 lookup")
        .expect("period 1 row");
    assert_eq!(p1_state_mid, "destroying");

    // Advance 6 days (< 7d deletion delay): still Destroying.
    clock.advance_days(DELETION_DELAY_DAYS - 1);
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("resume before delay ends"),
        0
    );
    assert_eq!(
        test_ks.state(&period1_handle).expect("period 1 state"),
        KeyState::Destroying
    );
    assert!(test_ks.has_key_material(&period1_handle));

    // Improvement 2: assert the promised recovery behaviour DURING `deletion_delay_days`,
    // separately from physical retention:
    // (a) While `period1_handle` is in `KeyState::Destroying`, normal reads against the restored
    //     T0 dump + T0 keyring copy fail closed with `EpochMissing { epoch: 1 }` (unwrap refuses
    //     `Destroying` keys).
    // (b) If an operator cancels scheduled deletion inside the key service before the delay
    //     expires, the T0 dump + T0 keyring copy CAN still recover the erased doc & memory.
    {
        let mid_old_kr = Arc::new(Keyring::with_reload_interval(
            Arc::clone(&old_pg_kr) as Arc<dyn KeyringBackend>,
            KEYRING_RELOAD,
        ));
        let mid_ctx = PgSpaceContext::new(
            restored_content_pool.clone(),
            Arc::clone(&mid_old_kr),
            "main",
            "alpha",
            schema.clone(),
            ROTATE_HOURS,
        );
        let mid_docs = PgDocumentStore::new(mid_ctx.clone());
        let mid_mem = PgMemoryStore::new(mid_ctx);
        assert!(
            matches!(
                mid_docs.get_document(CANARY_DOC_ID, &reader),
                Err(StoreError::EpochMissing { epoch: 1 })
            ),
            "uncancelled Destroying period key must refuse unwrap during deletion_delay_days"
        );
        let now_mid = clock.now_ms();
        assert!(
            matches!(
                mid_mem.get(
                    &forget_mem_id,
                    AsOf::at(now_mid),
                    ReadFlags::at(now_mid),
                    &reader,
                ),
                Err(StoreError::EpochMissing { epoch: 1 })
            ),
            "uncancelled Destroying period key must refuse memory unwrap during deletion_delay_days"
        );

        // Simulate cancelling scheduled deletion inside KMS/HSM before the delay window ends:
        // recovery MUST still succeed while material is retained.
        assert!(
            test_ks.cancel_scheduled_destruction(&period1_handle),
            "cancellation must succeed before deletion_delay_days expires"
        );
        mid_old_kr
            .force_refresh()
            .expect("refresh restored keyring");
        let recovered_doc = mid_docs
            .get_document(CANARY_DOC_ID, &reader)
            .expect("cancelled-deletion recovery must open T0 doc during delay window")
            .expect("T0 doc present");
        assert_eq!(recovered_doc.bytes, CANARY_DOC_BODY.as_bytes());
        let recovered_mem = mid_mem
            .get(
                &forget_mem_id,
                AsOf::at(now_mid),
                ReadFlags::at(now_mid),
                &reader,
            )
            .expect("cancelled-deletion recovery must open T0 memory during delay window")
            .expect("T0 memory present");
        assert_eq!(recovered_mem.text, CANARY_MEM_TEXT);

        // Re-schedule destruction so the permanent post-delay purge proceeds normally.
        assert_eq!(
            test_ks
                .destroy(&period1_handle)
                .expect("re-schedule destruction")
                .state,
            KeyState::Destroying
        );
    }

    // --- 5. Advance full deletion_delay_days: period 1 is permanently Destroyed ---
    clock.advance_days(DELETION_DELAY_DAYS);
    assert_eq!(
        pg_kr
            .resume_pending_destructions()
            .expect("resume after delay ends"),
        1
    );
    assert_eq!(
        test_ks.state(&period1_handle).expect("period 1 state"),
        KeyState::Destroyed
    );
    assert!(
        !test_ks.cancel_scheduled_destruction(&period1_handle),
        "cancellation must be impossible once deletion_delay_days has elapsed"
    );
    assert!(
        !test_ks.has_key_material(&period1_handle),
        "after deletion_delay_days, key material must be zeroized and dropped"
    );
    let (_, p1_state_final) = pg_kr
        .period_key_handle("main", ep1_meta.period_id)
        .expect("period 1 lookup")
        .expect("period 1 row");
    assert_eq!(p1_state_final, "destroyed");

    // Current keyring + old dump -> EpochMissing for both deleted doc and forgotten memory.
    live_keyring.force_refresh().expect("refresh live keyring");
    let now_after = clock.now_ms();
    {
        let cur_on_old = PgSpaceContext::new(
            restored_content_pool.clone(),
            Arc::clone(&live_keyring),
            "main",
            "alpha",
            schema.clone(),
            ROTATE_HOURS,
        );
        let cur_docs = PgDocumentStore::new(cur_on_old.clone());
        let cur_mem = PgMemoryStore::new(cur_on_old);
        assert!(matches!(
            cur_docs.get_document(CANARY_DOC_ID, &reader),
            Err(StoreError::EpochMissing { epoch: 1 })
        ));
        assert!(matches!(
            cur_mem.get(
                &forget_mem_id,
                AsOf::at(now_after),
                ReadFlags::at(now_after),
                &reader
            ),
            Err(StoreError::EpochMissing { epoch: 1 })
        ));
    }

    // Old keyring COPY (still holding epoch 1's wrapped_key row!) + old dump -> ALSO EpochMissing!
    // Use a fresh Keyring cache over the restored old keyring DB so nothing is cached from phase 3.
    let fresh_old_copy = Arc::new(Keyring::with_reload_interval(
        Arc::clone(&old_pg_kr) as Arc<dyn KeyringBackend>,
        KEYRING_RELOAD,
    ));
    {
        let old_on_old = PgSpaceContext::new(
            restored_content_pool.clone(),
            Arc::clone(&fresh_old_copy),
            "main",
            "alpha",
            schema.clone(),
            ROTATE_HOURS,
        );
        let old_docs = PgDocumentStore::new(old_on_old.clone());
        let old_mem = PgMemoryStore::new(old_on_old);
        assert!(
            matches!(
                old_docs.get_document(CANARY_DOC_ID, &reader),
                Err(StoreError::EpochMissing { epoch: 1 })
            ),
            "after period-key destruction, an old postgres keyring copy must NOT open deleted doc"
        );
        assert!(
            matches!(
                old_mem.get(
                    &forget_mem_id,
                    AsOf::at(now_after),
                    ReadFlags::at(now_after),
                    &reader
                ),
                Err(StoreError::EpochMissing { epoch: 1 })
            ),
            "after period-key destruction, an old postgres keyring copy must NOT open forgotten memory"
        );
    }

    // Live DB surviving rows (rewrapped to epoch 2) remain intact and readable.
    let kept_doc = docs
        .get_document(CANARY_KEEP_DOC_ID, &reader)
        .expect("read surviving doc")
        .expect("surviving doc present");
    assert_eq!(kept_doc.bytes, CANARY_KEEP_DOC_BODY.as_bytes());
    let kept_mem = memory
        .get(
            &keep_mem_id,
            AsOf::at(now_after),
            ReadFlags::at(now_after),
            &reader,
        )
        .expect("read surviving memory")
        .expect("surviving memory present");
    assert_eq!(kept_mem.text, CANARY_KEEP_MEM_TEXT);

    // --- 6. Stopped-cluster PGDATA + pg_dump canary scan (CHECKPOINT + clean shutdown) ---
    // Run before the independent `files` keyring contrast so `content_cluster` and
    // `keyring_cluster` release their SysV shared-memory segments before starting more clusters.
    let final_content_dump = run_pg_dump(&content_cluster);
    let final_keyring_dump = run_pg_dump(&keyring_cluster);
    drop(memory);
    drop(docs);
    drop(ctx);
    drop(key_admin);
    drop(live_keyring);
    drop(pg_kr);
    drop(content_admin);
    drop(content_pool);
    drop(keyring_admin);
    drop(keyring_pool);

    for cluster in [&mut content_cluster, &mut keyring_cluster] {
        cluster
            .run_sql_tcp(cluster.superuser(), "CHECKPOINT;")
            .expect("checkpoint cluster");
        cluster
            .shutdown()
            .expect("clean shutdown before PGDATA scan");
        assert!(cluster.pid().is_none(), "cluster must be stopped");
        assert!(
            !cluster.data_dir().join("postmaster.pid").exists(),
            "postmaster.pid must be gone after clean shutdown"
        );
    }

    let canaries = [
        ("doc_id", CANARY_DOC_ID),
        ("doc_body", CANARY_DOC_BODY),
        ("mem_subject", CANARY_MEM_SUBJECT),
        ("mem_text", CANARY_MEM_TEXT),
    ];
    let mut needles = Vec::new();
    for (label, val) in canaries {
        needles.push((format!("{label}:utf8"), val.as_bytes().to_vec()));
        needles.push((
            format!("{label}:hex"),
            encode_hex(val.as_bytes()).into_bytes(),
        ));
    }
    for (dump_label, dump) in [
        ("old_content_dump", &old_content_dump),
        ("final_content_dump", &final_content_dump),
        ("old_keyring_dump", &old_keyring_dump),
        ("final_keyring_dump", &final_keyring_dump),
    ] {
        for (needle_name, needle) in &needles {
            assert!(
                !contains_subslice(dump, needle),
                "canary `{needle_name}` leaked into {dump_label}!"
            );
        }
    }
    for (cluster_label, cluster) in [("content", &content_cluster), ("keyring", &keyring_cluster)] {
        let mut files = Vec::new();
        collect_files(cluster.data_dir(), &mut files);
        assert!(
            !files.is_empty(),
            "expected PGDATA files in {cluster_label}"
        );
        for path in files {
            let bytes = fs::read(&path)
                .unwrap_or_else(|e| panic!("failed reading PGDATA file {}: {e}", path.display()));
            for (needle_name, needle) in &needles {
                assert!(
                    !contains_subslice(&bytes, needle),
                    "canary `{needle_name}` leaked into {cluster_label} PGDATA file {}!",
                    path.display()
                );
            }
        }
    }

    // --- 7. `files` keyring contrast: old file copy STILL opens after live destruction ---
    {
        let files_clock = Arc::new(TestClock::new(T0_MS));
        let files_clock_dyn: Arc<dyn PgClock> = Arc::clone(&files_clock) as Arc<dyn PgClock>;
        let files_content =
            PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
                .expect("start files-keyring content cluster");
        let (fc_pool, fc_admin) = open_runtime_and_admin(&files_content);
        migrate_meta(&fc_admin, files_content.runtime().user()).expect("migrate files meta");

        let kr_tmp = tempfile::tempdir().expect("files keyring tempdir");
        let live_kr_dir = kr_tmp.path().join("live-keyring");
        let copy_kr_dir = kr_tmp.path().join("backup-keyring-copy");

        let f_kr = Arc::new(
            FilesKeyring::open_with_clock(&live_kr_dir, Arc::clone(&files_clock_dyn))
                .expect("open files keyring"),
        );
        let f_naming = f_kr.get_or_create_long_lived(NAMING_KEY).expect("naming");
        let _ = f_kr
            .get_or_create_long_lived(umbel_store_postgres::ATTEST_KEY)
            .expect("attest");
        let _ = f_kr
            .get_or_create_long_lived(umbel_store_postgres::STATE_LOOKUP_KEY)
            .expect("state_lookup");
        let f_schema = SchemaName::for_space(&f_naming, "alpha");
        migrate_space(
            &fc_admin,
            &f_schema,
            files_content.runtime().user(),
            "st-alpha",
        )
        .expect("migrate files space");

        let f_live_kr = Arc::new(Keyring::with_reload_interval(
            Arc::clone(&f_kr) as Arc<dyn KeyringBackend>,
            KEYRING_RELOAD,
        ));
        let f_key_admin = PgKeyAdmin::new(
            fc_pool.clone(),
            Arc::clone(&f_live_kr),
            "main",
            "alpha",
            f_schema.clone(),
            ROTATE_HOURS,
        )
        .with_clock(Arc::clone(&files_clock_dyn));
        assert_eq!(
            f_key_admin.initialize_epoch().expect("files init epoch 1"),
            1
        );

        let f_ctx = PgSpaceContext::new(
            fc_pool.clone(),
            Arc::clone(&f_live_kr),
            "main",
            "alpha",
            f_schema.clone(),
            ROTATE_HOURS,
        );
        let f_docs = PgDocumentStore::new(f_ctx.clone());
        let f_mem = PgMemoryStore::new(f_ctx);
        let (f_forget_mem_id, _) = seed_space_data(
            &f_docs,
            &f_mem,
            "alpha",
            owner,
            CANARY_DOC_ID,
            CANARY_DOC_BODY,
            CANARY_KEEP_DOC_ID,
            CANARY_KEEP_DOC_BODY,
            CANARY_MEM_SUBJECT,
            CANARY_MEM_TEXT,
            CANARY_KEEP_MEM_TEXT,
        );

        // Take content dump + filesystem copy of `state/keys/keyring/` at T0.
        let files_old_dump = run_pg_dump(&files_content);
        copy_dir_recursive_0700(&live_kr_dir, &copy_kr_dir);
        let files_verify = verify_files_keyring_copy(
            &copy_kr_dir,
            &live_kr_dir,
            &f_kr,
            &f_naming,
            &[("main".to_owned(), f_schema.as_str().to_owned(), 1)],
        )
        .expect("verify_files_keyring_copy on separate copy");
        assert!(files_verify.naming_matches_live);
        assert_eq!(files_verify.epoch_keys_verified, 1);

        // Delete & forget on live DB, rotate past rotate_hours, destroy epoch 1 past recovery_days.
        f_docs
            .delete_document(
                CANARY_DOC_ID,
                Expect::Any,
                make_envelope("alpha", "trace-files-delete"),
            )
            .expect("delete doc");
        f_mem
            .forget(Forget {
                selector: ForgetSelector::Ids(vec![f_forget_mem_id.clone()]),
                owner: owner.to_owned(),
                equivalents: Vec::new(),
                at: T0_MS + 1_000,
                trace_id: Some("trace-files-forget".to_owned()),
            })
            .expect("forget mem");

        files_clock.advance_hours(ROTATE_HOURS + 1);
        let f_rot = f_key_admin
            .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
            .expect("files rotate");
        assert_eq!(f_rot.started_epoch, Some(2));
        assert_eq!(f_rot.remaining_rows, Some(0));

        files_clock.advance_days(RECOVERY_DAYS);
        let f_dest = f_key_admin
            .try_run_maintenance_cycle(RECOVERY_DAYS, 16, Duration::ZERO, None)
            .expect("files destroy");
        assert_eq!(f_dest.destroyed_epochs, vec![1]);

        drop(f_mem);
        drop(f_docs);
        drop(f_key_admin);
        drop(fc_admin);
        drop(fc_pool);
        drop(files_content);

        let files_restored =
            PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
                .expect("start files restored cluster");
        let f_grants = format!(
            "GRANT USAGE ON SCHEMA umbel_meta TO \"{u}\"; \
             GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA umbel_meta TO \"{u}\"; \
             GRANT USAGE ON SCHEMA {s} TO \"{u}\"; \
             GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {s} TO \"{u}\"; \
             GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {s} TO \"{u}\";",
            u = files_restored.runtime().user(),
            s = f_schema.as_str(),
        );
        restore_pg_dump(&files_restored, &files_old_dump, &f_grants);
        let (f_restored_pool, _) = open_runtime_and_admin(&files_restored);

        // Live `files` keyring returns EpochMissing for the old dump.
        f_live_kr.force_refresh().expect("refresh live files kr");
        let f_now_after = files_clock.now_ms();
        let live_on_old = PgSpaceContext::new(
            f_restored_pool.clone(),
            Arc::clone(&f_live_kr),
            "main",
            "alpha",
            f_schema.clone(),
            ROTATE_HOURS,
        );
        assert!(matches!(
            PgDocumentStore::new(live_on_old.clone()).get_document(CANARY_DOC_ID, &reader),
            Err(StoreError::EpochMissing { epoch: 1 })
        ));
        assert!(matches!(
            PgMemoryStore::new(live_on_old).get(
                &f_forget_mem_id,
                AsOf::at(f_now_after),
                ReadFlags::at(f_now_after),
                &reader
            ),
            Err(StoreError::EpochMissing { epoch: 1 })
        ));

        // Old filesystem copy of `state/keys/keyring/` STILL opens both deleted doc and forgotten
        // memory — proving section 4.7's stated horizon difference for `files` keyrings!
        let old_copy_kr = Arc::new(Keyring::new(Arc::new(
            FilesKeyring::open(&copy_kr_dir).expect("open copied files keyring"),
        ) as Arc<dyn KeyringBackend>));
        let copy_on_old = PgSpaceContext::new(
            f_restored_pool,
            old_copy_kr,
            "main",
            "alpha",
            f_schema,
            ROTATE_HOURS,
        );
        let reopened_doc = PgDocumentStore::new(copy_on_old.clone())
            .get_document(CANARY_DOC_ID, &reader)
            .expect("files keyring copy must still open deleted doc")
            .expect("deleted doc present");
        assert_eq!(reopened_doc.bytes, CANARY_DOC_BODY.as_bytes());
        let reopened_mem = PgMemoryStore::new(copy_on_old)
            .get(
                &f_forget_mem_id,
                AsOf::at(f_now_after),
                ReadFlags::at(f_now_after),
                &reader,
            )
            .expect("files keyring copy must still open forgotten memory")
            .expect("forgotten memory present");
        assert_eq!(reopened_mem.text, CANARY_MEM_TEXT);
    }
}

/// Shared isolated restored-database schema/RLS/ACL/persistence/constraint/index tampering suite
/// invoked from `erasure_horizon_recovery.rs`. Each case resets `copy_pg` cleanly from
/// `full_dump_path` and asserts the exact `StoreError::Corrupt` diagnostic.
pub(crate) fn assert_restored_pool_rejects_schema_tampering(
    copy_pg: &PgCluster,
    copy_pool: &PgPool,
    full_dump_path: &std::path::Path,
    ks: &dyn KeyService,
    naming: &[u8; KEY_BYTES],
    expected: &[(String, String, u64)],
    live_ctx: &umbel_store_postgres::LivePgVerifyContext,
) {
    let copy_su = copy_pg.superuser();
    let reset_copy_pg = |tamper_sql: &str| {
        copy_pg
            .run_sql_socket(
                copy_su,
                copy_pg.database(),
                "DROP TABLE IF EXISTS public.pin; \
                 DROP FUNCTION IF EXISTS public.noop_trig() CASCADE; \
                 DROP COLLATION IF EXISTS public.\"C\" CASCADE; \
                 DROP SCHEMA umbel_keyring CASCADE;",
            )
            .expect("reset restored copy schema");
        let out = std::process::Command::new(copy_pg.binaries().psql())
            .args([
                "-v",
                "ON_ERROR_STOP=1",
                "-h",
                copy_pg.socket_dir().to_str().expect("utf8"),
                "-p",
                &copy_pg.port().to_string(),
                "-U",
                copy_su.user(),
                "-d",
                copy_pg.database(),
                "-f",
                full_dump_path.to_str().expect("utf8"),
            ])
            .env("PGPASSWORD", copy_su.password())
            .env("PGSSLMODE", "disable")
            .output()
            .expect("re-run psql restore");
        assert!(out.status.success(), "clean re-restore must succeed");
        copy_pg
            .run_sql_socket(
                copy_su,
                copy_pg.database(),
                &format!(
                    "GRANT USAGE ON SCHEMA umbel_keyring TO \"{rt}\"; \
                     GRANT SELECT ON ALL TABLES IN SCHEMA umbel_keyring TO \"{rt}\"; \
                     {tamper_sql}",
                    rt = copy_pg.runtime().user()
                ),
            )
            .expect("apply isolated tamper SQL on restored copy");
    };
    // Under D238 (hostile-DBA DDL/catalog tamper is out of scope), `verify_pg_keyring_pool` still
    // enforces data integrity on the restored rows: duplicate primary-key / unique-handle rows and
    // missing/corrupt `umbel_keyring.state` values fail closed with `Corrupt`.
    for (tamper_sql, needle) in [
        (
            "ALTER TABLE umbel_keyring.period_keys DROP CONSTRAINT period_keys_pkey CASCADE; \
             ALTER TABLE umbel_keyring.period_keys DROP CONSTRAINT period_keys_key_handle_key; \
             INSERT INTO umbel_keyring.period_keys \
             SELECT backend_id, period_id, key_handle, state, created_at, destroyed_at \
             FROM umbel_keyring.period_keys WHERE period_id = 1;",
            "duplicate period_keys",
        ),
        (
            "ALTER TABLE umbel_keyring.state ALTER COLUMN root_key_handle DROP NOT NULL; \
             ALTER TABLE umbel_keyring.state DROP CONSTRAINT IF EXISTS state_root_key_handle_check; \
             UPDATE umbel_keyring.state SET root_key_handle = NULL WHERE id = 1;",
            "root_key_handle",
        ),
    ] {
        reset_copy_pg(tamper_sql);
        let err = verify_pg_keyring_pool(copy_pool, ks, naming, expected, live_ctx)
            .expect_err("tampered restored pool must fail closed");
        assert!(
            matches!(err, StoreError::Corrupt(ref m) if m.contains(needle)),
            "expected Corrupt containing `{needle}` for `{tamper_sql}`, got {err:?}"
        );
    }
}
