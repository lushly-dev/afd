//! Exit points 6 and 7 (phase 6 specification, section 9):
//! - **Point 6 (Erasure):** Ada's memory record, a document, and a completed person login (plus a
//!   journal entry/event) are written through the PostgreSQL store APIs (using `TestKeyService`
//!   and `TestClock` so epoch + 30-day recovery window + 7-day key-service deletion delay can be
//!   advanced deterministically in-process), then a `pg_dump` of the content/state cluster and a
//!   keyring copy (`pg_dump`) are taken. The record is forgotten (verifying the `ForgetReceipt`
//!   and live absence before rotation), the document deleted (verifying live absence), and the
//!   login purged. Before one epoch + recovery window + key-service deletion delay, the old dumps
//!   with the old keyring copy STILL open all three (the stated window). Past one epoch + recovery
//!   window + key-service deletion delay, neither the current keyring NOR the old keyring copy
//!   opens any of them (`EpochMissing`). Zero canaries (document text/id, memory text/subject,
//!   journal input/result, event-envelope actor verified in the projected event stream, PKCE
//!   verifier, OIDC nonce) appear in either cluster's `PGDATA/base`, `PGDATA/pg_wal` (each with
//!   an independent positive control), or dumps. A `files` keyring run proves the stated contrast:
//!   an old `files` keyring copy still opens the old dump after live destruction.
//! - **Point 7 (Unchanged locally):** an all-embedded `single` config v9 workspace runs phase 5's
//!   hosted `oauth` flow unchanged behind `Balancer` with `umbel-testkit-idp` (alongside the
//!   unchanged `exit_hosted::` and `hosted_leaks::` suites run on both the default build in the
//!   `hosted` CI job and the `--features store-postgres` release build in `umbel.yml`'s `backends`
//!   job).

use std::any::Any;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use serde_json::{Map, Value, json};
use umbel_store::admin::KeyAdmin as _;
use umbel_store::conformance::samples;
use umbel_store::memory::{AsOf, Forget, ForgetSelector, MemoryStore, ReadFlags};
use umbel_store::state::{
    EventLog as _, EventView, JournalAppend, JournalEntryView, LineError, LoginStart, NewDecision,
    NewLogin, PersonActorRef, PersonDecisionFor, PersonStore as _, Projection, StateError,
    VerifiedLogin,
};
use umbel_store::{ActorKind, DocumentStore, Expect, ReaderFilter, StoreError};
use umbel_store_postgres::{
    FilesKeyring, KeyService as _, KeyState, Keyring, KeyringBackend as _, NAMING_KEY, PgClock,
    PgConnectConfig, PgDocumentStore, PgEndpoint, PgEventLog, PgKeyAdmin, PgMemoryStore,
    PgPersonStore, PgRoleCredentials, PgSpaceContext, PgStateContext, PgStateKeyAdmin,
    PostgresKeyring, STATE_SPACE_NAME, SchemaName, StateClockMode, TestClock, TestKeyService,
    migrate_keyring, migrate_meta, migrate_space, migrate_state,
};
use umbel_testkit_idp::ScriptedLogin;
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use super::fixture::{copy_dir_all, runtime_pool};
use crate::support::hosted::{
    self, Deployment, PUBLIC_URL, accepted, asked, call, call_with, data, result, rpc,
};
use crate::support::leaks::comparable;

/// The keyring cache's reload interval here (#4474). Its idle reaper evicts the keys once this
/// passes, and a key load that evictions keep overlapping answers `Busy` after three attempts: at
/// 10 ms that happened on slow runners (#4455). This test moves the erasure horizon with a
/// `TestClock`, so it never waits for the cache to expire.
const KEYRING_RELOAD: Duration = Duration::from_secs(5);

const ROTATE_HOURS: u64 = 24;
const RECOVERY_DAYS: u64 = 30;
const DELETION_DELAY_DAYS: u64 = 7;
const T0_MS: i64 = 1_796_083_200_000;
const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 86_400_000;

const CANARY_DOC_ID: &str = "exit6/deleted-doc-7f3a91c2";
const CANARY_DOC_BODY: &str = "CNRY-EXIT6-DOC-9a8b7c6d5e4f3210-antares";
const CANARY_KEEP_DOC_ID: &str = "exit6/surviving-doc-2b4d6e8f";
const CANARY_KEEP_DOC_BODY: &str = "Surviving document after epoch rotation";
const CANARY_MEM_SUBJECT: &str = "CNRY-EXIT6-MEMSUBJ-1a2b3c4d5e6f7890-rigel";
const CANARY_MEM_TEXT: &str = "CNRY-EXIT6-MEMTEXT-fedcba9876543210-vega";
const CANARY_KEEP_MEM_TEXT: &str = "Surviving memory after epoch rotation";
const CANARY_JOURNAL_INPUT: &str = "CNRY-EXIT6-JRNIN-1122334455667788-polaris";
const CANARY_JOURNAL_RESULT: &str = "CNRY-EXIT6-JRNRES-2233445566778899-denebola";
const CANARY_EVENT_ACTOR: &str = "human:cnry-exit6-evact-33445566778899aa-antlia";
const CANARY_PKCE_VERIFIER: &str = "CNRY-EXIT6-PKCE-8899aabbccddeeff-grus";
const CANARY_OIDC_NONCE: &str = "CNRY-EXIT6-NONCE-99aabbccddeeff00-horologium";

fn run_pg_dump(cluster: &PgCluster) -> Vec<u8> {
    let pg_dump = cluster
        .binaries()
        .pg_dump()
        .expect("pg_dump must be installed alongside postgres");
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
        child
            .stdin
            .as_mut()
            .unwrap()
            .write_all(dump_sql)
            .expect("write dump to psql");
    }
    let output = child.wait_with_output().expect("wait psql restore");
    assert!(
        output.status.success(),
        "psql restore failed ({}):\nstdout:\n{}\nstderr:\n{}",
        output.status,
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    if !extra_grants_sql.is_empty() {
        target
            .run_sql_socket(target.superuser(), target.database(), extra_grants_sql)
            .expect("apply runtime grants after restore");
    }
}

fn admin_connect(cluster: &PgCluster) -> umbel_store_postgres::PgAdminConnection {
    let cfg = PgConnectConfig::admin(
        PgEndpoint::Tcp {
            host: cluster.host().to_owned(),
            port: cluster.port(),
        },
        cluster.database(),
        PgRoleCredentials::with_password(cluster.admin().user(), cluster.admin().password()),
    )
    .with_ca_file(cluster.tls().ca_file());
    umbel_store_postgres::PgAdminConnection::connect(cfg).expect("connect admin")
}

fn content_grants_sql(target: &PgCluster, space_schema: &str, state_schema: &str) -> String {
    let rt = target.runtime().user();
    format!(
        "GRANT USAGE ON SCHEMA umbel_meta TO \"{rt}\"; \
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA umbel_meta TO \"{rt}\"; \
         GRANT USAGE ON SCHEMA \"{space_schema}\" TO \"{rt}\"; \
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA \"{space_schema}\" TO \"{rt}\"; \
         GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA \"{space_schema}\" TO \"{rt}\"; \
         GRANT USAGE ON SCHEMA \"{state_schema}\" TO \"{rt}\"; \
         GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA \"{state_schema}\" TO \"{rt}\"; \
         GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA \"{state_schema}\" TO \"{rt}\";"
    )
}

fn keyring_grants_sql(target: &PgCluster) -> String {
    let rt = target.runtime().user();
    format!(
        "GRANT USAGE ON SCHEMA umbel_keyring TO \"{rt}\"; \
         GRANT SELECT ON ALL TABLES IN SCHEMA umbel_keyring TO \"{rt}\"; \
         REVOKE ALL ON TABLE umbel_keyring.move_reservations FROM \"{rt}\"; \
         GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA umbel_keyring TO \"{rt}\";"
    )
}

fn build_canary_patterns(canaries: &[(&str, &str)]) -> Vec<(String, Vec<u8>)> {
    let mut patterns = Vec::new();
    let b64_std = base64::engine::general_purpose::STANDARD_NO_PAD;
    let b64_url = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    for (name, text) in canaries {
        let raw = text.as_bytes();
        patterns.push((format!("{name}:raw"), raw.to_vec()));
        let lower_hex: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        let upper_hex: String = raw.iter().map(|b| format!("{b:02X}")).collect();
        patterns.push((format!("{name}:hex_lower"), lower_hex.into_bytes()));
        patterns.push((format!("{name}:hex_upper"), upper_hex.into_bytes()));
        // 3-offset base64 & base64url interior slices so unaligned encoding cannot hide a canary.
        for offset in 0..3 {
            let mut buf = vec![0u8; offset];
            buf.extend_from_slice(raw);
            for (enc_name, encoded) in [
                ("b64", b64_std.encode(&buf)),
                ("b64url", b64_url.encode(&buf)),
            ] {
                let slice_start = if offset == 0 { 0 } else { 4 };
                let slice_end = encoded.len().saturating_sub(2);
                if slice_end > slice_start + 8 {
                    patterns.push((
                        format!("{name}:{enc_name}+off{offset}"),
                        encoded.as_bytes()[slice_start..slice_end].to_vec(),
                    ));
                }
            }
        }
    }
    patterns
}

fn scan_bytes(label: &str, hay: &[u8], patterns: &[(String, Vec<u8>)]) {
    for (name, needle) in patterns {
        assert!(
            !hay.windows(needle.len()).any(|w| w == needle.as_slice()),
            "canary `{name}` leaked in {label}"
        );
    }
}

/// Event projection for point 6 that copies the journal entry's `actor` and `envelope` into the
/// projected event JSON so `CANARY_EVENT_ACTOR` is genuinely sealed inside `@state.events`.
struct CanaryJournalView(Value);

impl JournalEntryView for CanaryJournalView {
    fn seq(&self) -> u64 {
        self.0["seq"].as_u64().unwrap_or(0)
    }
    fn timestamp_ms(&self) -> Option<i64> {
        self.0["ms"].as_i64()
    }
    fn trace_id(&self) -> Option<&str> {
        self.0["traceId"].as_str()
    }
    fn space(&self) -> Option<String> {
        self.0["space"].as_str().map(str::to_owned)
    }
    fn event(&self, space: &str, seq: u64) -> Result<String, LineError> {
        Ok(json!({
            "version": 5,
            "seq": seq,
            "journalSeq": self.seq(),
            "space": space,
            "actor": self.0["actor"],
            "provenance": { "access": self.0["access"], "actor": self.0["actor"] },
            "access": self.0["access"],
        })
        .to_string())
    }
    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

struct CanaryEventView {
    seq: u64,
    journal_seq: u64,
    space: Option<String>,
    access: Option<Vec<String>>,
    raw: String,
}

impl EventView for CanaryEventView {
    fn seq(&self) -> u64 {
        self.seq
    }
    fn journal_seq(&self) -> u64 {
        self.journal_seq
    }
    fn access(&self) -> Option<&[String]> {
        self.access.as_deref()
    }
    fn space(&self) -> Option<&str> {
        self.space.as_deref()
    }
    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

struct CanaryProjection;

impl Projection for CanaryProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        let v: Value = serde_json::from_slice(line).map_err(|e| e.to_string())?;
        Ok(Box::new(CanaryJournalView(v)))
    }
    fn event(&self, line: &[u8]) -> Result<Box<dyn EventView>, LineError> {
        let raw = std::str::from_utf8(line)
            .map_err(|e| LineError::Damaged(e.to_string()))?
            .to_owned();
        let v: Value = serde_json::from_str(&raw).map_err(|e| LineError::Damaged(e.to_string()))?;
        let access = v["access"].as_array().map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_owned))
                .collect()
        });
        Ok(Box::new(CanaryEventView {
            seq: v["seq"].as_u64().unwrap_or(0),
            journal_seq: v["journalSeq"].as_u64().unwrap_or(0),
            space: v["space"].as_str().map(str::to_owned),
            access,
            raw,
        }))
    }
}

fn scan_pgdata_tree(label: &str, root: &Path, patterns: &[(String, Vec<u8>)], positive: &[u8]) {
    fn collect(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).expect("read_dir PGDATA") {
            let entry = entry.expect("dir entry");
            let path = entry.path();
            let meta = fs::symlink_metadata(&path).expect("symlink_metadata");
            if meta.is_dir() {
                collect(&path, out);
            } else if meta.is_file() {
                out.push(path);
            }
        }
    }
    let mut files = Vec::new();
    collect(root, &mut files);
    assert!(!files.is_empty(), "{label}: PGDATA had no files");
    let wal_dir = root.join("pg_wal");
    let base_dir = root.join("base");
    let mut base_files_read = 0usize;
    let mut wal_files_read = 0usize;
    let mut saw_positive_in_base = false;
    let mut saw_positive_in_wal = false;
    for file in files {
        let bytes = fs::read(&file).expect("read PGDATA file");
        scan_bytes(&format!("{label}:{}", file.display()), &bytes, patterns);
        if file.starts_with(&wal_dir) {
            if bytes.len() >= 1024 * 1024 {
                wal_files_read += 1;
            }
            if bytes.windows(positive.len()).any(|w| w == positive) {
                saw_positive_in_wal = true;
            }
        } else if file.starts_with(&base_dir) {
            if !bytes.is_empty() {
                base_files_read += 1;
            }
            if bytes.windows(positive.len()).any(|w| w == positive) {
                saw_positive_in_base = true;
            }
        }
    }
    assert!(
        base_files_read > 0,
        "{label}: expected non-empty heap files under PGDATA/base"
    );
    assert!(
        wal_files_read > 0,
        "{label}: expected >= 1 MiB WAL segments under PGDATA/pg_wal"
    );
    assert!(
        saw_positive_in_base,
        "{label}: positive control `{}` not detected in PGDATA/base",
        String::from_utf8_lossy(positive)
    );
    assert!(
        saw_positive_in_wal,
        "{label}: positive control `{}` not detected in PGDATA/pg_wal",
        String::from_utf8_lossy(positive)
    );
}

fn sample_decision(id: &str, now_ms: i64) -> NewDecision {
    NewDecision {
        id: id.to_owned(),
        command: "knowledge-approve".to_owned(),
        input_digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
            .to_owned(),
        properties: Map::new(),
        for_: PersonDecisionFor {
            actor: PersonActorRef {
                kind: ActorKind::Human,
                id: Some("idp/ada".to_owned()),
                on_behalf_of: None,
            },
            client_id: Some("mcp-client".to_owned()),
            issuer: Some("idp".to_owned()),
            namespace: "idp".to_owned(),
            subject: "ada".to_owned(),
        },
        spaces: vec!["alpha".to_owned()],
        chain: Vec::new(),
        trace_id: Some("0123456789abcdef0123456789abcdef".to_owned()),
        created_ms: now_ms,
        expires_ms: now_ms + 15 * 60_000,
        binding: None,
    }
}

fn make_envelope(space: &str, trace: &str) -> umbel_store::Envelope {
    let mut env = samples::envelope(&["space"], trace, "2026-12-01T00:00:00.000Z");
    env.space = space.to_owned();
    env
}

fn make_doc(id: &str, body: &str, trace: &str) -> umbel_store::DocumentWrite {
    let mut doc = samples::document(id, &["space"], body, trace);
    doc.space = "alpha".to_owned();
    doc.envelope = make_envelope("alpha", trace);
    doc
}

fn make_mem(n: u64, subject: &str, text: &str) -> umbel_store::memory::MemoryWrite {
    let mut entry = samples::memory_entry(n, "human:ada", &["space"], subject, text);
    entry.scope.space = "alpha".to_owned();
    entry.envelope.space = "alpha".to_owned();
    entry.valid_from = T0_MS;
    entry.expires_at = T0_MS + 365 * DAY_MS;
    samples::agree(&mut entry);
    entry
}

#[test]
fn point6_erasure_horizon_across_dumps_keyrings_canaries_and_files_contrast() {
    let clock = Arc::new(TestClock::new(T0_MS));
    let clock_dyn: Arc<dyn PgClock> = clock.clone();
    let ks = Arc::new(TestKeyService::with_clock_and_delay(
        Arc::clone(&clock_dyn),
        DELETION_DELAY_DAYS,
    ));
    let ks_dyn: Arc<dyn umbel_store_postgres::KeyService> = ks.clone();

    let [mut content_live, mut keyring_live] =
        PgCluster::start_many().expect("start live content and keyring clusters");

    // 1. Migrate keyring, meta, space `alpha`, and `@state`.
    let kr_admin = admin_connect(&keyring_live);
    migrate_keyring(&kr_admin, keyring_live.runtime().user()).expect("migrate keyring");
    let kr_pool = runtime_pool(&keyring_live);
    let pg_kr = Arc::new(
        PostgresKeyring::new(kr_pool, Arc::clone(&ks_dyn)).with_clock(Arc::clone(&clock_dyn)),
    );
    pg_kr
        .bootstrap_root_and_core_keys()
        .expect("bootstrap root + core keys");
    let keyring = Arc::new(Keyring::with_reload_interval(
        pg_kr.clone() as Arc<dyn umbel_store_postgres::KeyringBackend>,
        KEYRING_RELOAD,
    ));
    let naming_key = keyring.long_lived_key(NAMING_KEY).expect("naming key");
    let alpha_schema = SchemaName::for_space(&naming_key, "alpha");
    let state_schema = SchemaName::for_space(&naming_key, STATE_SPACE_NAME);

    let c_admin = admin_connect(&content_live);
    migrate_meta(&c_admin, content_live.runtime().user()).expect("migrate meta");
    migrate_space(
        &c_admin,
        &alpha_schema,
        content_live.runtime().user(),
        "st-exit6-alpha",
    )
    .expect("migrate alpha");
    migrate_state(
        &c_admin,
        &state_schema,
        content_live.runtime().user(),
        "st-exit6-state",
    )
    .expect("migrate @state");

    let c_pool = runtime_pool(&content_live);
    let alpha_ctx = PgSpaceContext::new(
        c_pool.clone(),
        Arc::clone(&keyring),
        "main".to_owned(),
        "alpha".to_owned(),
        alpha_schema.clone(),
        ROTATE_HOURS,
    );
    let alpha_key_admin = PgKeyAdmin::new(
        c_pool.clone(),
        Arc::clone(&keyring),
        "main",
        "alpha",
        alpha_schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock(Arc::clone(&clock_dyn));
    assert_eq!(
        alpha_key_admin
            .initialize_epoch()
            .expect("init alpha epoch 1"),
        1
    );

    let state_ctx = PgStateContext::new(
        c_pool.clone(),
        Arc::clone(&keyring),
        "main".to_owned(),
        state_schema.clone(),
        ROTATE_HOURS,
    )
    .with_clock_mode(StateClockMode::Caller);
    let state_key_admin =
        PgStateKeyAdmin::new(state_ctx.clone()).with_clock(Arc::clone(&clock_dyn));
    assert_eq!(
        state_key_admin
            .initialize_epoch()
            .expect("init @state epoch 1"),
        1
    );

    // 2. Write document, Ada's memory record, completed person login, and journal+event in epoch 1.
    let docs = PgDocumentStore::new(alpha_ctx.clone());
    let mem = PgMemoryStore::new(alpha_ctx.clone());
    let person = PgPersonStore::new(state_ctx.clone());
    let events = PgEventLog::new(state_ctx.clone(), Arc::new(CanaryProjection));

    let ada_filter =
        ReaderFilter::tokens(["space", "principal:human:ada"]).expect("ada reader filter");
    docs.put_document(
        make_doc(CANARY_DOC_ID, CANARY_DOC_BODY, "tr-exit6-doc1"),
        Expect::Any,
    )
    .expect("put deleted-target doc");
    docs.put_document(
        make_doc(CANARY_KEEP_DOC_ID, CANARY_KEEP_DOC_BODY, "tr-exit6-doc2"),
        Expect::Any,
    )
    .expect("put surviving doc");

    let mem_receipt = mem
        .write(samples::memory_batch(
            T0_MS,
            vec![
                make_mem(1, CANARY_MEM_SUBJECT, CANARY_MEM_TEXT),
                make_mem(2, "surviving-subject", CANARY_KEEP_MEM_TEXT),
            ],
        ))
        .expect("write Ada memories");
    let del_mem_id = mem_receipt.entries[0].id.clone();
    let keep_mem_id = mem_receipt.entries[1].id.clone();

    let ep1_meta = pg_kr
        .list_epochs("main", alpha_schema.as_str())
        .expect("list alpha epochs")[0]
        .clone();
    let (period1_handle, _) = pg_kr
        .period_key_handle("main", ep1_meta.period_id)
        .expect("period 1 lookup")
        .expect("period 1 row");

    let dec_id = "dec-exit6-0001";
    let login_id = "login-exit6-0001";
    let browser_hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    person
        .create(&sample_decision(dec_id, T0_MS), T0_MS)
        .expect("create decision");
    assert_eq!(
        person
            .start_login(
                &NewLogin {
                    id: login_id.to_owned(),
                    decision: dec_id.to_owned(),
                    verifier: CANARY_PKCE_VERIFIER.to_owned(),
                    nonce: CANARY_OIDC_NONCE.to_owned(),
                    browser_hash: browser_hash.to_owned(),
                    created_ms: T0_MS,
                    expires_ms: T0_MS + 10 * 60_000,
                },
                T0_MS,
            )
            .expect("start login"),
        LoginStart::Started
    );
    let taken = person
        .take_login(login_id, browser_hash, T0_MS + 1_000)
        .expect("take login")
        .expect("login present");
    assert_eq!(taken.verifier, CANARY_PKCE_VERIFIER);
    assert_eq!(taken.nonce, CANARY_OIDC_NONCE);
    assert!(
        person
            .finish_login(
                login_id,
                Some(&VerifiedLogin {
                    auth_time_ms: T0_MS + 1_000,
                    acr: "phr".to_owned(),
                    level: "verified".to_owned(),
                    evidence: None,
                    preview_hash:
                        "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
                            .to_owned(),
                    preview_ok: true,
                }),
            )
            .expect("finish login")
    );
    assert!(
        person
            .verified_login(dec_id, login_id, browser_hash, T0_MS + 2_000)
            .expect("verified login before dump")
    );

    events
        .append(JournalAppend {
            space: Some("alpha".to_owned()),
            line: Box::new(move |seq| {
                json!({
                    "seq": seq,
                    "ms": T0_MS + 2_000,
                    "timestamp": "2026-12-01T00:00:02.000Z",
                    "space": "alpha",
                    "command": "memory-remember",
                    "input": { "space": "alpha", "text": CANARY_JOURNAL_INPUT },
                    "result": { "success": true, "data": { "note": CANARY_JOURNAL_RESULT } },
                    "actor": { "kind": "human", "id": CANARY_EVENT_ACTOR },
                    "traceId": "abcdef0123456789abcdef0123456789",
                    "access": ["space"],
                })
                .to_string()
            }),
        })
        .expect("append canary journal+event");
    // Prove `CANARY_EVENT_ACTOR` is actually persisted inside the projected `@state.events` row
    // before taking dumps and scanning `PGDATA`/`pg_wal`.
    let projected = events
        .read_events("alpha", 0, 10, u64::MAX)
        .expect("read projected events");
    assert_eq!(projected.len(), 1, "expected 1 projected event");
    let ev_view = projected
        .into_iter()
        .next()
        .unwrap()
        .into_any()
        .downcast::<CanaryEventView>()
        .expect("CanaryEventView");
    assert!(
        ev_view.raw.contains(CANARY_EVENT_ACTOR),
        "projected event payload must carry CANARY_EVENT_ACTOR: {}",
        ev_view.raw
    );

    // 3. Take `pg_dump` of BOTH clusters (content+state, and keyring).
    let content_dump = run_pg_dump(&content_live);
    let keyring_dump = run_pg_dump(&keyring_live);

    let all_canaries: &[(&str, &str)] = &[
        ("doc_id", CANARY_DOC_ID),
        ("doc_body", CANARY_DOC_BODY),
        ("mem_subject", CANARY_MEM_SUBJECT),
        ("mem_text", CANARY_MEM_TEXT),
        ("journal_input", CANARY_JOURNAL_INPUT),
        ("journal_result", CANARY_JOURNAL_RESULT),
        ("event_actor", CANARY_EVENT_ACTOR),
        ("pkce_verifier", CANARY_PKCE_VERIFIER),
        ("oidc_nonce", CANARY_OIDC_NONCE),
    ];
    let patterns = build_canary_patterns(all_canaries);
    scan_bytes("content_dump", &content_dump, &patterns);
    scan_bytes("keyring_dump", &keyring_dump, &patterns);

    // 4. Forget Ada's memory record, delete the document, and purge the expired login,
    //    verifying live deletion/erasure BEFORE epoch rotation.
    docs.delete_document(
        CANARY_DOC_ID,
        Expect::Any,
        make_envelope("alpha", "tr-exit6-del"),
    )
    .expect("delete document");
    assert!(
        docs.get_document(CANARY_DOC_ID, &ada_filter)
            .expect("live deleted doc check")
            .is_none(),
        "deleted doc must be absent on live cluster before rotation"
    );
    let forget_receipt = mem
        .forget(Forget {
            selector: ForgetSelector::Ids(vec![del_mem_id.clone()]),
            owner: "human:ada".to_owned(),
            equivalents: Vec::new(),
            at: T0_MS + 5_000,
            trace_id: Some("tr-exit6-forget".to_owned()),
        })
        .expect("forget memory record");
    assert_eq!(
        forget_receipt.erased, 1,
        "forget must erase exactly Ada's target memory: {forget_receipt:?}"
    );
    assert!(
        forget_receipt.not_found.is_empty(),
        "forget target must be found: {forget_receipt:?}"
    );
    assert!(
        mem.get(
            &del_mem_id,
            AsOf::at(T0_MS + 6_000),
            ReadFlags::at(T0_MS + 6_000),
            &ada_filter
        )
        .expect("live forgotten memory check")
        .is_none(),
        "forgotten memory must be absent on live cluster before rotation"
    );

    // Advance 2 hours (past 10-minute login expiry + 1-hour purge grace) and trigger login purge.
    clock.advance_ms(2 * HOUR_MS);
    let t_purge = clock.now_ms();
    person
        .create(
            &sample_decision("dec-exit6-purge-trigger", t_purge),
            t_purge,
        )
        .expect("create second decision to purge expired login");
    assert!(
        !person
            .verified_login(dec_id, login_id, browser_hash, T0_MS + 2_000)
            .expect("purged login no longer verified")
    );

    // 5. BEFORE the window: old dumps + old keyring copy STILL open all three!
    {
        let [c_before, kr_before] = PgCluster::start_many_with([
            PgClusterOptions::new().with_concurrency_exempt(true),
            PgClusterOptions::new().with_concurrency_exempt(true),
        ])
        .expect("start restore-before content and keyring");
        restore_pg_dump(
            &c_before,
            &content_dump,
            &content_grants_sql(&c_before, alpha_schema.as_str(), state_schema.as_str()),
        );
        restore_pg_dump(&kr_before, &keyring_dump, &keyring_grants_sql(&kr_before));

        let old_kr = Arc::new(Keyring::with_reload_interval(
            Arc::new(
                PostgresKeyring::new(runtime_pool(&kr_before), Arc::clone(&ks_dyn))
                    .with_clock(Arc::clone(&clock_dyn)),
            ),
            KEYRING_RELOAD,
        ));
        let c_before_pool = runtime_pool(&c_before);
        let old_alpha_ctx = PgSpaceContext::new(
            c_before_pool.clone(),
            Arc::clone(&old_kr),
            "main".to_owned(),
            "alpha".to_owned(),
            alpha_schema.clone(),
            ROTATE_HOURS,
        );
        let old_docs = PgDocumentStore::new(old_alpha_ctx.clone());
        let old_mem = PgMemoryStore::new(old_alpha_ctx);
        let old_state_ctx = PgStateContext::new(
            c_before_pool,
            old_kr,
            "main".to_owned(),
            state_schema.clone(),
            ROTATE_HOURS,
        )
        .with_clock_mode(StateClockMode::Caller);
        let old_person = PgPersonStore::new(old_state_ctx);

        let restored_doc = old_docs
            .get_document(CANARY_DOC_ID, &ada_filter)
            .expect("before-window doc opens")
            .expect("before-window doc present");
        assert_eq!(restored_doc.bytes, CANARY_DOC_BODY.as_bytes());

        let restored_mem = old_mem
            .get(
                &del_mem_id,
                AsOf::at(T0_MS),
                ReadFlags::at(T0_MS),
                &ada_filter,
            )
            .expect("before-window memory opens")
            .expect("before-window memory present");
        assert_eq!(restored_mem.text, CANARY_MEM_TEXT);

        assert!(
            old_person
                .verified_login(dec_id, login_id, browser_hash, T0_MS + 2_000)
                .expect("before-window login still opens"),
            "before the window, old dump + old keyring must still open the completed person login"
        );
    }

    // 6. Advance past 1 epoch (+25h), rotate `alpha` AND `@state` to epoch 2, drain all rows.
    clock.advance_ms(25 * HOUR_MS);
    alpha_key_admin
        .begin_epoch_now()
        .expect("begin alpha epoch 2");
    loop {
        let step = alpha_key_admin.rotate_step(256).expect("rotate alpha");
        if step.completed {
            break;
        }
    }
    state_key_admin
        .begin_epoch_now()
        .expect("begin @state epoch 2");
    loop {
        let step = state_key_admin.rotate_step(256).expect("rotate @state");
        if step.completed {
            break;
        }
    }

    // 7. Advance past recovery window (+31 days) and destroy retired epoch 1 on alpha and @state.
    clock.advance_ms(i64::try_from(RECOVERY_DAYS + 1).unwrap() * DAY_MS);
    alpha_key_admin
        .destroy_epoch(1)
        .expect("destroy alpha epoch 1");
    state_key_admin
        .destroy_epoch(1)
        .expect("destroy @state epoch 1");

    // 8. Advance past key-service deletion delay (+8 days) and complete pending destructions.
    clock.advance_ms(i64::try_from(DELETION_DELAY_DAYS + 1).unwrap() * DAY_MS);
    pg_kr
        .resume_pending_destructions()
        .expect("complete period key destruction");
    assert_eq!(
        ks.state(&period1_handle).expect("period 1 state"),
        KeyState::Destroyed,
        "period key must be destroyed past deletion delay"
    );

    // 9. AFTER the window + deletion delay:
    //    - old dumps with CURRENT keyring open NONE of them (`EpochMissing`)
    //    - old dumps with OLD keyring copy open NONE of them either (`EpochMissing`)
    {
        let [c_after, kr_after] = PgCluster::start_many_with([
            PgClusterOptions::new().with_concurrency_exempt(true),
            PgClusterOptions::new().with_concurrency_exempt(true),
        ])
        .expect("start restore-after content and keyring");
        restore_pg_dump(
            &c_after,
            &content_dump,
            &content_grants_sql(&c_after, alpha_schema.as_str(), state_schema.as_str()),
        );
        restore_pg_dump(&kr_after, &keyring_dump, &keyring_grants_sql(&kr_after));

        let old_kr_after = Arc::new(Keyring::with_reload_interval(
            Arc::new(
                PostgresKeyring::new(runtime_pool(&kr_after), Arc::clone(&ks_dyn))
                    .with_clock(Arc::clone(&clock_dyn)),
            ),
            KEYRING_RELOAD,
        ));
        let c_after_pool = runtime_pool(&c_after);
        for (label, kr_ref) in [
            ("current_keyring", &keyring),
            ("old_keyring_copy", &old_kr_after),
        ] {
            let ctx = PgSpaceContext::new(
                c_after_pool.clone(),
                Arc::clone(kr_ref),
                "main".to_owned(),
                "alpha".to_owned(),
                alpha_schema.clone(),
                ROTATE_HOURS,
            );
            let d = PgDocumentStore::new(ctx.clone());
            let m = PgMemoryStore::new(ctx);
            let sctx = PgStateContext::new(
                c_after_pool.clone(),
                Arc::clone(kr_ref),
                "main".to_owned(),
                state_schema.clone(),
                ROTATE_HOURS,
            )
            .with_clock_mode(StateClockMode::Caller);
            let p = PgPersonStore::new(sctx);

            assert!(
                matches!(
                    d.get_document(CANARY_DOC_ID, &ada_filter),
                    Err(StoreError::EpochMissing { .. })
                ),
                "{label}: deleted doc in old dump must not open"
            );
            assert!(
                matches!(
                    m.get(
                        &del_mem_id,
                        AsOf::at(T0_MS),
                        ReadFlags::at(T0_MS),
                        &ada_filter
                    ),
                    Err(StoreError::EpochMissing { .. })
                ),
                "{label}: forgotten memory in old dump must not open"
            );
            match p.verified_login(dec_id, login_id, browser_hash, T0_MS + 2_000) {
                Err(StateError::Failed { store, message })
                    if store == "person"
                        && message.contains("epoch 1's key is missing or destroyed") => {}
                other => panic!(
                    "{label}: purged person login in old dump must fail with EpochMissing, got {other:?}"
                ),
            }
        }
    }

    // Surviving epoch-2 doc & memory on live cluster still read cleanly!
    let now_after = clock.now_ms();
    assert_eq!(
        docs.get_document(CANARY_KEEP_DOC_ID, &ada_filter)
            .unwrap()
            .unwrap()
            .bytes,
        CANARY_KEEP_DOC_BODY.as_bytes()
    );
    assert_eq!(
        mem.get(
            &keep_mem_id,
            AsOf::at(now_after),
            ReadFlags::at(now_after),
            &ada_filter
        )
        .unwrap()
        .unwrap()
        .text,
        CANARY_KEEP_MEM_TEXT
    );

    // 10. CHECKPOINT + clean shutdown of BOTH live clusters, then scan PGDATA + pg_wal + dumps.
    drop(docs);
    drop(mem);
    drop(person);
    drop(events);
    drop(alpha_key_admin);
    drop(state_key_admin);
    drop(alpha_ctx);
    drop(state_ctx);
    drop(c_pool);
    drop(c_admin);
    drop(keyring);
    drop(pg_kr);
    drop(kr_admin);

    content_live
        .run_sql_socket(
            content_live.superuser(),
            content_live.database(),
            "CHECKPOINT;",
        )
        .expect("checkpoint content");
    keyring_live
        .run_sql_socket(
            keyring_live.superuser(),
            keyring_live.database(),
            "CHECKPOINT;",
        )
        .expect("checkpoint keyring");
    let content_pgdata = content_live.data_dir().to_path_buf();
    let keyring_pgdata = keyring_live.data_dir().to_path_buf();
    content_live.shutdown().expect("shutdown content");
    keyring_live.shutdown().expect("shutdown keyring");

    scan_pgdata_tree(
        "content_live",
        &content_pgdata,
        &patterns,
        alpha_schema.as_str().as_bytes(),
    );
    scan_pgdata_tree(
        "keyring_live",
        &keyring_pgdata,
        &patterns,
        alpha_schema.as_str().as_bytes(),
    );

    // 11. `files` keyring contrast: an old `files` keyring copy STILL opens the old dump after
    //     live epoch destruction!
    {
        let f_clock = Arc::new(TestClock::new(T0_MS));
        let f_clock_dyn: Arc<dyn PgClock> = f_clock.clone();
        let f_cluster =
            PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
                .expect("start files-keyring PG cluster");
        let kr_dir = tempfile::tempdir().unwrap();
        let kr_copy = tempfile::tempdir().unwrap();

        let files_kr = Arc::new(
            FilesKeyring::open_with_clock(kr_dir.path(), Arc::clone(&f_clock_dyn))
                .expect("open files keyring"),
        );
        let f_naming = files_kr
            .get_or_create_long_lived(NAMING_KEY)
            .expect("naming key");
        let f_keyring = Arc::new(Keyring::with_reload_interval(files_kr, KEYRING_RELOAD));
        let f_schema = SchemaName::for_space(&f_naming, "alpha");

        let f_admin = admin_connect(&f_cluster);
        migrate_meta(&f_admin, f_cluster.runtime().user()).expect("migrate meta");
        migrate_space(
            &f_admin,
            &f_schema,
            f_cluster.runtime().user(),
            "st-exit6-files",
        )
        .expect("migrate space");

        let f_pool = runtime_pool(&f_cluster);
        let f_ctx = PgSpaceContext::new(
            f_pool.clone(),
            Arc::clone(&f_keyring),
            "main".to_owned(),
            "alpha".to_owned(),
            f_schema.clone(),
            ROTATE_HOURS,
        );
        let f_ka = PgKeyAdmin::new(
            f_pool,
            Arc::clone(&f_keyring),
            "main",
            "alpha",
            f_schema.clone(),
            ROTATE_HOURS,
        )
        .with_clock(Arc::clone(&f_clock_dyn));
        assert_eq!(f_ka.initialize_epoch().expect("init epoch 1"), 1);

        let f_docs = PgDocumentStore::new(f_ctx.clone());
        let f_mem = PgMemoryStore::new(f_ctx);
        f_docs
            .put_document(
                make_doc(CANARY_DOC_ID, CANARY_DOC_BODY, "tr-exit6-fdoc"),
                Expect::Any,
            )
            .unwrap();
        let fm_id = f_mem
            .write(samples::memory_batch(
                T0_MS,
                vec![make_mem(10, CANARY_MEM_SUBJECT, CANARY_MEM_TEXT)],
            ))
            .unwrap()
            .entries[0]
            .id
            .clone();

        let f_dump = run_pg_dump(&f_cluster);
        copy_dir_all(kr_dir.path(), kr_copy.path());

        f_docs
            .delete_document(
                CANARY_DOC_ID,
                Expect::Any,
                make_envelope("alpha", "tr-exit6-fdel"),
            )
            .unwrap();
        f_mem
            .forget(Forget {
                selector: ForgetSelector::Ids(vec![fm_id.clone()]),
                owner: "human:ada".to_owned(),
                equivalents: Vec::new(),
                at: T0_MS + 5_000,
                trace_id: Some("tr-exit6-fforget".to_owned()),
            })
            .unwrap();

        f_clock.advance_ms(25 * HOUR_MS);
        f_ka.begin_epoch_now().unwrap();
        loop {
            if f_ka.rotate_step(256).unwrap().completed {
                break;
            }
        }
        f_clock.advance_ms(i64::try_from(RECOVERY_DAYS + 1).unwrap() * DAY_MS);
        f_ka.destroy_epoch(1).unwrap();

        let f_restore =
            PgCluster::start_with(PgClusterOptions::new().with_concurrency_exempt(true))
                .expect("start files restore cluster");
        restore_pg_dump(
            &f_restore,
            &f_dump,
            &format!(
                "GRANT USAGE ON SCHEMA umbel_meta TO \"{rt}\"; \
                 GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA umbel_meta TO \"{rt}\"; \
                 GRANT USAGE ON SCHEMA \"{s}\" TO \"{rt}\"; \
                 GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA \"{s}\" TO \"{rt}\"; \
                 GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA \"{s}\" TO \"{rt}\";",
                rt = f_restore.runtime().user(),
                s = f_schema.as_str()
            ),
        );

        // Live `files` keyring refuses epoch 1 (`EpochMissing`).
        let r_pool = runtime_pool(&f_restore);
        let live_check_ctx = PgSpaceContext::new(
            r_pool.clone(),
            Arc::clone(&f_keyring),
            "main".to_owned(),
            "alpha".to_owned(),
            f_schema.clone(),
            ROTATE_HOURS,
        );
        assert!(matches!(
            PgDocumentStore::new(live_check_ctx).get_document(CANARY_DOC_ID, &ada_filter),
            Err(StoreError::EpochMissing { .. })
        ));

        // Old `files` keyring copy STILL opens both the deleted document and forgotten memory!
        let copy_kr = Arc::new(Keyring::with_reload_interval(
            Arc::new(FilesKeyring::open(kr_copy.path()).expect("open copied files keyring")),
            KEYRING_RELOAD,
        ));
        let copy_ctx = PgSpaceContext::new(
            r_pool,
            copy_kr,
            "main".to_owned(),
            "alpha".to_owned(),
            f_schema,
            ROTATE_HOURS,
        );
        assert_eq!(
            PgDocumentStore::new(copy_ctx.clone())
                .get_document(CANARY_DOC_ID, &ada_filter)
                .unwrap()
                .unwrap()
                .bytes,
            CANARY_DOC_BODY.as_bytes(),
            "old files keyring copy must still open deleted doc in old dump (stated contrast)"
        );
        assert_eq!(
            PgMemoryStore::new(copy_ctx)
                .get(&fm_id, AsOf::at(T0_MS), ReadFlags::at(T0_MS), &ada_filter)
                .unwrap()
                .unwrap()
                .text,
            CANARY_MEM_TEXT,
            "old files keyring copy must still open forgotten memory in old dump (stated contrast)"
        );
    }
}

/// Exit point 7: an all-embedded `single` config v9 workspace served by `umbel-first-party`
/// (compiled with `store-postgres`) behaves identically to phase 5's hosted exit: RFC 9728
/// discovery, OAuth login, filtered search byte-identical before/after hidden writes, and
/// person-page approval across processes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn point7_unchanged_locally_all_embedded_single_workspace() {
    let docs = vec![
        (
            "spaces/alpha/handbook/ada.md",
            hosted::document(
                "Ada rollout",
                &["principal:human:idp/ada"],
                "The rollout runbook for ada alone.",
            ),
        ),
        (
            "spaces/alpha/handbook/bo.md",
            hosted::document(
                "Bo rollout",
                &["principal:human:idp/bo"],
                "The rollout checklist for bo alone.",
            ),
        ),
        (
            "spaces/alpha/handbook/everyone.md",
            hosted::document(
                "Shared rollout",
                &[],
                "The rollout glossary anyone may read.",
            ),
        ),
        (
            "spaces/beta/handbook/beta.md",
            hosted::document("Beta notes", &[], "Notes of beta."),
        ),
    ];

    let deployment = Deployment::start_with(
        |kit| hosted::config(kit, "\n[deployment]\ninstances = \"single\"\n"),
        &docs,
    )
    .await;
    let client = deployment.client();

    // RFC 9728 discovery + unauthenticated 401.
    let unauth = rpc(
        &client,
        None,
        "tools/list",
        None,
        json!({ "_meta": hosted::meta(false) }),
    )
    .await;
    assert_eq!(unauth.status, 401, "{}", unauth.text);
    let meta_reply = client
        .get("/.well-known/oauth-protected-resource/mcp", &[])
        .await;
    assert_eq!(meta_reply.status, 200, "{}", meta_reply.text);
    assert_eq!(meta_reply.json()["resource"], json!(PUBLIC_URL));

    // OAuth tokens + filtered search byte-identical before & after hidden writes.
    let ada = deployment
        .login_token_for("ada", hosted::APP, "umbel:read umbel:write umbel:approve")
        .await;
    let bo = deployment.login_token("bo").await;
    data(
        &client,
        &ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    let bo_before = comparable(
        call(
            &client,
            &bo,
            "knowledge-search",
            json!({ "space": "alpha", "query": "rollout", "format": "detailed", "limit": 20 }),
        )
        .await,
    );
    std::fs::write(
        deployment.path("spaces/alpha/handbook/ada-extra.md"),
        hosted::document(
            "Ada extra",
            &["principal:human:idp/ada"],
            "Rollout rollout rollout hidden from bo.",
        ),
    )
    .unwrap();
    data(
        &client,
        &ada,
        "knowledge-refresh",
        json!({ "space": "alpha" }),
    )
    .await;
    let bo_after = comparable(
        call(
            &client,
            &bo,
            "knowledge-search",
            json!({ "space": "alpha", "query": "rollout", "format": "detailed", "limit": 20 }),
        )
        .await,
    );
    assert_eq!(
        bo_before["result"]["structuredContent"]["data"]["count"],
        json!(2),
        "expected non-empty baseline search for bo: {bo_before}"
    );
    assert_eq!(bo_after, bo_before);

    // Person-page approval + retry across processes on the all-embedded `single` workspace.
    let listed = data(
        &client,
        &bo,
        "knowledge-list",
        json!({ "space": "alpha", "prefix": "handbook/everyone" }),
    )
    .await;
    let base = listed["documents"][0]["contentHash"]
        .as_str()
        .unwrap()
        .to_owned();
    let prop_id = data(
        &client,
        &bo,
        "knowledge-propose",
        json!({
            "space": "alpha",
            "idempotency_key": "point7-embedded-prop",
            "change": {
                "op": "update",
                "doc": "handbook/everyone",
                "baseHash": base,
                "content": hosted::document("Shared rollout", &[], "Updated on all-embedded single v9."),
            },
            "rationale": "Point 7 check.",
            "evidence": [{ "kind": "text", "ref": "notes" }],
        }),
    )
    .await["proposal"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let prompt = call(
        &deployment.direct(0),
        &ada,
        "knowledge-approve",
        json!({ "space": "alpha", "proposal": prop_id }),
    )
    .await;
    let ask = asked(&prompt);
    let browser = hosted::Browser::new(&deployment);
    let logged = browser.login(&ask.path(), ScriptedLogin::user("ada")).await;
    assert_eq!(logged.page.status, 200, "{}", logged.page.text);
    let dec = browser.decide(&ask.path(), &logged, "approve").await;
    assert_eq!(dec.status, 200, "{}", dec.text);
    let applied = call_with(
        &deployment.direct(1),
        &ada,
        "knowledge-approve",
        json!({ "space": "alpha", "proposal": prop_id }),
        accepted(&ask.state),
    )
    .await;
    assert_eq!(result(&applied)["success"], json!(true), "{applied}");
}
