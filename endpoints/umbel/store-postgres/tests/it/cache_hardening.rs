//! Pass-2 hardening regressions for `PgIndex` and `PgDirectory` (#3309):
//! - concurrent first-open pin refresh under `INDEX_WRITER_LOCK` (must never clobber a committed
//!   index)
//! - concurrent searches and direct `get_file_handle` racing `retire()` (single lock order, zero
//!   deadlock)
//! - `StoreAdmin::check()` detecting missing `index_files` rows in PostgreSQL even with a warm
//!   local cache, plus incremental streaming CRC-32 corruption detection
//! - concurrent readers at advancing generations observing monotonic visibility

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::Path;
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Barrier, Mutex, PoisonError, mpsc};
use std::time::Duration;

use tantivy::directory::Directory;
use umbel_store::admin::{RetiredMark, StoreAdmin};
use umbel_store::conformance::samples;
use umbel_store::{
    DocumentStore, Expect, IndexFilters, IndexQuery, ReaderFilter, SearchIndex, StoreError,
};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, Keyring, KeyringBackend, LookupDomain, PgDocumentStore, PgIndex,
    PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName, TestKeyService, lookup_value,
    migrate_keyring, migrate_meta, migrate_space, set_after_atomic_load_hook,
    set_after_publish_before_reopen_hook, set_after_write_publish_hook,
    set_before_atomic_cas_commit_hook, set_open_after_pin_hook, set_reload_before_lock_hook,
    set_show_before_bare_count_hook,
};
use umbel_testkit_pg::PgCluster;

use crate::support::open_runtime_and_admin;

struct HardeningEnv {
    content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_pool: umbel_store_postgres::PgPool,
    content_admin: umbel_store_postgres::PgAdminConnection,
    keyring: Arc<Keyring>,
}

impl HardeningEnv {
    fn start() -> Self {
        let [content_cluster, keyring_cluster] =
            PgCluster::start_many().expect("start PostgreSQL clusters");
        let (content_pool, content_admin) = open_runtime_and_admin(&content_cluster);
        let (keyring_pool, keyring_admin) = open_runtime_and_admin(&keyring_cluster);

        migrate_meta(&content_admin, content_cluster.runtime().user()).expect("migrate_meta");
        migrate_keyring(&keyring_admin, keyring_cluster.runtime().user()).expect("migrate_keyring");

        let ks = Arc::new(TestKeyService::new());
        let pg_kr = Arc::new(
            PostgresKeyring::open_verified(&content_pool, keyring_pool, ks).expect("open keyring"),
        );
        let keyring = Arc::new(Keyring::new(pg_kr as Arc<dyn KeyringBackend>));
        Self {
            content_cluster,
            _keyring_cluster: keyring_cluster,
            content_pool,
            content_admin,
            keyring,
        }
    }

    fn provision_space(&self, space_id: &str) -> (SchemaName, PgSpaceContext) {
        let schema = SchemaName::for_space(&[0x66u8; 32], space_id);
        migrate_space(
            &self.content_admin,
            &schema,
            self.content_cluster.runtime().user(),
            &format!("st-{space_id}"),
        )
        .expect("migrate_space");
        let ctx = PgSpaceContext::new(
            self.content_pool.clone(),
            Arc::clone(&self.keyring),
            "main",
            space_id,
            schema.clone(),
            DEFAULT_ROTATE_HOURS,
        );
        ctx.key_admin().initialize_epoch().expect("init epoch 1");
        (schema, ctx)
    }

    fn run_superuser_sql(&self, sql: &str) -> String {
        let su = self.content_cluster.superuser();
        let output = Command::new(self.content_cluster.binaries().psql())
            .args([
                "-X",
                "-q",
                "-t",
                "-A",
                "-v",
                "ON_ERROR_STOP=1",
                "-h",
                self.content_cluster.host(),
                "-p",
                &self.content_cluster.port().to_string(),
                "-U",
                su.user(),
                "-d",
                self.content_cluster.database(),
                "-c",
                sql,
            ])
            .env("PGPASSWORD", su.password())
            .env("PGSSLMODE", "verify-full")
            .env("PGSSLROOTCERT", self.content_cluster.tls().ca_file())
            .env("PGCHANNELBINDING", "require")
            .env("PGCONNECT_TIMEOUT", "5")
            .output()
            .expect("spawn psql");
        assert!(
            output.status.success(),
            "psql failed ({}): {}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }
}

fn everyone() -> ReaderFilter {
    ReaderFilter::tokens(vec!["space".to_owned()]).expect("everyone")
}

fn ask(text: &str) -> IndexQuery {
    IndexQuery {
        text: text.to_owned(),
        filters: IndexFilters::default(),
        limit: 100,
    }
}

struct OpenAfterPinHookGuard;

impl Drop for OpenAfterPinHookGuard {
    fn drop(&mut self) {
        set_open_after_pin_hook(None);
    }
}

struct ReloadBeforeLockHookGuard;

impl Drop for ReloadBeforeLockHookGuard {
    fn drop(&mut self) {
        set_reload_before_lock_hook(None);
    }
}

struct ShowBeforeBareCountHookGuard;

impl Drop for ShowBeforeBareCountHookGuard {
    fn drop(&mut self) {
        set_show_before_bare_count_hook(None);
    }
}

struct AfterPublishBeforeReopenHookGuard;

impl Drop for AfterPublishBeforeReopenHookGuard {
    fn drop(&mut self) {
        set_after_publish_before_reopen_hook(None);
    }
}

struct AfterWritePublishHookGuard;

impl Drop for AfterWritePublishHookGuard {
    fn drop(&mut self) {
        set_after_write_publish_hook(None);
    }
}

struct AfterAtomicLoadHookGuard;

impl Drop for AfterAtomicLoadHookGuard {
    fn drop(&mut self) {
        set_after_atomic_load_hook(None);
    }
}

struct BeforeAtomicCasCommitHookGuard;

impl Drop for BeforeAtomicCasCommitHookGuard {
    fn drop(&mut self) {
        set_before_atomic_cas_commit_hook(None);
    }
}

#[test]
fn concurrent_first_open_preserves_first_writers_index() {
    let env = HardeningEnv::start();
    let (schema, ctx) = env.provision_space("idx-first-open");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");

    let target_schema = schema.as_str().to_owned();
    let armed = Arc::new(AtomicBool::new(true));
    let pinned_gate = Arc::new(Barrier::new(2));
    let commit_gate = Arc::new(Barrier::new(2));

    let armed_h = Arc::clone(&armed);
    let pinned_h = Arc::clone(&pinned_gate);
    let commit_h = Arc::clone(&commit_gate);
    let _guard = OpenAfterPinHookGuard;
    set_open_after_pin_hook(Some(Arc::new(move |s: &str| {
        if s == target_schema && armed_h.swap(false, Ordering::SeqCst) {
            // Opener B has pinned generation 0. Let opener A create gen 1 and commit rev 1 (gen 2)
            // before opener B proceeds to acquire INDEX_WRITER_LOCK and check meta.json.
            pinned_h.wait();
            commit_h.wait();
        }
    })));

    let ctx_b = ctx.clone();
    let path_b = cache_b.path().to_path_buf();
    let opener_b =
        std::thread::spawn(move || PgIndex::open(ctx_b, path_b, Duration::from_secs(10)));

    // Wait until opener B has pinned generation 0.
    pinned_gate.wait();

    // Opener A opens cleanly (gen 0 -> 1) and commits a real document (gen 1 -> 2, rev 1).
    let idx_a = PgIndex::open(ctx.clone(), cache_a.path(), Duration::from_secs(10)).expect("idx_a");
    let mut w = idx_a.writer().expect("writer a");
    w.replace(
        &"doc-alpha".to_owned(),
        vec![samples::chunk(
            "doc-alpha",
            0,
            "Alpha",
            "first writer committed payload preservation",
            &["space"],
        )],
    )
    .expect("replace");
    w.commit(1).expect("commit rev 1");

    // Release opener B so it enters LexicalIndex::open with its stale gen-0 pin.
    commit_gate.wait();
    let idx_b = opener_b
        .join()
        .expect("opener B panicked")
        .expect("opener B open");

    assert_eq!(idx_a.applied().expect("rev a"), 1);
    assert_eq!(
        idx_b.applied().expect("rev b"),
        1,
        "second concurrent opener must preserve the first writer's committed revision"
    );

    let hits_a = idx_a
        .search(&ask("preservation"), &everyone())
        .expect("search a");
    let hits_b = idx_b
        .search(&ask("preservation"), &everyone())
        .expect("search b");
    assert_eq!(hits_a.len(), 1);
    assert_eq!(hits_b.len(), 1);

    let gen_str = env.run_superuser_sql(&format!(
        "SELECT generation FROM {}.index_meta WHERE id = 1",
        schema.as_str()
    ));
    assert_eq!(
        gen_str, "2",
        "concurrent opener must not clobber gen 2 with an empty gen-3 manifest"
    );
}

#[test]
fn concurrent_reads_racing_retire_never_deadlock() {
    let env = HardeningEnv::start();
    let (_schema, ctx) = env.provision_space("idx-retire-race");
    let cache = tempfile::tempdir().expect("cache");
    let idx = Arc::new(
        PgIndex::open(ctx.clone(), cache.path(), Duration::from_secs(5)).expect("open idx"),
    );

    // Seed several segments so both warm searches and direct get_file_handle have cached files.
    for rev in 1..=4u64 {
        let doc = format!("doc-{rev}");
        let mut w = idx.writer().expect("writer");
        w.replace(
            &doc,
            vec![samples::chunk(
                &doc,
                0,
                &format!("Title {rev}"),
                &format!("retire race deadlock token{rev}"),
                &["space"],
            )],
        )
        .expect("replace");
        w.commit(rev).expect("commit");
    }
    let warm_hits = idx.search(&ask("deadlock"), &everyone()).expect("warm");
    assert_eq!(warm_hits.len(), 4);

    let cached_name = fs::read_dir(idx.cache_dir())
        .expect("read cache_dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.'))
        .expect("at least one cached segment file");

    let reader_count = 6;
    let start_barrier = Arc::new(Barrier::new(reader_count + 1));
    let (done_tx, done_rx) = mpsc::channel();

    let mut handles = Vec::with_capacity(reader_count + 1);
    for tid in 0..reader_count {
        let idx_r = Arc::clone(&idx);
        let barrier = Arc::clone(&start_barrier);
        let file_name = cached_name.clone();
        let tx = done_tx.clone();
        handles.push(std::thread::spawn(move || {
            barrier.wait();
            for iter in 0..40 {
                if (tid + iter) % 2 == 0 {
                    match idx_r.search(&ask("deadlock"), &everyone()) {
                        Ok(_) => {}
                        Err(StoreError::Retired { .. }) => break,
                        Err(other) => panic!("unexpected search error during retire: {other}"),
                    }
                } else if idx_r
                    .directory()
                    .get_file_handle(Path::new(&file_name))
                    .is_err()
                {
                    break;
                }
            }
            let _ = tx.send(tid);
        }));
    }

    let ctx_admin = ctx.clone();
    let barrier_admin = Arc::clone(&start_barrier);
    let tx_admin = done_tx.clone();
    handles.push(std::thread::spawn(move || {
        barrier_admin.wait();
        let admin = PgSpaceAdmin::new(ctx_admin);
        admin
            .retire(RetiredMark {
                move_id: "mv-retire-race".to_owned(),
                target_backend: "new-home".to_owned(),
                retired_at: "2026-11-30T17:15:00.000Z".to_owned(),
                completed: false,
            })
            .expect("retire succeeds");
        let _ = tx_admin.send(999);
    }));
    drop(done_tx);

    // Every thread (6 readers + 1 retirer) must complete within 15s (zero deadlock).
    let mut completed = 0usize;
    while completed < reader_count + 1 {
        done_rx
            .recv_timeout(Duration::from_secs(15))
            .expect("deadlock detected while readers raced retire()");
        completed += 1;
    }
    for h in handles {
        h.join().expect("worker thread panicked");
    }

    assert!(
        !idx.cache_dir().exists(),
        "retire must remove the local index cache directory"
    );
    assert!(matches!(
        idx.search(&ask("deadlock"), &everyone()),
        Err(StoreError::Retired { .. })
    ));
}

#[test]
fn store_check_detects_missing_pg_segment_file_with_warm_cache() {
    let env = HardeningEnv::start();
    let (schema, ctx) = env.provision_space("idx-check-pg-missing");
    let cache = tempfile::tempdir().expect("cache");
    let idx = Arc::new(
        PgIndex::open(ctx.clone(), cache.path(), Duration::from_secs(5)).expect("open idx"),
    );

    let docs = PgDocumentStore::new(ctx.clone());
    let mut doc = samples::document(
        "notes/doc-check",
        &["space"],
        "segment presence check with warm cache",
        "trace-check",
    );
    doc.space = "idx-check-pg-missing".to_owned();
    doc.envelope.space = "idx-check-pg-missing".to_owned();
    let rev = docs.put_document(doc, Expect::Absent).expect("put doc").rev;

    let mut w = idx.writer().expect("writer");
    w.replace(
        &"notes/doc-check".to_owned(),
        vec![samples::chunk(
            "notes/doc-check",
            0,
            "Check",
            "segment presence check with warm cache",
            &["space"],
        )],
    )
    .expect("replace");
    w.commit(rev).expect("commit");

    // Warm the local cache completely so every live file exists on disk.
    assert_eq!(
        idx.search(&ask("presence"), &everyone())
            .expect("warm")
            .len(),
        1
    );
    let admin = PgSpaceAdmin::new(ctx.clone()).with_index(Arc::clone(&idx));
    let clean = admin.check().expect("clean check");
    assert!(
        clean.healthy(),
        "expected clean check before tamper: {:?}",
        clean.findings
    );

    // Part 1: Corrupt a byte in a cached segment file locally; streaming CRC-32 check catches it.
    let cached_file = fs::read_dir(idx.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| !n.starts_with('.') && n.ends_with(".term"))
        })
        .expect("cached .term segment file");
    let backup = fs::read(&cached_file).expect("read backup");
    {
        let mut f = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&cached_file)
            .expect("open cached file for flip");
        f.seek(SeekFrom::Start(0)).expect("seek");
        let flipped = backup[0] ^ 0xFF;
        f.write_all(&[flipped]).expect("flip byte");
        f.sync_all().expect("sync");
    }
    let crc_report = admin.check().expect("check after local corruption");
    assert!(
        !crc_report.healthy(),
        "streaming CRC-32 check must flag corrupted local segment file"
    );
    // Restore clean local file before Part 2.
    fs::write(&cached_file, &backup).expect("restore cached file");
    assert!(admin.check().expect("restored check").healthy());

    // Part 2: Delete the required `.store` row ONLY from PostgreSQL `index_files` while leaving
    // `.managed.json` intact AND the local cache warm with a valid CRC. Both direct `idx.check()`
    // and `PgSpaceAdmin::check()` must fail closed!
    let store_name = fs::read_dir(idx.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.') && n.ends_with(".store"))
        .expect("cached .store segment file");
    let lk = env
        .keyring
        .lookup_key("main", schema.as_str(), "idx-check-pg-missing", 1)
        .expect("lookup key");
    let store_lookup_hex: String =
        lookup_value(&lk, LookupDomain::IndexFile, store_name.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
    env.run_superuser_sql(&format!(
        "DELETE FROM {s}.index_files WHERE name_lookup = decode('{store_lookup_hex}', 'hex')",
        s = schema.as_str()
    ));

    let direct_err = idx.check();
    assert!(
        matches!(direct_err, Err(StoreError::Corrupt(ref m)) if m.contains(&store_name)),
        "direct PgIndex::check must fail closed when `{store_name}` is deleted from PG even with intact .managed.json and warm local cache: {direct_err:?}"
    );
    let missing_report = admin.check().expect("check with missing PG .store");
    assert!(
        !missing_report.healthy(),
        "StoreAdmin::check must fail when `{store_name}` is deleted from PG even with warm cache"
    );

    // Part 3: Also strip `.store` from `.managed.json` while `.term` survives in PostgreSQL and
    // the local cache stays warm: both `PgSpaceAdmin::check()` and `PgIndex::check()` must still
    // fail closed on the missing required component!
    let meta_bytes = idx
        .directory()
        .atomic_read(Path::new("meta.json"))
        .expect("read meta.json");
    let managed_bytes = idx
        .directory()
        .atomic_read(Path::new(".managed.json"))
        .expect("read .managed.json");
    let managed_list: Vec<String> =
        serde_json::from_slice(&managed_bytes).expect("parse .managed.json");
    let stripped_managed: Vec<String> = managed_list
        .into_iter()
        .filter(|n| n != &store_name)
        .collect();
    let stripped_bytes = serde_json::to_vec(&stripped_managed).expect("serialize .managed.json");
    {
        let _lock = idx
            .directory()
            .acquire_lock(&tantivy::directory::INDEX_WRITER_LOCK)
            .expect("acquire writer lock");
        idx.directory()
            .atomic_write(Path::new(".managed.json"), &stripped_bytes)
            .expect("stage stripped .managed.json");
        idx.directory()
            .atomic_write(Path::new("meta.json"), &meta_bytes)
            .expect("commit stripped .managed.json with unchanged meta.json");
    }

    let stripped_report = admin.check().expect("check with stripped .managed.json");
    assert!(
        !stripped_report.healthy(),
        "StoreAdmin::check must fail when a required `.store` component is missing from both .managed.json and index_files"
    );
    assert!(
        stripped_report
            .findings
            .iter()
            .any(|f| f.id == "store.index" && f.message.contains(&store_name)),
        "expected missing `{store_name}` finding, got: {:?}",
        stripped_report.findings
    );
    assert!(
        matches!(idx.check(), Err(StoreError::Corrupt(_))),
        "PgIndex::check must fail when required `{store_name}` is absent from both .managed.json and PG"
    );
}

#[test]
fn concurrent_readers_at_advancing_generations_never_regress() {
    let env = HardeningEnv::start();
    let (_schema, ctx) = env.provision_space("idx-monotonic-read");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let cache_r = tempfile::tempdir().expect("cache_r");

    let idx_w = PgIndex::open(ctx.clone(), cache_w.path(), Duration::from_secs(5)).expect("idx_w");
    let idx_r = Arc::new(
        PgIndex::open(ctx.clone(), cache_r.path(), Duration::from_secs(5)).expect("idx_r"),
    );

    // Seed rev 1 before concurrent readers start.
    {
        let mut w = idx_w.writer().expect("writer 1");
        w.replace(
            &"doc-1".to_owned(),
            vec![samples::chunk(
                "doc-1",
                0,
                "Doc 1",
                "monotonic generation marker alpha1",
                &["space"],
            )],
        )
        .expect("replace 1");
        w.commit(1).expect("commit 1");
    }
    assert_eq!(
        idx_r
            .search(&ask("monotonic"), &everyone())
            .expect("warm")
            .len(),
        1
    );

    let done = Arc::new(AtomicBool::new(false));
    let reader_count = 4;
    let barrier = Arc::new(Barrier::new(reader_count + 1));
    let mut readers = Vec::with_capacity(reader_count);

    for _ in 0..reader_count {
        let r = Arc::clone(&idx_r);
        let d = Arc::clone(&done);
        let b = Arc::clone(&barrier);
        readers.push(std::thread::spawn(move || {
            b.wait();
            let mut max_seen = 0usize;
            while !d.load(Ordering::Acquire) {
                let hits = r.search(&ask("monotonic"), &everyone()).expect("search");
                let count = hits.len();
                assert!(
                    count >= max_seen,
                    "reader regressed from {max_seen} visible docs down to {count}"
                );
                max_seen = count;
            }
            // Final read after writer completed must see all 8 revisions.
            let final_hits = r.search(&ask("monotonic"), &everyone()).expect("final");
            assert_eq!(final_hits.len(), 8);
        }));
    }

    barrier.wait();
    for rev in 2..=8u64 {
        let doc = format!("doc-{rev}");
        let mut w = idx_w.writer().expect("writer");
        w.replace(
            &doc,
            vec![samples::chunk(
                &doc,
                0,
                &format!("Doc {rev}"),
                &format!("monotonic generation marker alpha{rev}"),
                &["space"],
            )],
        )
        .expect("replace");
        w.commit(rev).expect("commit");
    }
    done.store(true, Ordering::Release);

    for h in readers {
        h.join().expect("reader thread panicked");
    }
    assert_eq!(idx_r.applied().expect("final rev"), 8);
}

#[test]
fn older_reload_finishing_last_never_regresses_reader() {
    let env = HardeningEnv::start();
    let (schema, ctx) = env.provision_space("idx-out-of-order-reload");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let cache_r = tempfile::tempdir().expect("cache_r");

    let idx_w = PgIndex::open(ctx.clone(), cache_w.path(), Duration::from_secs(5)).expect("idx_w");
    let idx_r = Arc::new(
        PgIndex::open(ctx.clone(), cache_r.path(), Duration::from_secs(5)).expect("idx_r"),
    );

    // Commit rev 1 (gen 2) and warm idx_r at gen 2.
    {
        let mut w = idx_w.writer().expect("w1");
        w.replace(
            &"notes/d1".to_owned(),
            vec![samples::chunk(
                "notes/d1",
                0,
                "D1",
                "ordercheck one",
                &["space"],
            )],
        )
        .expect("r1");
        w.commit(1).expect("c1");
    }
    assert_eq!(idx_r.info().expect("warm info").chunks, 1);

    // Commit rev 2 (gen 3) on idx_w.
    {
        let mut w = idx_w.writer().expect("w2");
        w.replace(
            &"notes/d2".to_owned(),
            vec![samples::chunk(
                "notes/d2",
                0,
                "D2",
                "ordercheck two",
                &["space"],
            )],
        )
        .expect("r2");
        w.commit(2).expect("c2");
    }

    // Pause Thread 1 right after it syncs gen 3, before it acquires `inner`.
    let target_schema = schema.as_str().to_owned();
    let armed = Arc::new(AtomicBool::new(true));
    let synced_gen3 = Arc::new(Barrier::new(2));
    let release_gen3 = Arc::new(Barrier::new(2));

    let armed_h = Arc::clone(&armed);
    let synced_h = Arc::clone(&synced_gen3);
    let release_h = Arc::clone(&release_gen3);
    let _guard = ReloadBeforeLockHookGuard;
    set_reload_before_lock_hook(Some(Arc::new(move |s: &str, gen_u64: u64| {
        if s == target_schema && gen_u64 == 3 && armed_h.swap(false, Ordering::SeqCst) {
            synced_h.wait();
            release_h.wait();
        }
    })));

    let r_t1 = Arc::clone(&idx_r);
    let t1 = std::thread::spawn(move || r_t1.info());

    // Wait until Thread 1 has synced gen 3 and paused before acquiring `inner`.
    synced_gen3.wait();

    // Advance PostgreSQL to rev 3 (gen 4) and reload `idx_r` to gen 4 on the main thread first.
    {
        let mut w = idx_w.writer().expect("w3");
        w.replace(
            &"notes/d3".to_owned(),
            vec![samples::chunk(
                "notes/d3",
                0,
                "D3",
                "ordercheck three",
                &["space"],
            )],
        )
        .expect("r3");
        w.commit(3).expect("c3");
    }
    let info_gen4 = idx_r.info().expect("info gen 4");
    assert_eq!(info_gen4.applied, 3);
    assert_eq!(info_gen4.chunks, 3);

    // Now release Thread 1 (which had synced gen 3 earlier). It must observe gen 4 consistently
    // and NEVER regress `idx_r`'s shared `IndexReader` back to gen 3.
    release_gen3.wait();
    let info_t1 = t1.join().expect("t1 panicked").expect("t1 info");
    assert_eq!(info_t1.applied, 3);
    assert_eq!(
        info_t1.chunks, 3,
        "stale synced reader must see the published gen-4 snapshot consistently"
    );
    assert_eq!(
        info_t1.bytes, info_gen4.bytes,
        "stale synced info() must retry so `bytes` matches the published gen-4 snapshot"
    );
    let after_hits = idx_r
        .search(&ask("ordercheck"), &everyone())
        .expect("search after out-of-order reload");
    assert_eq!(after_hits.len(), 3);
}

#[test]
fn corrupted_generation_zero_refuses_orphan_deletion() {
    let env = HardeningEnv::start();
    let (schema, ctx) = env.provision_space("idx-corrupt-gen0");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");

    let idx_a = PgIndex::open(ctx.clone(), cache_a.path(), Duration::from_secs(5)).expect("idx_a");
    {
        let mut w = idx_a.writer().expect("writer");
        w.replace(
            &"notes/keep".to_owned(),
            vec![samples::chunk(
                "notes/keep",
                0,
                "Keep",
                "committed files must survive generation corruption",
                &["space"],
            )],
        )
        .expect("replace");
        w.commit(1).expect("commit");
    }

    let live_before: i64 = env
        .run_superuser_sql(&format!(
            "SELECT count(*) FROM {}.index_files WHERE deleted_at IS NULL",
            schema.as_str()
        ))
        .parse()
        .expect("parse count");
    assert!(live_before >= 5, "expected committed segment files");

    // Corrupt `index_meta.generation` back to 0 while `applied_rev` and `index_atomic` remain.
    env.run_superuser_sql(&format!(
        "UPDATE {}.index_meta SET generation = 0 WHERE id = 1",
        schema.as_str()
    ));

    let open_err = PgIndex::open(ctx.clone(), cache_b.path(), Duration::from_secs(5));
    assert!(
        matches!(open_err, Err(StoreError::Corrupt(_))),
        "opening index with corrupted generation=0 must fail closed with Corrupt, got: {open_err:?}"
    );
    let writer_err = idx_a.writer().err();
    assert!(
        matches!(writer_err, Some(StoreError::Corrupt(_))),
        "writer lock / orphan reconciliation with generation=0 must fail with Corrupt, got: {writer_err:?}"
    );

    let live_after: i64 = env
        .run_superuser_sql(&format!(
            "SELECT count(*) FROM {}.index_files WHERE deleted_at IS NULL",
            schema.as_str()
        ))
        .parse()
        .expect("parse count after");
    assert_eq!(
        live_after, live_before,
        "corrupted generation=0 must NEVER soft-delete committed index_files rows"
    );

    let report = PgSpaceAdmin::new(ctx).check().expect("admin check");
    assert!(
        !report.healthy(),
        "StoreAdmin::check must flag generation=0 with nonzero applied_rev / non-empty index_atomic"
    );
}

#[test]
fn bare_show_reads_v2_without_migrating_until_the_live_index_opens() {
    let env = HardeningEnv::start();
    let space = "idx-v2-upgrade";
    let (schema, ctx) = env.provision_space(space);
    let cache = tempfile::tempdir().unwrap();
    let open = || PgIndex::open(ctx.clone(), cache.path(), Duration::from_secs(5)).unwrap();
    let index = open();
    let dir = index.directory();
    // Write a real v2 segment using the previous date fields and the same access field.
    let current = tantivy::Index::open(dir.clone()).unwrap();
    let fields = serde_json::from_str(include_str!(
        "../../../store-lexical/tests/fixtures/schema-v2.json"
    ))
    .unwrap();
    let legacy = {
        let _lock = dir
            .acquire_lock(&tantivy::directory::INDEX_WRITER_LOCK)
            .unwrap();
        tantivy::Index::create(dir.clone(), fields, current.settings().clone()).unwrap()
    };
    let mut writer = legacy
        .writer::<tantivy::TantivyDocument>(64 * 1024 * 1024)
        .unwrap();
    for token in ["group:alice", "group:bob"] {
        let mut doc = tantivy::TantivyDocument::default();
        doc.add_text(legacy.schema().get_field("access").unwrap(), token);
        writer.add_document(doc).unwrap();
    }
    let mut commit = writer.prepare_commit().unwrap();
    commit.set_payload(r#"{"schema":2,"applied":2}"#);
    commit.commit().unwrap();
    drop(writer);
    drop(index);

    let bare = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        space,
        schema,
        DEFAULT_ROTATE_HOURS,
    );
    let alice = ReaderFilter::tokens(["group:alice"]).unwrap();
    for context in [bare, ctx.clone()] {
        let shown = PgSpaceAdmin::new(context).show(&alice, true).unwrap();
        assert_eq!(
            (
                shown.index.schema,
                shown.index.applied,
                shown.index.chunks,
                shown.counts.chunks
            ),
            (2, 2, 2, 1)
        );
    }
    let admin = PgSpaceAdmin::new(ctx.clone());
    admin
        .freeze(umbel_store::admin::FreezeMark {
            move_id: "mv-v2-upgrade".to_owned(),
            target_backend: "embedded".to_owned(),
            frozen_at: "2026-12-01T00:05:00.000Z".to_owned(),
        })
        .unwrap();
    let frozen = open();
    assert_eq!(frozen.applied().unwrap(), 0);
    assert_eq!(frozen.info().unwrap().bytes, 0);
    assert!(matches!(frozen.writer(), Err(StoreError::Frozen)));
    admin.thaw().unwrap();
    let updated = open();
    assert_eq!(updated.applied().unwrap(), 0);
    assert_eq!(updated.info().unwrap().bytes, 0);
    let mut writer = updated.writer().unwrap();
    writer
        .replace(
            &"notes/a".to_owned(),
            vec![samples::chunk("notes/a", 0, "A", "body", &["group:alice"])],
        )
        .unwrap();
    writer.commit(2).unwrap();
    drop(writer);
    assert_eq!(open().applied().unwrap(), 2);
    assert_eq!(frozen.applied().unwrap(), 2);
}

#[test]
fn bare_filtered_show_never_writes_tmpdir_and_stays_snapshot_consistent() {
    let env = HardeningEnv::start();
    let (schema, ctx_w) = env.provision_space("idx-bare-show-consistency");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let idx_w = Arc::new(
        PgIndex::open(ctx_w.clone(), cache_w.path(), Duration::from_secs(5)).expect("idx_w"),
    );

    let docs = PgDocumentStore::new(ctx_w.clone());
    let alice = ReaderFilter::tokens(vec!["group:alice".to_owned()]).expect("alice");

    // Seed 2 docs: 1 readable by alice, 1 readable only by bob.
    for (id, tok) in [("notes/a1", "group:alice"), ("notes/b1", "group:bob")] {
        let mut doc = samples::document(id, &[tok], "bare show body", "trace-seed");
        doc.space = "idx-bare-show-consistency".to_owned();
        doc.envelope.space = "idx-bare-show-consistency".to_owned();
        let rev = docs.put_document(doc, Expect::Absent).expect("put").rev;
        let mut w = idx_w.writer().expect("w");
        w.replace(
            &id.to_owned(),
            vec![samples::chunk(id, 0, id, "bare show body", &[tok])],
        )
        .expect("replace");
        w.commit(rev).expect("commit");
    }

    // 1. Bare context with NO registered cache root: counts in memory with zero `$TMPDIR` files.
    let ctx_bare = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        "idx-bare-show-consistency",
        schema,
        DEFAULT_ROTATE_HOURS,
    );
    let count_tmpdir_show_dirs = || {
        fs::read_dir(std::env::temp_dir())
            .expect("read temp_dir")
            .filter_map(Result::ok)
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n.starts_with("umbel-pg-show-"))
            })
            .count()
    };
    let tmp_before = count_tmpdir_show_dirs();

    let bare_show = PgSpaceAdmin::new(ctx_bare.clone())
        .show(&alice, true)
        .expect("bare show without registered cache");
    assert_eq!(bare_show.counts.chunks, 1);
    assert_eq!(bare_show.totals.as_ref().expect("totals").chunks, 2);
    assert_eq!(bare_show.index.chunks, 2);
    assert_eq!(bare_show.index.applied, 2);
    assert_eq!(
        count_tmpdir_show_dirs(),
        tmp_before,
        "bare show must NEVER create umbel-pg-show-* directories in TMPDIR"
    );

    // 2. Concurrent commits while bare `show()` (both uncached and registered-cache) and
    //    `with_index` `show()` run: every response must have `counts.chunks <= totals.chunks ==
    //    index.chunks == index.applied` from one consistent snapshot.
    let done = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = mpsc::channel::<&'static str>();
    let done_r1 = Arc::clone(&done);
    let tx_r1 = ready_tx.clone();
    let ctx_r1 = ctx_bare;
    let alice_r1 = alice.clone();
    let reader_bare = std::thread::spawn(move || {
        let admin = PgSpaceAdmin::new(ctx_r1);
        let mut signaled = false;
        while !signaled || !done_r1.load(Ordering::Acquire) {
            let s = admin.show(&alice_r1, true).expect("concurrent bare show");
            let tot = s.totals.as_ref().expect("totals").chunks;
            assert_eq!(tot, s.index.chunks);
            assert_eq!(s.index.chunks, s.index.applied);
            assert_eq!(
                s.counts.chunks,
                s.index.applied.div_ceil(2),
                "bare show counts.chunks must match exact Alice count at applied={}",
                s.index.applied
            );
            if !signaled {
                signaled = true;
                let _ = tx_r1.send("bare");
            }
        }
    });

    let done_r2 = Arc::clone(&done);
    let tx_r2 = ready_tx;
    let ctx_r2 = ctx_w.clone();
    let idx_r2 = Arc::clone(&idx_w);
    let alice_r2 = alice;
    let reader_attached = std::thread::spawn(move || {
        let admin = PgSpaceAdmin::new(ctx_r2).with_index(idx_r2);
        let mut signaled = false;
        while !signaled || !done_r2.load(Ordering::Acquire) {
            let s = admin
                .show(&alice_r2, true)
                .expect("concurrent attached show");
            let tot = s.totals.as_ref().expect("totals").chunks;
            assert_eq!(tot, s.index.chunks);
            assert_eq!(s.index.chunks, s.index.applied);
            assert_eq!(
                s.counts.chunks,
                s.index.applied.div_ceil(2),
                "attached show counts.chunks must match exact Alice count at applied={}",
                s.index.applied
            );
            if !signaled {
                signaled = true;
                let _ = tx_r2.send("attached");
            }
        }
    });

    for _ in 0..2 {
        ready_rx
            .recv_timeout(Duration::from_secs(15))
            .expect("reader panicked or timed out before completing its first exact-count pass");
    }

    for i in 2..=7u64 {
        let tok = if i % 2 == 0 {
            "group:alice"
        } else {
            "group:bob"
        };
        let id = format!("notes/c-{i}");
        let mut doc = samples::document(&id, &[tok], "concurrent show body", "trace-conc");
        doc.space = "idx-bare-show-consistency".to_owned();
        doc.envelope.space = "idx-bare-show-consistency".to_owned();
        let rev = docs.put_document(doc, Expect::Absent).expect("put").rev;
        let mut w = idx_w.writer().expect("w");
        w.replace(
            &id,
            vec![samples::chunk(&id, 0, &id, "concurrent show body", &[tok])],
        )
        .expect("replace");
        w.commit(rev).expect("commit");
    }
    done.store(true, Ordering::Release);
    reader_bare.join().expect("reader_bare panicked");
    reader_attached.join().expect("reader_attached panicked");
    assert_eq!(count_tmpdir_show_dirs(), tmp_before);
}

#[test]
fn superseded_del_file_pruned_on_idle_reader_when_sibling_wins_purge() {
    let env = HardeningEnv::start();
    let (_schema, ctx) = env.provision_space("idx-superseded-del");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let cache_r = tempfile::tempdir().expect("cache_r");
    let grace = Duration::from_millis(200);

    let idx_w =
        PgIndex::open_with_delete_grace(ctx.clone(), cache_w.path(), Duration::from_secs(5), grace)
            .expect("idx_w");
    let idx_r = PgIndex::open_with_delete_grace(ctx, cache_r.path(), Duration::from_secs(5), grace)
        .expect("idx_r");

    // Put 3 docs into ONE segment so deleting 2 of them successively supersedes `.del` while the
    // segment itself remains live!
    {
        let mut w = idx_w.writer().expect("w1");
        for i in 1..=3 {
            let id = format!("notes/segdoc-{i}");
            w.replace(
                &id,
                vec![samples::chunk(
                    &id,
                    0,
                    &id,
                    &format!("delprune shared token{i}"),
                    &["space"],
                )],
            )
            .expect("replace");
        }
        w.commit(1).expect("commit 1");
    }
    assert_eq!(
        idx_r
            .search(&ask("delprune"), &everyone())
            .expect("warm 1")
            .len(),
        3
    );

    // Delete 1st doc -> creates `<uuid>.<op1>.del` on the still-live segment.
    {
        let mut w = idx_w.writer().expect("w2");
        w.replace(&"notes/segdoc-1".to_owned(), Vec::new())
            .expect("delete 1");
        w.commit(2).expect("commit 2");
    }
    assert_eq!(
        idx_r
            .search(&ask("delprune"), &everyone())
            .expect("warm 2")
            .len(),
        2
    );

    let list_del_files = |dir: &Path| -> Vec<String> {
        let mut out: Vec<String> = fs::read_dir(dir)
            .expect("read cache dir")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".del"))
            .collect();
        out.sort();
        out
    };
    let del_after_first = list_del_files(idx_r.cache_dir());
    assert_eq!(
        del_after_first.len(),
        1,
        "expected one active .del file cached on reader: {del_after_first:?}"
    );
    let first_del_name = del_after_first[0].clone();

    // Delete 2nd doc -> supersedes `<uuid>.<op1>.del` with `<uuid>.<op2>.del` while segment stays live.
    {
        let mut w = idx_w.writer().expect("w3");
        w.replace(&"notes/segdoc-2".to_owned(), Vec::new())
            .expect("delete 2");
        w.commit(3).expect("commit 3");
    }

    // Wait past grace and let the sibling (`idx_w`) win the PostgreSQL purge first!
    std::thread::sleep(Duration::from_millis(350));
    let _ = idx_w.purge_deleted_files().expect("sibling wins PG purge");

    // Without ANY foreground call on `idx_r`, its background `PurgeMaintenance` thread must
    // refresh generation and prune the superseded `<uuid>.<op1>.del` file from `idx_r`'s cache!
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while idx_r.cache_dir().join(&first_del_name).exists() {
        assert!(
            std::time::Instant::now() < deadline,
            "idle reader never pruned superseded `{first_del_name}` after sibling won DB purge"
        );
        std::thread::sleep(Duration::from_millis(50));
    }

    // The remaining live doc in that same segment must still be searchable on `idx_r`.
    let hits = idx_r
        .search(&ask("delprune"), &everyone())
        .expect("search after superseded del prune");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].doc, "notes/segdoc-3");
}

#[test]
fn unpinned_get_file_handle_refuses_remote_retire_with_idle_writer_held() {
    let env = HardeningEnv::start();
    let (schema, ctx_local) = env.provision_space("idx-idle-writer-retire");
    let cache = tempfile::tempdir().expect("cache");
    let idx = PgIndex::open(ctx_local.clone(), cache.path(), Duration::from_secs(5)).expect("open");

    {
        let mut w = idx.writer().expect("w1");
        w.replace(
            &"notes/secret".to_owned(),
            vec![samples::chunk(
                "notes/secret",
                0,
                "Secret",
                "must not leak after remote retire while idle writer is held",
                &["space"],
            )],
        )
        .expect("replace");
        w.commit(1).expect("commit");
    }
    assert_eq!(
        idx.search(&ask("leak"), &everyone()).expect("warm").len(),
        1
    );

    let cached_store = fs::read_dir(idx.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.') && n.ends_with(".store"))
        .expect("cached .store file");

    // Hold an idle writer session on `idx` (`writer_state.active == true`) while a completely
    // independent context retires the space in PostgreSQL.
    let _idle_writer = idx.writer().expect("hold idle writer");
    let ctx_remote = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        "idx-idle-writer-retire",
        schema,
        DEFAULT_ROTATE_HOURS,
    );
    PgSpaceAdmin::new(ctx_remote)
        .retire(RetiredMark {
            move_id: "mv-idle-writer".to_owned(),
            target_backend: "new-home".to_owned(),
            retired_at: "2026-11-30T17:50:00.000Z".to_owned(),
            completed: false,
        })
        .expect("remote retire succeeds while idle writer is held");

    // Direct unpinned `get_file_handle` on `idx.directory()` MUST fail immediately (never serving
    // a warm plaintext handle while `writer_state.active` is true).
    let open_res = idx.directory().get_file_handle(Path::new(&cached_store));
    assert!(
        open_res.is_err(),
        "unpinned get_file_handle must refuse remote retirement even with an idle writer held"
    );
    assert!(
        !idx.cache_dir().exists(),
        "retirement detected on unpinned get_file_handle must delete the local cache"
    );
}

#[test]
fn bare_show_retries_on_purged_old_generation_and_fails_corrupt_when_unchanged() {
    let env = HardeningEnv::start();
    let (schema, ctx_w) = env.provision_space("idx-bare-show-missing-seg");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let grace = Duration::from_millis(150);
    let idx_w = PgIndex::open_with_delete_grace(
        ctx_w.clone(),
        cache_w.path(),
        Duration::from_secs(5),
        grace,
    )
    .expect("idx_w");
    let docs = PgDocumentStore::new(ctx_w.clone());
    let alice = ReaderFilter::tokens(vec!["group:alice".to_owned()]).expect("alice");

    // Seed rev 1 (gen 2) with one Alice doc.
    {
        let mut doc = samples::document("notes/old", &["group:alice"], "old body", "trace-old");
        doc.space = "idx-bare-show-missing-seg".to_owned();
        doc.envelope.space = "idx-bare-show-missing-seg".to_owned();
        let rev = docs.put_document(doc, Expect::Absent).expect("put old").rev;
        let mut w = idx_w.writer().expect("w1");
        w.replace(
            &"notes/old".to_owned(),
            vec![samples::chunk(
                "notes/old",
                0,
                "Old",
                "old body",
                &["group:alice"],
            )],
        )
        .expect("replace");
        w.commit(rev).expect("commit 1");
    }

    // Bare context with NO registered cache root (exercises MemorySnapshotDirectory).
    let ctx_bare = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        "idx-bare-show-missing-seg",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    );

    // Part 1: Pause bare `show()` right after Tx 1 captured gen 2, replace the index via `clear()`
    // + new commit (gen 3), wait past grace, and purge gen 2's `.store` file from PostgreSQL.
    // Releasing bare `show()` must classify the missing `.store` as `NotFound`, see generation
    // moved (2 -> 3), retry cleanly, and return gen 3's exact counts (NEVER Corrupt!).
    let target_schema = schema.as_str().to_owned();
    let armed = Arc::new(AtomicBool::new(true));
    let paused = Arc::new(Barrier::new(2));
    let resumed = Arc::new(Barrier::new(2));

    let armed_h = Arc::clone(&armed);
    let paused_h = Arc::clone(&paused);
    let resumed_h = Arc::clone(&resumed);
    let _guard = ShowBeforeBareCountHookGuard;
    set_show_before_bare_count_hook(Some(Arc::new(move |s: &str, idx_gen: i64| {
        if s == target_schema && idx_gen == 2 && armed_h.swap(false, Ordering::SeqCst) {
            paused_h.wait();
            resumed_h.wait();
        }
    })));

    let ctx_t = ctx_bare.clone();
    let alice_t = alice.clone();
    let show_thread = std::thread::spawn(move || PgSpaceAdmin::new(ctx_t).show(&alice_t, true));

    paused.wait();
    // Record gen 2's `.store` filename before replacing it so we can assert it was actually
    // purged from PostgreSQL (whether by `PurgeMaintenance` or our explicit call).
    let old_store = fs::read_dir(idx_w.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.') && n.ends_with(".store"))
        .expect("gen-2 .store file");
    let lk = env
        .keyring
        .lookup_key("main", schema.as_str(), "idx-bare-show-missing-seg", 1)
        .expect("lookup key");
    let old_store_hex: String = lookup_value(&lk, LookupDomain::IndexFile, old_store.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    // Clear old segment and commit rev 2 (gen 3) with 2 Alice chunks.
    {
        let mut doc = samples::document("notes/new", &["group:alice"], "new body", "trace-new");
        doc.space = "idx-bare-show-missing-seg".to_owned();
        doc.envelope.space = "idx-bare-show-missing-seg".to_owned();
        let rev = docs.put_document(doc, Expect::Absent).expect("put new").rev;
        let mut w = idx_w.writer().expect("w2");
        w.clear().expect("clear old segment");
        w.replace(
            &"notes/new".to_owned(),
            vec![
                samples::chunk("notes/new", 0, "New 0", "new body zero", &["group:alice"]),
                samples::chunk("notes/new", 1, "New 1", "new body one", &["group:alice"]),
            ],
        )
        .expect("replace new");
        w.commit(rev).expect("commit 2");
    }
    std::thread::sleep(Duration::from_millis(250));
    let _ = idx_w
        .purge_deleted_files()
        .expect("purge superseded gen-2 segments");
    let remaining_old = env.run_superuser_sql(&format!(
        "SELECT count(*) FROM {s}.index_files WHERE name_lookup = decode('{old_store_hex}', 'hex')",
        s = schema.as_str()
    ));
    assert_eq!(
        remaining_old, "0",
        "gen-2 `.store` file must be purged from PostgreSQL before releasing bare show()"
    );

    resumed.wait();
    let retried = show_thread
        .join()
        .expect("show thread panicked")
        .expect("bare show must retry cleanly after legitimate generation advance + purge");
    assert_eq!(retried.index.applied, 2);
    assert_eq!(retried.index.chunks, 2);
    assert_eq!(retried.counts.chunks, 2);

    // Part 2: Delete gen 3's `.store` row directly in PostgreSQL WITHOUT advancing generation.
    // Bare `show()` must observe `NotFound`, confirm generation is unchanged, and return Corrupt
    // (NEVER Busy!).
    let live_store = fs::read_dir(idx_w.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.') && n.ends_with(".store") && n != &old_store)
        .expect("live gen-3 .store file");
    let store_hex: String = lookup_value(&lk, LookupDomain::IndexFile, live_store.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    env.run_superuser_sql(&format!(
        "DELETE FROM {s}.index_files WHERE name_lookup = decode('{store_hex}', 'hex')",
        s = schema.as_str()
    ));

    let corrupt_err = PgSpaceAdmin::new(ctx_bare).show(&alice, true);
    assert!(
        matches!(corrupt_err, Err(StoreError::Corrupt(_))),
        "missing segment at unchanged generation must return Corrupt (not Busy), got: {corrupt_err:?}"
    );

    // Part 3: Registered-cache publish-to-reopen unlink race (PgDirectory::get_file_handle line
    // `Ok(None)` right after `publish_staging_file`). Commit rev 3 (gen 4), pause a registered-
    // cache bare `show()` right after it publishes gen 4's `.store` file and BEFORE it reopens it,
    // advance to rev 4 (gen 5) and unlink the published gen-4 `.store` file from the shared cache
    // directory (simulating a concurrent purge unlink), then release: bare `show()` must record
    // `NotFound`, see generation moved (4 -> 5), retry cleanly, and return rev 4's exact counts!
    let reg_cache = tempfile::tempdir().expect("reg_cache");
    let ctx_reg = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        "idx-bare-show-missing-seg",
        schema.clone(),
        DEFAULT_ROTATE_HOURS,
    )
    .with_index_cache_root(reg_cache.path());

    // Restore clean index at rev 3 (gen 4) with 1 Alice doc.
    {
        let mut doc = samples::document("notes/r3", &["group:alice"], "r3 body", "trace-r3");
        doc.space = "idx-bare-show-missing-seg".to_owned();
        doc.envelope.space = "idx-bare-show-missing-seg".to_owned();
        let rev = docs.put_document(doc, Expect::Absent).expect("put r3").rev;
        let mut w = idx_w.writer().expect("w3");
        w.clear().expect("clear");
        w.replace(
            &"notes/r3".to_owned(),
            vec![samples::chunk(
                "notes/r3",
                0,
                "R3",
                "r3 body",
                &["group:alice"],
            )],
        )
        .expect("replace r3");
        w.commit(rev).expect("commit r3");
    }

    let reg_space_dir = reg_cache.path().join("main").join(schema.as_str());
    let target_schema_pub = schema.as_str().to_owned();
    let armed_pub = Arc::new(AtomicBool::new(true));
    let paused_pub = Arc::new(Barrier::new(2));
    let resumed_pub = Arc::new(Barrier::new(2));

    let armed_pub_h = Arc::clone(&armed_pub);
    let paused_pub_h = Arc::clone(&paused_pub);
    let resumed_pub_h = Arc::clone(&resumed_pub);
    let _pub_guard = AfterPublishBeforeReopenHookGuard;
    set_after_publish_before_reopen_hook(Some(Arc::new(move |s: &str, name: &str| {
        if s == target_schema_pub
            && name.ends_with(".store")
            && armed_pub_h.swap(false, Ordering::SeqCst)
        {
            paused_pub_h.wait();
            resumed_pub_h.wait();
        }
    })));

    let ctx_reg_t = ctx_reg.clone();
    let alice_reg_t = alice.clone();
    let reg_show_thread =
        std::thread::spawn(move || PgSpaceAdmin::new(ctx_reg_t).show(&alice_reg_t, true));

    paused_pub.wait();
    // Advance to rev 4 (gen 5) with 3 Alice chunks AND unlink the just-published gen-4 `.store`
    // file in `reg_space_dir` before `open_cached_handle` runs.
    for entry in fs::read_dir(&reg_space_dir)
        .expect("read reg_space_dir")
        .filter_map(Result::ok)
    {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|n| n.ends_with(".store"))
        {
            fs::remove_file(entry.path()).expect("unlink published .store to simulate purge");
        }
    }
    {
        let mut doc = samples::document("notes/r4", &["group:alice"], "r4 body", "trace-r4");
        doc.space = "idx-bare-show-missing-seg".to_owned();
        doc.envelope.space = "idx-bare-show-missing-seg".to_owned();
        let rev = docs.put_document(doc, Expect::Absent).expect("put r4").rev;
        let mut w = idx_w.writer().expect("w4");
        w.clear().expect("clear");
        w.replace(
            &"notes/r4".to_owned(),
            vec![
                samples::chunk("notes/r4", 0, "R4 0", "r4 zero", &["group:alice"]),
                samples::chunk("notes/r4", 1, "R4 1", "r4 one", &["group:alice"]),
                samples::chunk("notes/r4", 2, "R4 2", "r4 two", &["group:alice"]),
            ],
        )
        .expect("replace r4");
        w.commit(rev).expect("commit r4");
    }
    resumed_pub.wait();

    let reg_retried = reg_show_thread
        .join()
        .expect("reg show thread panicked")
        .expect("registered-cache bare show must retry cleanly after publish-to-reopen unlink");
    assert_eq!(reg_retried.index.applied, 4);
    assert_eq!(reg_retried.index.chunks, 3);
    assert_eq!(reg_retried.counts.chunks, 3);
}

#[test]
fn in_flight_writer_segments_survive_cache_prune_before_commit() {
    let env = HardeningEnv::start();
    let (schema, ctx) = env.provision_space("idx-inflight-prune");
    let cache = tempfile::tempdir().expect("cache");
    let grace = Duration::from_millis(120);
    let idx = Arc::new(
        PgIndex::open_with_delete_grace(ctx, cache.path(), Duration::from_secs(5), grace)
            .expect("idx"),
    );

    // Phase A: pause right after `.store` has been published into `idx.cache_dir()`, BEFORE
    // `atomic_write("meta.json")` starts (`atomic_cache` is still at generation 1).
    let target_schema_pub = schema.as_str().to_owned();
    let armed_pub = Arc::new(AtomicBool::new(true));
    let (pub_paused_tx, pub_paused_rx) = mpsc::channel();
    let (pub_resumed_tx, pub_resumed_rx) = mpsc::channel();
    let pub_resumed_rx = Arc::new(Mutex::new(pub_resumed_rx));

    let armed_pub_h = Arc::clone(&armed_pub);
    let pub_resumed_h = Arc::clone(&pub_resumed_rx);
    let _pub_guard = AfterWritePublishHookGuard;
    set_after_write_publish_hook(Some(Arc::new(move |s: &str, name: &str| {
        if s == target_schema_pub
            && name.ends_with(".store")
            && armed_pub_h.swap(false, Ordering::SeqCst)
        {
            let _ = pub_paused_tx.send(());
            let _ = pub_resumed_h
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .recv_timeout(Duration::from_secs(15));
        }
    })));

    // Phase B: pause inside `atomic_write("meta.json")` AFTER `writer_state.pending_managed` has
    // been taken (now `None`) and BEFORE `commit_atomic_cas_and_cache` updates `atomic_cache`,
    // pinning `writer_state.uploaded_in_session` protection independently of `pending_managed`.
    let target_schema_cas = schema.as_str().to_owned();
    let armed_cas = Arc::new(AtomicBool::new(true));
    let (cas_paused_tx, cas_paused_rx) = mpsc::channel();
    let (cas_resumed_tx, cas_resumed_rx) = mpsc::channel();
    let cas_resumed_rx = Arc::new(Mutex::new(cas_resumed_rx));

    let armed_cas_h = Arc::clone(&armed_cas);
    let cas_resumed_h = Arc::clone(&cas_resumed_rx);
    let _cas_guard = BeforeAtomicCasCommitHookGuard;
    set_before_atomic_cas_commit_hook(Some(Arc::new(move |s: &str, name: &str| {
        if s == target_schema_cas
            && name == "meta.json"
            && armed_cas_h.swap(false, Ordering::SeqCst)
        {
            let _ = cas_paused_tx.send(());
            let _ = cas_resumed_h
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .recv_timeout(Duration::from_secs(15));
        }
    })));

    let idx_w = Arc::clone(&idx);
    let writer_thread = std::thread::spawn(move || {
        let mut w = idx_w.writer().expect("w1");
        w.replace(
            &"notes/inflight".to_owned(),
            vec![samples::chunk(
                "notes/inflight",
                0,
                "InFlight",
                "in flight segment must survive prune before meta commit",
                &["space"],
            )],
        )
        .expect("replace");
        w.commit(1).expect("commit 1");
    });

    let pub_hit = pub_paused_rx.recv_timeout(Duration::from_secs(15));
    let inflight_store = fs::read_dir(idx.cache_dir())
        .expect("read cache dir")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.') && n.ends_with(".store"));

    // Phase A check: wait past `delete_grace` and trigger both `generation()` and
    // `purge_deleted_files()` while the writer is paused right after publishing `.store`.
    std::thread::sleep(Duration::from_millis(220));
    let gen_a = idx.generation();
    let purge_a = idx.purge_deleted_files();
    let survived_phase_a = inflight_store
        .as_deref()
        .is_some_and(|name| idx.cache_dir().join(name).exists());
    let _ = pub_resumed_tx.send(());

    // Phase B check: wait for `atomic_write("meta.json")` after `pending_managed` was drained,
    // sleep past `delete_grace` again, and run prune checks while ONLY `uploaded_in_session`
    // protects the segment.
    let cas_hit = cas_paused_rx.recv_timeout(Duration::from_secs(15));
    std::thread::sleep(Duration::from_millis(220));
    let gen_b = idx.generation();
    let purge_b = idx.purge_deleted_files();
    let survived_phase_b = inflight_store
        .as_deref()
        .is_some_and(|name| idx.cache_dir().join(name).exists());
    let _ = cas_resumed_tx.send(());

    writer_thread.join().expect("writer thread panicked");

    pub_hit.expect("timed out waiting for Phase A after-write-publish hook");
    cas_hit.expect("timed out waiting for Phase B before-atomic-cas-commit hook");
    let inflight_store =
        inflight_store.expect("in-flight .store file published before meta.json commit");
    gen_a.expect("sync generation during Phase A");
    purge_a.expect("purge deleted files during Phase A");
    gen_b.expect("sync generation during Phase B");
    purge_b.expect("purge deleted files during Phase B");
    assert!(
        survived_phase_a,
        "in-flight writer segment `{inflight_store}` was pruned from local cache right after publish"
    );
    assert!(
        survived_phase_b,
        "in-flight writer segment `{inflight_store}` was pruned after pending_managed was taken (uploaded_in_session window)"
    );

    // After commit completes, the committed `.store` file must still be cached and searchable.
    assert!(
        idx.cache_dir().join(&inflight_store).exists(),
        "committed gen-2 `{inflight_store}` missing from local cache after commit"
    );
    assert_eq!(
        idx.search(&ask("inflight"), &everyone())
            .expect("search committed")
            .len(),
        1
    );

    // Superseding gen 2 and waiting past grace must still prune the old `.store` file while
    // keeping gen 3's `.store` file.
    {
        let mut w = idx.writer().expect("w2");
        w.clear().expect("clear");
        w.replace(
            &"notes/after".to_owned(),
            vec![samples::chunk(
                "notes/after",
                0,
                "After",
                "replacement segment survives while old segment prunes",
                &["space"],
            )],
        )
        .expect("replace after");
        w.commit(2).expect("commit 2");
    }
    std::thread::sleep(Duration::from_millis(220));
    let _ = idx.purge_deleted_files().expect("purge superseded segment");
    assert!(
        !idx.cache_dir().join(&inflight_store).exists(),
        "superseded `{inflight_store}` must still be pruned once replaced and past grace"
    );
    let new_store = fs::read_dir(idx.cache_dir())
        .expect("read cache dir after replace")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| !n.starts_with('.') && n.ends_with(".store"));
    assert!(
        new_store.is_some(),
        "live gen-3 .store file must remain cached after superseded gen-2 prune"
    );
}

#[test]
fn stale_generation_sync_never_prunes_newer_committed_segments() {
    let env = HardeningEnv::start();
    let (schema, ctx) = env.provision_space("idx-stale-sync-prune");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");
    let grace = Duration::from_millis(120);

    let idx_a = Arc::new(
        PgIndex::open_with_delete_grace(ctx.clone(), cache_a.path(), Duration::from_secs(5), grace)
            .expect("idx_a"),
    );
    let idx_b = PgIndex::open_with_delete_grace(ctx, cache_b.path(), Duration::from_secs(5), grace)
        .expect("idx_b");

    // Install the hook BEFORE `idx_b` commits gen 2 and scope it strictly to `idx_a`'s cache
    // directory so neither `idx_b` nor an early `idx_a` maintenance tick can bypass or steal it.
    let target_schema = schema.as_str().to_owned();
    let target_cache_dir = idx_a.cache_dir().to_path_buf();
    let armed = Arc::new(AtomicBool::new(true));
    let (paused_tx, paused_rx) = mpsc::channel();
    let (resumed_tx, resumed_rx) = mpsc::channel();
    let (done_tx, done_rx) = mpsc::channel();
    let resumed_rx = Arc::new(Mutex::new(resumed_rx));

    let armed_h = Arc::clone(&armed);
    let resumed_h = Arc::clone(&resumed_rx);
    let _hook_guard = AfterAtomicLoadHookGuard;
    set_after_atomic_load_hook(Some(Arc::new(
        move |s: &str, cache_dir: &Path, loaded_gen: i64| {
            if s == target_schema
                && cache_dir == target_cache_dir
                && loaded_gen == 2
                && armed_h.swap(false, Ordering::SeqCst)
            {
                let _ = paused_tx.send(());
                let _ = resumed_h
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .recv_timeout(Duration::from_secs(15));
                let done_tx_c = done_tx.clone();
                Some(Box::new(move || {
                    let _ = done_tx_c.send(());
                }))
            } else {
                None
            }
        },
    )));

    // Advance remote generation 1 -> 2 on `idx_b` so `idx_a` takes the DB-load path for gen 2.
    {
        let mut w = idx_b.writer().expect("wb");
        w.replace(
            &"notes/gen2".to_owned(),
            vec![samples::chunk(
                "notes/gen2",
                0,
                "Gen2",
                "remote gen2 payload",
                &["space"],
            )],
        )
        .expect("replace gen2");
        w.commit(1).expect("commit gen2");
    }

    let idx_a_bg = Arc::clone(&idx_a);
    let sync_thread = std::thread::spawn(move || idx_a_bg.generation());

    let paused_res = paused_rx.recv_timeout(Duration::from_secs(15));
    assert!(
        paused_res.is_ok(),
        "timed out waiting for idx_a to pause after loading gen 2"
    );

    let list_stores = |dir: &Path| -> HashSet<String> {
        fs::read_dir(dir)
            .expect("read cache_a")
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| !n.starts_with('.') && n.ends_with(".store"))
            .collect()
    };

    // While the paused `idx_a` sync holds the stale gen-2 snapshot, commit gen 3 locally on
    // `idx_a`. Capture `.store` names right after `idx_a.writer()` returns (because
    // `refresh_for_writer` may have fetched gen 2's `.store` into `cache_a`), then identify
    // gen 3's `.store` as the single new file added by `w.commit(2)`.
    let added_stores: Vec<String> = {
        let mut w = idx_a.writer().expect("wa");
        let stores_before_commit = list_stores(idx_a.cache_dir());
        w.clear().expect("clear");
        w.replace(
            &"notes/gen3".to_owned(),
            vec![samples::chunk(
                "notes/gen3",
                0,
                "Gen3",
                "newer gen3 payload must survive stale sync",
                &["space"],
            )],
        )
        .expect("replace gen3");
        w.commit(2).expect("commit gen3");
        let stores_after_commit = list_stores(idx_a.cache_dir());
        stores_after_commit
            .difference(&stores_before_commit)
            .cloned()
            .collect()
    };

    // Wait past `delete_grace`, then release the paused gen-2 sync and wait until its
    // `sync_generation_snapshot` (including `maybe_prune_local_cache`) has completed.
    std::thread::sleep(Duration::from_millis(220));
    let _ = resumed_tx.send(());
    let done_res = done_rx.recv_timeout(Duration::from_secs(15));
    sync_thread
        .join()
        .expect("sync thread panicked")
        .expect("sync succeeded");
    done_res.expect("timed out waiting for paused stale gen-2 sync to finish pruning");

    assert_eq!(
        added_stores.len(),
        1,
        "expected exactly one new gen-3 .store file added by commit, got: {added_stores:?}"
    );
    let gen3_store = &added_stores[0];
    assert!(
        idx_a.cache_dir().join(gen3_store).exists(),
        "stale gen-2 sync pruned live gen-3 segment `{gen3_store}` from local cache"
    );
}
