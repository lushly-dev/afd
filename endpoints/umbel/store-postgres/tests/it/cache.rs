//! PostgreSQL lexical index cache, deferred deletion, compare-and-set, sealing tamper,
//! mid-rotation multi-chunk reads, retired/unregistered schema cache cleanup, and prefix-walk
//! timing verification (phase 6 specification, section 4.8; D139, D232, #3309).

use std::fs;
use std::io::Write;
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Barrier};
use std::time::{Duration, Instant};

use tantivy::directory::error::OpenReadError;
use tantivy::directory::{Directory, TerminatingWrite};
use umbel_store::admin::{FreezeMark, KeyAdmin, RetiredMark, StoreAdmin};
use umbel_store::conformance::samples;
use umbel_store::{
    DocumentStore, Expect, IndexChunk, IndexFilters, IndexQuery, ReaderFilter, SearchIndex,
    StoreError,
};
use umbel_store_embedded::{StoreOptions, TantivyIndex};
use umbel_store_postgres::{
    DEFAULT_ROTATE_HOURS, INDEX_CHUNK_BYTES, Keyring, KeyringBackend, LookupDomain,
    PgDocumentStore, PgIndex, PgSpaceAdmin, PgSpaceContext, PostgresKeyring, SchemaName,
    TestKeyService, TxAccess, TxMode, begin_read_tx, begin_write_tx,
    cleanup_unregistered_index_caches_from_db, lookup_value, migrate_keyring, migrate_meta,
    migrate_space, set_upload_after_chunk_hook,
};
use umbel_testkit_pg::{PgCluster, PgClusterOptions};

use crate::support::open_runtime_and_admin;

struct TestEnv {
    content_cluster: PgCluster,
    _keyring_cluster: PgCluster,
    content_pool: umbel_store_postgres::PgPool,
    content_admin: umbel_store_postgres::PgAdminConnection,
    keyring: Arc<Keyring>,
}

impl TestEnv {
    fn start() -> Self {
        Self::start_inner(false)
    }

    fn start_durable() -> Self {
        Self::start_inner(true)
    }

    fn start_inner(durable: bool) -> Self {
        let [content_cluster, keyring_cluster] = PgCluster::start_many_with([
            PgClusterOptions::new().with_durable(durable),
            PgClusterOptions::new().with_durable(durable),
        ])
        .expect("start PostgreSQL clusters");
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
        let schema = SchemaName::for_space(&[0x55u8; 32], space_id);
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

    fn register_space_in_meta(&self, space_id: &str, schema: &SchemaName) {
        let lookup = lookup_value(
            &self
                .keyring
                .lookup_key("main", schema.as_str(), space_id, 1)
                .expect("lk"),
            LookupDomain::Space,
            space_id.as_bytes(),
        );
        let s = schema.as_str().to_owned();
        let inner = self.content_pool.inner().clone();
        self.content_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                tx.execute(
                    "INSERT INTO umbel_meta.spaces \
                     (space_lookup, schema_name, epoch, created_at, updated_at) \
                     VALUES ($1, $2, 1, 1000, 1000) \
                     ON CONFLICT (schema_name) DO NOTHING",
                    &[&lookup, &s],
                )
                .await
                .unwrap();
                tx.commit().await.unwrap();
                Ok(())
            })
            .expect("register space in umbel_meta.spaces");
    }

    fn run_superuser_sql(&self, sql: &str) {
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

fn index_commit(index: &dyn SearchIndex, docs: Vec<(&str, Vec<IndexChunk>)>, rev: u64) {
    let mut w = index.writer().expect("writer");
    for (doc, chunks) in docs {
        w.replace(&doc.to_owned(), chunks).expect("replace");
    }
    w.commit(rev).expect("commit");
}

#[test]
fn cross_instance_generation_reload_multi_chunk_and_cache_permissions() {
    let env = TestEnv::start();
    let (schema, ctx) = env.provision_space("idx-reload");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");

    let idx_a = PgIndex::open(ctx.clone(), cache_a.path(), Duration::from_secs(5)).expect("idx_a");
    let idx_b = PgIndex::open(ctx.clone(), cache_b.path(), Duration::from_secs(5)).expect("idx_b");

    // Verify mode 0700 on local cache directories (Unix).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for dir in [idx_a.cache_dir(), idx_b.cache_dir()] {
            let mode = fs::metadata(dir).expect("stat").permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "cache dir {} must be 0700", dir.display());
        }
    }

    let gen0 = idx_a.generation().expect("gen0");
    assert!(gen0 >= 1);
    assert!(
        idx_b
            .search(&ask("aurora"), &everyone())
            .expect("empty search")
            .is_empty()
    );

    // Instance A commits doc 1 -> generation advances; Instance B sees it immediately on its next
    // search and populates its separate local cache.
    index_commit(
        &idx_a,
        vec![(
            "notes/first",
            vec![samples::chunk(
                "notes/first",
                0,
                "First",
                "aurora borealis telemetry",
                &["space"],
            )],
        )],
        1,
    );
    let gen1 = idx_a.generation().expect("gen1");
    assert!(gen1 > gen0);

    let hits_b = idx_b.search(&ask("aurora"), &everyone()).expect("search b");
    assert_eq!(hits_b.len(), 1);
    assert_eq!(hits_b[0].doc, "notes/first");
    assert_eq!(idx_b.applied().expect("applied b"), 1);

    // Instance B's cache now holds cached segment files with mode 0600.
    let cached_entries: Vec<_> = fs::read_dir(idx_b.cache_dir())
        .expect("read cache_b")
        .filter_map(Result::ok)
        .collect();
    assert!(
        !cached_entries.is_empty(),
        "cache_b should hold fetched segment files"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for entry in &cached_entries {
            let mode = entry.metadata().expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "cached segment file must be 0600");
        }
    }

    // Instance B now writes a large multi-chunk (> 1 MiB) segment with diverse incompressible-ish
    // vocabulary so tantivy writes at least one segment file spanning >= 2 sealed 1 MiB chunks.
    let mut big_chunks = Vec::new();
    for i in 0..80u32 {
        let mut body = String::with_capacity(28_000);
        for j in 0..1600u32 {
            // Deterministic varied tokens so LZ4 docstore + inverted index exceeds 1 MiB.
            let v = (i.wrapping_mul(1_000_003) ^ j.wrapping_mul(2_654_435_761))
                .wrapping_add(i * 31 + j);
            body.push_str(&format!("tk{v:08x} "));
        }
        if i == 79 {
            body.push_str("multichunkneedle");
        }
        big_chunks.push(samples::chunk(
            "notes/large",
            i,
            &format!("Large chunk {i}"),
            &body,
            &["space"],
        ));
    }
    index_commit(&idx_b, vec![("notes/large", big_chunks)], 2);

    // Confirm PostgreSQL actually stored at least one multi-chunk (> 1 MiB) segment file.
    let max_chunks: i32 = {
        let inner = env.content_pool.inner().clone();
        let s = schema.as_str().to_owned();
        env.content_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let max_c: i32 = tx
                    .query_one(
                        &format!(
                            "SELECT COALESCE(pg_catalog.max(chunk_count), 0) FROM {s}.index_files"
                        ),
                        &[],
                    )
                    .await
                    .unwrap()
                    .get(0);
                tx.commit().await.unwrap();
                Ok(max_c)
            })
            .expect("query max chunk_count")
    };
    assert!(
        max_chunks >= 2,
        "expected at least one segment file spanning >= 2 1-MiB chunks, got {max_chunks}"
    );

    // Instance A (which had never seen generation 2) reloads and reads the multi-chunk segment!
    let hits_a = idx_a
        .search(&ask("multichunkneedle"), &everyone())
        .expect("search a multi-chunk");
    assert_eq!(hits_a.len(), 1);
    assert_eq!(hits_a[0].doc, "notes/large");
    assert_eq!(hits_a[0].ordinal, 79);
    assert_eq!(idx_a.applied().expect("applied a"), 2);
}

#[test]
fn writer_lock_contention_cas_conflict_and_freeze_refusal() {
    let env = TestEnv::start();
    let (schema, ctx) = env.provision_space("idx-cas");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");

    let idx_a =
        PgIndex::open(ctx.clone(), cache_a.path(), Duration::from_millis(250)).expect("idx_a");
    let idx_b =
        PgIndex::open(ctx.clone(), cache_b.path(), Duration::from_millis(250)).expect("idx_b");

    // 1. Dedicated-connection INDEX_WRITER_LOCK contention -> Busy after lock_timeout_ms.
    let mut writer_a = idx_a.writer().expect("writer_a acquires lock");
    let err = idx_b.writer().err().expect("writer_b must contend");
    assert!(
        matches!(err, StoreError::Busy),
        "expected Busy under INDEX_WRITER_LOCK contention, got {err:?}"
    );
    writer_a.abort();
    drop(writer_a);

    // Once writer_a drops, writer_b acquires cleanly.
    let mut writer_b = idx_b.writer().expect("writer_b acquires after abort");
    writer_b
        .replace(
            &"doc/1".to_owned(),
            vec![samples::chunk(
                "doc/1",
                0,
                "One",
                "alpha content",
                &["space"],
            )],
        )
        .expect("replace");
    writer_b.commit(1).expect("commit");

    // 2. Compare-and-set on index_meta.generation: if generation moves behind a writer's back,
    //    atomic_write fails with Busy without overwriting index_atomic!
    let dir_a = idx_a.directory().clone();
    let gen_before = dir_a.sync_generation().expect("sync dir_a");
    let meta_before = dir_a
        .atomic_read(Path::new("meta.json"))
        .expect("read meta");
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_meta SET generation = generation + 1 WHERE id = 1",
        s = schema.as_str()
    ));
    let cas_err = dir_a.atomic_write(Path::new("meta.json"), br#"{"segments":[]}"#);
    assert!(
        cas_err.is_err(),
        "stale generation CAS must refuse atomic_write"
    );
    assert!(
        matches!(cas_err.unwrap_err().kind(), std::io::ErrorKind::WouldBlock),
        "CAS mismatch must map to WouldBlock / Busy"
    );
    let gen_after = dir_a.sync_generation().expect("resync after CAS conflict");
    assert_eq!(gen_after, gen_before + 1);
    let meta_after = dir_a
        .atomic_read(Path::new("meta.json"))
        .expect("meta intact");
    assert_eq!(
        meta_after, meta_before,
        "CAS conflict must leave index_atomic untouched"
    );

    // 3. Frozen space refuses index writes with Frozen, while reads continue working.
    let admin = PgSpaceAdmin::new(ctx.clone()).with_index(Arc::new(idx_a));
    admin
        .freeze(FreezeMark {
            move_id: "mv-idx-freeze".to_owned(),
            target_backend: "other".to_owned(),
            frozen_at: "2026-11-30T12:00:00.000Z".to_owned(),
        })
        .expect("freeze");
    assert!(matches!(idx_b.writer().err(), Some(StoreError::Frozen)));
    assert_eq!(
        idx_b
            .search(&ask("alpha"), &everyone())
            .expect("read while frozen")
            .len(),
        1
    );
    admin.thaw().expect("thaw");
    index_commit(
        &idx_b,
        vec![(
            "doc/2",
            vec![samples::chunk(
                "doc/2",
                0,
                "Two",
                "beta content",
                &["space"],
            )],
        )],
        2,
    );
}

#[test]
fn deferred_deletion_allows_grace_reads_and_purges_after_expiry() {
    let env = TestEnv::start();
    let (schema, ctx) = env.provision_space("idx-defer");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");
    let cache_c = tempfile::tempdir().expect("cache_c");

    let grace = Duration::from_millis(300);
    let idx_a =
        PgIndex::open_with_delete_grace(ctx.clone(), cache_a.path(), Duration::from_secs(5), grace)
            .expect("idx_a");
    let idx_b =
        PgIndex::open_with_delete_grace(ctx.clone(), cache_b.path(), Duration::from_secs(5), grace)
            .expect("idx_b");

    // Write a 1.1 MiB segment file (2 chunks) directly via PgDirectory.
    let payload: Vec<u8> = (0..(INDEX_CHUNK_BYTES + 4096))
        .map(|i| u8::try_from(i % 251).unwrap())
        .collect();

    // The grace window runs on PostgreSQL's clock from the delete, and either instance's idle
    // purge thread may purge as soon as it closes. A slow runner can start B's fetch after that
    // (#3901), so each attempt records the time just before its delete, which is no later than
    // the delete's own timestamp. A purge or a miss is a failure only when the call returned
    // inside the window, since PostgreSQL reads its clock somewhere within the call; a miss that
    // returned after the window proves nothing, and the attempt is repeated with a new segment.
    // `pg_clock_ms` truncates to whole milliseconds, so the window can close up to 1 ms early.
    let window = grace.saturating_sub(Duration::from_millis(1));
    let mut seg_name = None;
    for attempt in 0..5 {
        let name = format!("deferred-seg-{attempt}.dat");
        let seg_path = Path::new(&name);
        {
            let mut w = idx_a.directory().open_write(seg_path).expect("open_write");
            w.write_all(&payload).expect("write");
            w.terminate().expect("terminate");
        }
        assert!(
            idx_a
                .directory()
                .exists(seg_path)
                .expect("exists before delete")
        );

        // Mark deleted: `exists` becomes false immediately, yet `index_files` + `index_chunks`
        // stay intact so Instance B (cold cache, holding prior generation) can still fetch it!
        let before_delete = Instant::now();
        idx_a.directory().delete(seg_path).expect("delete");
        assert!(
            !idx_a
                .directory()
                .exists(seg_path)
                .expect("exists after delete")
        );
        let purged = idx_a.purge_deleted_files().expect("early purge");
        if before_delete.elapsed() < window {
            assert_eq!(purged, 0, "must not purge before grace window expires");
        }

        let fetched = idx_b.directory().get_file_handle(seg_path);
        let fetch_returned = before_delete.elapsed();
        match fetched {
            Ok(fh_b) => {
                let got_b = fh_b.read_bytes(0..payload.len()).expect("read bytes");
                assert_eq!(got_b.as_slice(), payload.as_slice());
                seg_name = Some(name);
                break;
            }
            Err(OpenReadError::FileDoesNotExist(_)) if fetch_returned >= window => {
                // B's own cache prune can unlink the fetched file before PostgreSQL purges the
                // row, so drain the missed segment now; the next attempt's early purge must
                // count only its own.
                std::thread::sleep(grace);
                idx_a
                    .purge_deleted_files()
                    .expect("purge the missed attempt's segment");
            }
            Err(error) => panic!(
                "remote reader fetches deferred-deleted file within grace window \
                 (returned {fetch_returned:?} after the delete): {error:?}"
            ),
        }
    }
    let seg_name = seg_name.expect("no attempt fetched the segment before its grace window closed");

    // After grace window expires, the background idle purge maintenance thread purges the expired
    // segment automatically with ZERO new commits and ZERO manual `purge_deleted_files()` calls,
    // cascading `index_chunks` to zero and removing local cache files on both instances.
    let deadline = Instant::now() + grace + Duration::from_secs(3);
    loop {
        let remaining_chunks: i64 = {
            let inner = env.content_pool.inner().clone();
            let s = schema.as_str().to_owned();
            env.content_pool
                .runtime()
                .block_on(async move {
                    let mut client = inner.get().await.unwrap();
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                    let c: i64 = tx
                        .query_one(
                            &format!("SELECT pg_catalog.count(*) FROM {s}.index_chunks"),
                            &[],
                        )
                        .await
                        .unwrap()
                        .get(0);
                    tx.commit().await.unwrap();
                    Ok(c)
                })
                .expect("count chunks")
        };
        if remaining_chunks == 0
            && !idx_a.cache_dir().join(&seg_name).exists()
            && !idx_b.cache_dir().join(&seg_name).exists()
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "idle maintenance purge did not finish in time (remaining_chunks={remaining_chunks}, a_cached={}, b_cached={})",
            idx_a.cache_dir().join(&seg_name).exists(),
            idx_b.cache_dir().join(&seg_name).exists(),
        );
        // Zero foreground calls on either idx_a or idx_b: both instances must purge/prune purely
        // from their background maintenance threads.
        std::thread::sleep(Duration::from_millis(40));
    }

    // Real end-to-end search on reader B while writer A commits a clear/replacement that GC
    // soft-deletes old segments: reader B still searches cleanly and catches up on next search.
    index_commit(
        &idx_a,
        vec![(
            "gc/doc1",
            vec![samples::chunk(
                "gc/doc1",
                0,
                "First",
                "ephemeralcomet signal",
                &["space"],
            )],
        )],
        1,
    );
    assert_eq!(
        idx_b
            .search(&ask("ephemeralcomet"), &everyone())
            .expect("b reads gen 1")
            .len(),
        1
    );
    {
        let mut w = idx_a.writer().expect("writer clear");
        w.clear().expect("clear");
        w.replace(
            &"gc/doc2".to_owned(),
            vec![samples::chunk(
                "gc/doc2",
                0,
                "Second",
                "replacementstar signal",
                &["space"],
            )],
        )
        .expect("replace");
        w.commit(2).expect("commit gen 2");
    }
    let hits_after = idx_b
        .search(&ask("replacementstar"), &everyone())
        .expect("b searches after remote GC");
    assert_eq!(hits_after.len(), 1);
    assert_eq!(hits_after[0].doc, "gc/doc2");

    // Fail-closed purge on tampered `deleted_at`: forging an expired plaintext `deleted_at` on a
    // live segment without updating its sealed mirror must fail purge with `Corrupt` and preserve
    // the live segment and its chunks.
    let live_path = Path::new("protected-live.dat");
    {
        let mut w = idx_a.directory().open_write(live_path).expect("open live");
        w.write_all(b"precious live segment bytes").expect("write");
        w.terminate().expect("terminate");
    }
    let s = schema.as_str();
    let lk1 = env
        .keyring
        .lookup_key("main", s, "idx-defer", 1)
        .expect("lk1");
    let live_hex = umbel_store_postgres::encode_hex(&lookup_value(
        &lk1,
        LookupDomain::IndexFile,
        b"protected-live.dat",
    ));
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_files SET deleted_at = 1 \
         WHERE name_lookup = decode('{live_hex}', 'hex')"
    ));
    assert!(
        matches!(idx_a.purge_deleted_files(), Err(StoreError::Corrupt(_))),
        "purge must fail closed when plaintext deleted_at disagrees with sealed mirror"
    );
    let still_there: i64 = {
        let inner = env.content_pool.inner().clone();
        let s_owned = s.to_owned();
        let lookup = lookup_value(&lk1, LookupDomain::IndexFile, b"protected-live.dat");
        env.content_pool
            .runtime()
            .block_on(async move {
                let mut client = inner.get().await.unwrap();
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, false).await?;
                let c: i64 = tx
                    .query_one(
                        &format!(
                            "SELECT pg_catalog.count(*) FROM {s_owned}.index_chunks \
                             WHERE name_lookup = $1"
                        ),
                        &[&lookup],
                    )
                    .await
                    .unwrap()
                    .get(0);
                tx.commit().await.unwrap();
                Ok(c)
            })
            .expect("count live chunks")
    };
    assert_eq!(
        still_there, 1,
        "failed-verification purge must not delete live segment chunks"
    );
    // Restore clean deleted_at so drop/maintenance doesn't see tampered row.
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_files SET deleted_at = NULL \
         WHERE name_lookup = decode('{live_hex}', 'hex')"
    ));

    // A fresh cold reader after purge gets FileDoesNotExist for the legitimately purged segment.
    let idx_c = PgIndex::open_with_delete_grace(ctx, cache_c.path(), Duration::from_secs(5), grace)
        .expect("idx_c");
    assert!(matches!(
        idx_c.directory().get_file_handle(Path::new(&seg_name)),
        Err(OpenReadError::FileDoesNotExist(_))
    ));
}

#[test]
fn cache_sealing_verification_rejects_tamper_without_writing_cache() {
    let env = TestEnv::start();
    let (schema, ctx) = env.provision_space("idx-tamper");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let cache_r1 = tempfile::tempdir().expect("cache_r1");
    let cache_r2 = tempfile::tempdir().expect("cache_r2");
    let cache_r3 = tempfile::tempdir().expect("cache_r3");

    let idx_w = PgIndex::open(ctx.clone(), cache_w.path(), Duration::from_secs(5)).expect("idx_w");
    let seg_a = Path::new("tamper-a.dat");
    let seg_b = Path::new("tamper-b.dat");
    let seg_c = Path::new("tamper-c.dat");
    for seg in [seg_a, seg_b, seg_c] {
        let mut w = idx_w.directory().open_write(seg).expect("open_write");
        w.write_all(&vec![0xABu8; INDEX_CHUNK_BYTES + 128])
            .expect("write");
        w.terminate().expect("terminate");
    }

    let s = schema.as_str();
    let lk1 = env
        .keyring
        .lookup_key("main", s, "idx-tamper", 1)
        .expect("lk1");
    let hex_a = umbel_store_postgres::encode_hex(&lookup_value(
        &lk1,
        LookupDomain::IndexFile,
        b"tamper-a.dat",
    ));
    let hex_b = umbel_store_postgres::encode_hex(&lookup_value(
        &lk1,
        LookupDomain::IndexFile,
        b"tamper-b.dat",
    ));
    let hex_c = umbel_store_postgres::encode_hex(&lookup_value(
        &lk1,
        LookupDomain::IndexFile,
        b"tamper-c.dat",
    ));

    // Vector 1: flip a ciphertext byte in `index_chunks.sealed_bytes`.
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_chunks \
         SET sealed_bytes = pg_catalog.set_byte(sealed_bytes, 10, \
             (pg_catalog.get_byte(sealed_bytes, 10) OPERATOR(pg_catalog.#) 255)) \
         WHERE name_lookup = decode('{hex_a}', 'hex') AND chunk_index = 1"
    ));
    let idx_r1 = PgIndex::open(ctx.clone(), cache_r1.path(), Duration::from_secs(5)).expect("r1");
    assert!(idx_r1.directory().get_file_handle(seg_a).is_err());
    assert!(
        !idx_r1.cache_dir().join("tamper-a.dat").exists(),
        "tampered chunk must never write to local cache"
    );

    // Vector 2: tamper `index_files.size_bytes` (breaks IndexFileMirror).
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_files SET size_bytes = size_bytes + 1 \
         WHERE name_lookup = decode('{hex_b}', 'hex')"
    ));
    let idx_r2 = PgIndex::open(ctx.clone(), cache_r2.path(), Duration::from_secs(5)).expect("r2");
    assert!(idx_r2.directory().get_file_handle(seg_b).is_err());
    assert!(
        !idx_r2.cache_dir().join("tamper-b.dat").exists(),
        "mirror mismatch must never write to local cache"
    );

    // Vector 3: drop chunk 1 from `index_chunks` (chunk-count mismatch).
    env.run_superuser_sql(&format!(
        "DELETE FROM {s}.index_chunks \
         WHERE name_lookup = decode('{hex_c}', 'hex') AND chunk_index = 1"
    ));
    let idx_r3 = PgIndex::open(ctx.clone(), cache_r3.path(), Duration::from_secs(5)).expect("r3");
    assert!(idx_r3.directory().get_file_handle(seg_c).is_err());
    assert!(
        !idx_r3.cache_dir().join("tamper-c.dat").exists(),
        "truncated chunks must never write to local cache"
    );

    // Vector 4: tamper `index_chunks.epoch` so it disagrees with parent `index_files.epoch`.
    let seg_d = Path::new("tamper-d.dat");
    {
        let mut w = idx_w.directory().open_write(seg_d).expect("open_write d");
        w.write_all(b"epoch-checked chunk payload").expect("write");
        w.terminate().expect("terminate");
    }
    let hex_d = umbel_store_postgres::encode_hex(&lookup_value(
        &lk1,
        LookupDomain::IndexFile,
        b"tamper-d.dat",
    ));
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_chunks SET epoch = 99 \
         WHERE name_lookup = decode('{hex_d}', 'hex') AND chunk_index = 0"
    ));
    let cache_r4 = tempfile::tempdir().expect("cache_r4");
    let idx_r4 = PgIndex::open(ctx.clone(), cache_r4.path(), Duration::from_secs(5)).expect("r4");
    assert!(idx_r4.directory().get_file_handle(seg_d).is_err());
    assert!(
        !idx_r4.cache_dir().join("tamper-d.dat").exists(),
        "chunk epoch mismatch must never write to local cache"
    );

    // `PgSpaceAdmin::check()` catches all tampered index rows in `store.index` with the embedded
    // rebuild advice (without crowding out `store.seals`).
    let admin = PgSpaceAdmin::new(ctx.clone());
    let report = admin.check().expect("check");
    assert!(
        !report.healthy(),
        "admin.check() must fail on tampered index rows: {:?}",
        report.findings
    );
    let idx_finding = report
        .findings
        .iter()
        .find(|f| f.id == "store.index")
        .expect("store.index finding present");
    assert_eq!(
        idx_finding.suggestion.as_deref(),
        Some("The index is derived data: run knowledge-index rebuild=true.")
    );

    // Vector 5: deleting `meta.json` while `index_meta.generation > 0` must fail closed with
    // `Corrupt` on open rather than silently replacing the index with an empty one.
    let meta_hex = umbel_store_postgres::encode_hex(&lookup_value(
        &lk1,
        LookupDomain::IndexFile,
        b"meta.json",
    ));
    env.run_superuser_sql(&format!(
        "DELETE FROM {s}.index_atomic WHERE name_lookup = decode('{meta_hex}', 'hex')"
    ));
    let cache_r5 = tempfile::tempdir().expect("cache_r5");
    assert!(
        matches!(
            PgIndex::open(ctx, cache_r5.path(), Duration::from_secs(5)),
            Err(StoreError::Corrupt(_))
        ),
        "missing meta.json at positive generation must return Corrupt"
    );
}

#[test]
fn mid_rotation_multi_chunk_index_reads_and_epoch_destruction() {
    let env = TestEnv::start();
    let (_schema, ctx) = env.provision_space("idx-rotate");
    let cache_w = tempfile::tempdir().expect("cache_w");
    let idx_w = PgIndex::open(ctx.clone(), cache_w.path(), Duration::from_secs(5)).expect("idx_w");

    // Index enough distinct content to produce a multi-chunk segment on epoch 1.
    let mut chunks = Vec::new();
    for i in 0..80u32 {
        let mut body = String::with_capacity(28_000);
        for j in 0..1600u32 {
            let v = (i.wrapping_mul(999_983) ^ j.wrapping_mul(1_664_525)).wrapping_add(i + j);
            body.push_str(&format!("rk{v:08x} "));
        }
        if i == 42 {
            body.push_str("rotationsentinel");
        }
        chunks.push(samples::chunk(
            "rot/big",
            i,
            &format!("Rotate {i}"),
            &body,
            &["space"],
        ));
    }
    index_commit(&idx_w, vec![("rot/big", chunks)], 1);

    let key_admin = ctx.key_admin();
    key_admin.begin_epoch_now().expect("begin epoch 2");

    // Step through rotation 2 rows at a time so multi-chunk index_files are split across epoch 1
    // and epoch 2 between steps; a fresh cold-cache reader must search cleanly after EVERY step.
    let mut steps = 0u32;
    loop {
        let res = key_admin.rotate_step(2).expect("rotate_step(2)");
        steps += 1;
        assert!(res.rotated_rows <= 2);

        let cold_cache = tempfile::tempdir().expect("cold_cache");
        let cold = PgIndex::open(ctx.clone(), cold_cache.path(), Duration::from_secs(5))
            .expect("open cold mid-rotation");
        let hits = cold
            .search(&ask("rotationsentinel"), &everyone())
            .expect("search cold mid-rotation");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].doc, "rot/big");
        assert_eq!(hits[0].ordinal, 42);

        if res.completed {
            break;
        }
        assert!(steps < 100, "rotation must converge");
    }
    assert!(
        steps >= 3,
        "multi-chunk index rotation should take multiple bounded batches"
    );

    // Once rotation completes, epoch 1 has zero references and destroys cleanly.
    key_admin
        .destroy_epoch(1)
        .expect("destroy epoch 1 after index rotation");

    // Fresh cold reader works purely on epoch 2 after epoch 1 is destroyed.
    let post_cache = tempfile::tempdir().expect("post_cache");
    let post = PgIndex::open(ctx, post_cache.path(), Duration::from_secs(5)).expect("post");
    let hits = post
        .search(&ask("rotationsentinel"), &everyone())
        .expect("search after destroy_epoch(1)");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].doc, "rot/big");
}

#[test]
fn retired_space_and_unregistered_schema_cache_cleanup() {
    let env = TestEnv::start();
    let (schema_a, ctx_a) = env.provision_space("idx-retire-a");
    let (schema_b, ctx_b) = env.provision_space("idx-active-b");
    env.register_space_in_meta("idx-retire-a", &schema_a);
    env.register_space_in_meta("idx-active-b", &schema_b);

    let cache_root = tempfile::tempdir().expect("cache_root");
    let remote_cache_root = tempfile::tempdir().expect("remote_cache_root");

    let ctx_a = ctx_a.with_index_cache_root(cache_root.path());
    let ctx_b = ctx_b.with_index_cache_root(cache_root.path());

    let idx_a = Arc::new(
        PgIndex::open(ctx_a.clone(), cache_root.path(), Duration::from_secs(5)).expect("idx_a"),
    );
    let ctx_a_remote = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        "idx-retire-a",
        schema_a.clone(),
        DEFAULT_ROTATE_HOURS,
    )
    .with_index_cache_root(remote_cache_root.path());
    let idx_a_remote = PgIndex::open(
        ctx_a_remote,
        remote_cache_root.path(),
        Duration::from_secs(5),
    )
    .expect("idx_a_remote");
    let writer_cache_root = tempfile::tempdir().expect("writer_cache_root");
    let ctx_a_writer = PgSpaceContext::new(
        env.content_pool.clone(),
        Arc::clone(&env.keyring),
        "main",
        "idx-retire-a",
        schema_a.clone(),
        DEFAULT_ROTATE_HOURS,
    )
    .with_index_cache_root(writer_cache_root.path());
    let idx_a_writer = PgIndex::open(
        ctx_a_writer,
        writer_cache_root.path(),
        Duration::from_secs(5),
    )
    .expect("idx_a_writer");
    let idx_b =
        PgIndex::open(ctx_b.clone(), cache_root.path(), Duration::from_secs(5)).expect("idx_b");

    index_commit(
        &*idx_a,
        vec![(
            "a/doc",
            vec![samples::chunk("a/doc", 0, "A", "retiring text", &["space"])],
        )],
        1,
    );
    index_commit(
        &idx_b,
        vec![(
            "b/doc",
            vec![samples::chunk(
                "b/doc",
                0,
                "B",
                "surviving text",
                &["space"],
            )],
        )],
        1,
    );
    // Warm remote handle's cache before retirement.
    assert_eq!(
        idx_a_remote
            .search(&ask("retiring"), &everyone())
            .expect("warm remote")
            .len(),
        1
    );
    assert!(idx_a.cache_dir().exists());
    assert!(idx_a_remote.cache_dir().exists());
    assert!(idx_b.cache_dir().exists());

    // Plant a stale unregistered schema cache directory alongside active `schema_b`.
    let unregistered_dir = cache_root
        .path()
        .join("main")
        .join("us_aaaaaaaaaaaaaaaaaaaaaaaaaa");
    fs::create_dir_all(&unregistered_dir).expect("create unregistered dir");
    fs::write(unregistered_dir.join("stale.store"), b"leftover").expect("write stale");

    // Identify an actual warm cached `.store` filename on `idx_a_remote` before retirement.
    let warm_remote_file = fs::read_dir(idx_a_remote.cache_dir())
        .expect("read remote cache")
        .filter_map(Result::ok)
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| n.ends_with(".store"))
        .expect("warm remote cache holds a .store file");

    // Retire space A using a bare `PgSpaceAdmin::new(ctx_a)` (no `with_index` attached!): every
    // cache root registered via `PgIndex::open` on `ctx_a` must still be removed before completion.
    let admin_a = PgSpaceAdmin::new(ctx_a);
    admin_a
        .retire(RetiredMark {
            move_id: "mv-retire-idx".to_owned(),
            target_backend: "new-home".to_owned(),
            retired_at: "2026-11-30T13:00:00.000Z".to_owned(),
            completed: false,
        })
        .expect("retire space A");
    assert!(
        !idx_a.cache_dir().exists(),
        "retired space's local cache must be deleted immediately by bare PgSpaceAdmin"
    );

    // Very first post-retirement call on the independent warm remote handle is a direct
    // `get_file_handle` of an actual warm `.store` file: it must fail with Retired and remove
    // the remote local cache directory.
    assert!(
        idx_a_remote
            .directory()
            .get_file_handle(Path::new(&warm_remote_file))
            .is_err(),
        "direct warm get_file_handle must fail immediately after remote retirement"
    );
    assert!(
        !idx_a_remote.cache_dir().exists(),
        "direct warm get_file_handle observing remote retirement must delete its local cache"
    );
    assert!(matches!(
        idx_a_remote.search(&ask("retiring"), &everyone()),
        Err(StoreError::Retired { .. })
    ));
    assert!(idx_a_writer.cache_dir().exists());
    assert!(matches!(
        idx_a_writer.writer(),
        Err(StoreError::Retired { .. })
    ));
    assert!(
        !idx_a_writer.cache_dir().exists(),
        "writer-only handle observing Retired must delete its local cache"
    );

    // Plant a leftover directory for retired `schema_a` (simulating a machine that was offline
    // during retirement) AND an unregistered sibling directory, then open active registered space
    // B: startup cleanup inside `PgIndex::open` must remove BOTH automatically!
    fs::create_dir_all(idx_a.cache_dir()).expect("replant retired dir");
    fs::write(idx_a.cache_dir().join("old.store"), b"stale").expect("write old");

    let idx_b_reopen = PgIndex::open(ctx_b.clone(), cache_root.path(), Duration::from_secs(5))
        .expect("reopen registered space B triggers startup cleanup");
    assert!(
        !unregistered_dir.exists(),
        "PgIndex::open must remove unregistered sibling caches automatically"
    );
    assert!(
        !idx_a.cache_dir().exists(),
        "PgIndex::open must remove retired sibling caches automatically"
    );
    assert!(
        idx_b.cache_dir().exists(),
        "active registered space's cache must be preserved"
    );
    // Also verify the explicit startup helper remains idempotent when nothing is left.
    let removed =
        cleanup_unregistered_index_caches_from_db(cache_root.path(), "main", &env.content_pool)
            .expect("idempotent startup cache cleanup");
    assert!(removed.is_empty());
    assert_eq!(
        idx_b_reopen
            .search(&ask("surviving"), &everyone())
            .expect("b survives")
            .len(),
        1
    );
}

#[test]
fn orphan_reconciliation_remote_check_bare_show_and_epoch_switch_upload() {
    let env = TestEnv::start();
    let (schema, ctx) = env.provision_space("idx-hardening");
    let cache_a = tempfile::tempdir().expect("cache_a");
    let cache_b = tempfile::tempdir().expect("cache_b");

    let grace = Duration::from_millis(120);
    let idx_a =
        PgIndex::open_with_delete_grace(ctx.clone(), cache_a.path(), Duration::from_secs(5), grace)
            .expect("idx_a");
    // Step 4 reads `race-upload.dat` through `idx_b`, a segment that is never committed to
    // `meta.json`. `idx_b`'s purge thread prunes every local file outside `meta.json` once it is
    // `delete_grace` old, so with the short grace a cold read that stalled that long between
    // publishing the file to `cache_b` and reopening it lost the file (#4637). Nothing here
    // depends on `idx_b` pruning, so it keeps the default grace (600 s) for the whole test.
    let idx_b = PgIndex::open(ctx.clone(), cache_b.path(), Duration::from_secs(5)).expect("idx_b");

    // 1. Instance A commits gen 1; Instance B commits gen 2 while Instance A is already open.
    //    `idx_a.check()` must refresh its ManagedDirectory and validate remote segments too!
    index_commit(
        &idx_a,
        vec![(
            "doc/1",
            vec![samples::chunk(
                "doc/1",
                0,
                "One",
                "alpha signal",
                &["space"],
            )],
        )],
        1,
    );
    index_commit(
        &idx_b,
        vec![(
            "doc/2",
            vec![samples::chunk(
                "doc/2",
                0,
                "Two",
                "beta hidden signal",
                &["principal:human:idp/ada"],
            )],
        )],
        2,
    );
    let chk = idx_a.check().expect("idx_a.check after remote commit");
    assert!(chk.damaged.is_empty(), "damaged: {:?}", chk.damaged);

    // 2. Bare `PgSpaceAdmin::new(ctx).show()` (without `with_index`) must report exact segment
    //    count, exact total chunks, AND exact reader-filtered `counts.chunks` for token-filtered
    //    readers (1 visible `space` doc vs 1 hidden `ada` doc).
    let info = idx_a.info().expect("info");
    let bare_admin = PgSpaceAdmin::new(ctx.clone());
    let bare_deriv = bare_admin
        .show(&ReaderFilter::derivation(), true)
        .expect("bare admin derivation show");
    assert_eq!(bare_deriv.index.segments, info.segments);
    assert_eq!(bare_deriv.index.chunks, info.chunks);
    assert_eq!(
        bare_deriv.totals.as_ref().expect("totals").chunks,
        info.chunks
    );
    assert_eq!(bare_deriv.index.chunks, 2);

    let bare_filtered = bare_admin
        .show(&everyone(), true)
        .expect("bare admin filtered show");
    assert_eq!(bare_filtered.counts.chunks, 1);
    assert_eq!(bare_filtered.totals.as_ref().expect("totals").chunks, 2);
    assert_eq!(bare_filtered.index.chunks, 2);

    // 3. Simulate an uncommitted crash orphan segment (uploaded to `index_files` + `index_chunks`
    //    without committing `meta.json` or `.managed.json`), plus a writer session that aborts.
    //    Unpublished uploads must NOT inflate `info().bytes` or `show().index.bytes`, and
    //    acquiring `INDEX_WRITER_LOCK` on the next writer must soft-delete the orphan!
    let bytes_before_orphan = idx_a.info().expect("info before orphan").bytes;
    let show_bytes_before_orphan = bare_admin
        .show(&ReaderFilter::derivation(), false)
        .expect("show before orphan")
        .index
        .bytes;
    assert_eq!(bytes_before_orphan, show_bytes_before_orphan);
    let orphan_name = "deadbeef000000000000000000000000.store";
    {
        let mut w = idx_a
            .directory()
            .open_write(Path::new(orphan_name))
            .expect("upload orphan");
        w.write_all(b"abandoned crash segment")
            .expect("write orphan");
        w.terminate().expect("terminate orphan");
    }
    assert!(
        idx_a
            .directory()
            .exists(Path::new(orphan_name))
            .expect("orphan live before next writer")
    );
    assert_eq!(
        idx_a.info().expect("info with unpublished orphan").bytes,
        bytes_before_orphan,
        "unpublished orphan upload must not inflate PgIndex::info().bytes"
    );
    assert_eq!(
        bare_admin
            .show(&ReaderFilter::derivation(), false)
            .expect("show with unpublished orphan")
            .index
            .bytes,
        show_bytes_before_orphan,
        "unpublished orphan upload must not inflate StoreAdmin::show().index.bytes"
    );
    // Aborted session still runs on_acquire reconciliation before aborting.
    {
        let mut w = idx_b.writer().expect("idx_b writer for abort");
        w.replace(
            &"doc/aborted".to_owned(),
            vec![samples::chunk(
                "doc/aborted",
                0,
                "Aborted",
                "never committed text",
                &["space"],
            )],
        )
        .expect("stage");
        w.abort();
    }
    assert!(
        !idx_a
            .directory()
            .exists(Path::new(orphan_name))
            .expect("orphan must be soft-deleted on next writer lock acquire")
    );

    // 4. Deterministic upload overlap proof: pause `upload_segment_from_file` right after chunk 0
    //    is inserted (while its write tx is open and uncommitted), run both `begin_epoch_now()`
    //    and `PgDocumentStore::put_document()` to completion, then release the upload so it
    //    finishes, takes `head FOR SHARE`, commits, and is readable across the epoch switch.
    let docs = PgDocumentStore::new(ctx.clone());
    let key_admin = ctx.key_admin();
    let payload: Vec<u8> = vec![0x3Cu8; INDEX_CHUNK_BYTES * 2 + 512];
    let dir_bg = idx_a.directory().clone();
    let entered = Arc::new(Barrier::new(2));
    let release = Arc::new(Barrier::new(2));
    let entered_h = Arc::clone(&entered);
    let release_h = Arc::clone(&release);
    set_upload_after_chunk_hook(Some(Arc::new(move |name: &str, chunk_idx: u32| {
        if name == "race-upload.dat" && chunk_idx == 0 {
            entered_h.wait();
            release_h.wait();
        }
    })));
    let upload_thread = std::thread::spawn(move || {
        let mut w = dir_bg
            .open_write(Path::new("race-upload.dat"))
            .expect("open race-upload");
        w.write_all(&payload).expect("write race-upload");
        w.terminate().expect("terminate race-upload");
    });
    // Wait until the upload tx has inserted chunk 0 and is open/uncommitted.
    entered.wait();
    // Prove neither epoch switch nor document put blocks on the in-flight multi-chunk upload.
    key_admin
        .begin_epoch_now()
        .expect("concurrent epoch switch");
    let mut concurrent_doc = samples::document(
        "concurrent/doc",
        &["space"],
        "no busy lock",
        "trace-concurrent",
    );
    concurrent_doc.space = "idx-hardening".to_owned();
    concurrent_doc.envelope.space = "idx-hardening".to_owned();
    docs.put_document(concurrent_doc, Expect::Absent)
        .expect("document put must not fail with Busy during segment upload");
    release.wait();
    upload_thread.join().expect("upload thread completes");
    set_upload_after_chunk_hook(None);
    let fh = idx_b
        .directory()
        .get_file_handle(Path::new("race-upload.dat"))
        .expect("uploaded segment readable across epoch switch");
    assert_eq!(fh.len(), INDEX_CHUNK_BYTES * 2 + 512);

    // 5. Already-open `idx_a.check()` catches a tampered segment committed remotely by `idx_b`
    //    after `idx_a`'s previous check (regression for stale `ManagedDirectory` validating zero
    //    files from remote commits).
    index_commit(
        &idx_b,
        vec![(
            "doc/3",
            vec![samples::chunk(
                "doc/3",
                0,
                "Three",
                "gamma remote segment",
                &["space"],
            )],
        )],
        3,
    );
    let managed_bytes = idx_b
        .directory()
        .atomic_read(Path::new(".managed.json"))
        .expect("read .managed.json");
    let managed_files: Vec<String> =
        serde_json::from_slice(&managed_bytes).expect("parse .managed.json");
    let remote_only_file = managed_files
        .iter()
        .find(|f| f.ends_with(".store") && !idx_a.cache_dir().join(f).exists())
        .expect("at least one remote .store file uncached on idx_a")
        .clone();
    let s = schema.as_str();
    let lk2 = env
        .keyring
        .lookup_key("main", s, "idx-hardening", 2)
        .expect("lk2");
    let remote_hex = umbel_store_postgres::encode_hex(&lookup_value(
        &lk2,
        LookupDomain::IndexFile,
        remote_only_file.as_bytes(),
    ));
    env.run_superuser_sql(&format!(
        "UPDATE {s}.index_chunks \
         SET sealed_bytes = pg_catalog.set_byte(sealed_bytes, 10, \
             (pg_catalog.get_byte(sealed_bytes, 10) OPERATOR(pg_catalog.#) 255)) \
         WHERE name_lookup = decode('{remote_hex}', 'hex') AND chunk_index = 0"
    ));
    let check_after_tamper = idx_a.check();
    assert!(
        check_after_tamper.is_err()
            || !check_after_tamper
                .as_ref()
                .map(|c| c.damaged.is_empty())
                .unwrap_or(false),
        "already-open idx_a.check() must catch tampered remote segment `{remote_only_file}`: {check_after_tamper:?}"
    );
}

/// Phase 6 step 4d prefix-timing measurement (section 4.8 follow-up, D232 / #3298):
/// measures `prefix_terms_visited()` and cold/warm median+p95 query latency on BOTH real backends
/// (`umbel_store_embedded::TantivyIndex` over `MmapDirectory` and `PgIndex` over PostgreSQL +
/// local cache) across:
/// 1. The exact phase-5 hosted-exit corpus (`spaces/alpha/handbook/{ada,bo,eng,everyone}.md` from
///    `first-party/tests/it/exit_hosted/mod.rs`) with `body:roll*` as `bo`, before and after
///    adding 500 -> 2,000 -> 10,000 hidden `rollaa...` terms owned by `ada`; and
/// 2. A 1,000-doc eval-scale corpus (`space` + `group:restricted` + `principal:human:idp/*`) with
///    `body:plat*` as `bo`, before and after adding 500 -> 2,000 -> 10,000 hidden `plataa...`
///    terms owned by `ada`.
#[test]
fn prefix_timing_and_hidden_term_invariance_measurement() {
    let env = TestEnv::start_durable();
    let (_schema, ctx) = env.provision_space("idx-prefix-timing");
    let cache_pg = tempfile::tempdir().expect("cache_pg");
    let emb_dir = tempfile::tempdir().expect("emb_dir");

    let pg = PgIndex::open(ctx.clone(), cache_pg.path(), Duration::from_secs(5)).expect("pg index");
    let embedded = TantivyIndex::open(emb_dir.path(), "idx-prefix-timing", StoreOptions::default())
        .expect("embedded mmap TantivyIndex");

    let bo = ReaderFilter::tokens(vec![
        "space".to_owned(),
        "principal:human:idp/bo".to_owned(),
    ])
    .expect("bo");

    // Phase 1: Pure 4-document hosted-exit alpha handbook corpus ALONE (zero synthetic docs),
    // verbatim from `first-party/tests/it/exit_hosted/mod.rs:16-55`.
    let exit_docs: Vec<(String, Vec<IndexChunk>)> = vec![
        (
            "spaces/alpha/handbook/ada.md".to_owned(),
            vec![samples::chunk(
                "spaces/alpha/handbook/ada.md",
                0,
                "Ada rollout",
                "The rollout runbook for the canary fleet, ada's alone.",
                &["principal:human:idp/ada"],
            )],
        ),
        (
            "spaces/alpha/handbook/bo.md".to_owned(),
            vec![samples::chunk(
                "spaces/alpha/handbook/bo.md",
                0,
                "Bo rollout",
                "The rollout checklist for the staging fleet, bo's alone.",
                &["principal:human:idp/bo"],
            )],
        ),
        (
            "spaces/alpha/handbook/eng.md".to_owned(),
            vec![samples::chunk(
                "spaces/alpha/handbook/eng.md",
                0,
                "Engineering rollout",
                "The rollout calendar the engineering group keeps.",
                &["group:eng"],
            )],
        ),
        (
            "spaces/alpha/handbook/everyone.md".to_owned(),
            vec![samples::chunk(
                "spaces/alpha/handbook/everyone.md",
                0,
                "Shared rollout",
                "The rollout glossary anyone may read.",
                &["space"],
            )],
        ),
    ];
    let commit_both = |docs: Vec<(String, Vec<IndexChunk>)>, rev: u64| {
        let mut wp = pg.writer().expect("pg writer");
        let mut we = embedded.writer().expect("emb writer");
        for (id, chunks) in docs {
            wp.replace(&id, chunks.clone()).expect("pg replace");
            we.replace(&id, chunks).expect("emb replace");
        }
        wp.commit(rev).expect("pg commit");
        we.commit(rev).expect("emb commit");
    };
    commit_both(exit_docs, 1);

    let measure = |label: &str, query_str: &str| -> (u64, u64) {
        let q = ask(query_str);
        // Cold-vocab measurement on fresh handles (disk cache warm, vocab cache cold).
        let fresh_pg =
            PgIndex::open(ctx.clone(), cache_pg.path(), Duration::from_secs(5)).expect("fresh pg");
        let t_cold_pg = Instant::now();
        let cold_hits_pg = fresh_pg.search(&q, &bo).expect("pg cold search");
        let pg_cold_us = t_cold_pg.elapsed().as_micros();
        assert!(!cold_hits_pg.is_empty());

        let fresh_emb =
            TantivyIndex::open(emb_dir.path(), "idx-prefix-timing", StoreOptions::default())
                .expect("fresh emb");
        let t_cold_emb = Instant::now();
        let cold_hits_emb = fresh_emb.search(&q, &bo).expect("emb cold search");
        let emb_cold_us = t_cold_emb.elapsed().as_micros();
        assert_eq!(cold_hits_pg.len(), cold_hits_emb.len());

        // Warm once on persistent handles, then time 25 runs.
        let _ = pg.search(&q, &bo).expect("pg warm");
        let _ = embedded.search(&q, &bo).expect("emb warm");

        pg.reset_prefix_terms_visited();
        embedded.reset_prefix_terms_visited();

        let mut pg_us = Vec::with_capacity(25);
        let mut emb_us = Vec::with_capacity(25);
        for _ in 0..25 {
            let t0 = Instant::now();
            let hits_p = pg.search(&q, &bo).expect("pg search");
            pg_us.push(t0.elapsed().as_micros());
            assert!(!hits_p.is_empty());

            let t1 = Instant::now();
            let hits_e = embedded.search(&q, &bo).expect("emb search");
            emb_us.push(t1.elapsed().as_micros());
            assert_eq!(hits_p.len(), hits_e.len());
        }
        pg_us.sort_unstable();
        emb_us.sort_unstable();
        let pg_visited = pg.prefix_terms_visited();
        let emb_visited = embedded.prefix_terms_visited();
        println!(
            "[prefix-timing] {label} ({query_str}): pg_visited={pg_visited} emb_visited={emb_visited} \
             pg_cold_us={pg_cold_us} emb_cold_us={emb_cold_us} pg_med_us={} pg_p95_us={} emb_med_us={} emb_p95_us={}",
            pg_us[12], pg_us[23], emb_us[12], emb_us[23]
        );
        (pg_visited, emb_visited)
    };

    let (base_exit_pg, base_exit_emb) = measure("pure-exit-4doc hidden=0", "body:roll*");
    assert_eq!(base_exit_pg, base_exit_emb);

    // Add 500, 2,000, and 10,000 hidden `rollaa...` terms owned by `ada` to the pure 4-doc
    // hosted-exit corpus first.
    let mut rev = 1u64;
    let mut added_exit = 0usize;
    for target in [500usize, 2_000, 10_000] {
        rev += 1;
        let delta = target - added_exit;
        let mut hidden_docs = Vec::new();
        for batch_idx in 0..delta.div_ceil(250) {
            let start = added_exit + batch_idx * 250;
            let end = (start + 250).min(target);
            let body: String = (start..end)
                .map(|n| format!("rollaa{n:06}"))
                .collect::<Vec<_>>()
                .join(" ");
            let id = format!("hidden/exit-ada-{rev}-{batch_idx}");
            hidden_docs.push((
                id.clone(),
                vec![samples::chunk(
                    &id,
                    0,
                    "Hidden",
                    &body,
                    &["principal:human:idp/ada"],
                )],
            ));
        }
        commit_both(hidden_docs, rev);
        added_exit = target;
        let (pg_r, emb_r) = measure(&format!("pure-exit-4doc hidden={target}"), "body:roll*");
        assert_eq!(pg_r, base_exit_pg);
        assert_eq!(emb_r, base_exit_emb);
    }

    // Phase 2: Augment with 1,000 eval-scale documents and measure `body:plat*` across 0 -> 10,000
    // hidden colliding `plataa...` terms owned by `ada`.
    rev += 1;
    let mut eval_docs = Vec::with_capacity(1_000);
    for i in 0..1_000u32 {
        let access: &[&str] = if i < 750 {
            &["space"]
        } else if i < 950 {
            &["principal:human:idp/bo"]
        } else if i < 975 {
            &["group:eng"]
        } else {
            &["principal:human:idp/ada"]
        };
        let body = format!(
            "platform rollout runbook {i} canary staging monitoring glossary calendar \
             rollback latency saturation security rotation plat{:03}",
            i % 40
        );
        let id = format!("eval/doc-{i:04}");
        eval_docs.push((
            id.clone(),
            vec![samples::chunk(&id, 0, &format!("Doc {i}"), &body, access)],
        ));
    }
    commit_both(eval_docs, rev);
    let (base_plat_pg, base_plat_emb) = measure("augmented-1000 hidden=0", "body:plat*");
    assert_eq!(base_plat_pg, base_plat_emb);

    let mut added_eval = 0usize;
    for target in [500usize, 2_000, 10_000] {
        rev += 1;
        let delta = target - added_eval;
        let mut hidden_docs = Vec::new();
        for batch_idx in 0..delta.div_ceil(250) {
            let start = added_eval + batch_idx * 250;
            let end = (start + 250).min(target);
            let body: String = (start..end)
                .map(|n| format!("plataa{n:06}"))
                .collect::<Vec<_>>()
                .join(" ");
            let id = format!("hidden/eval-ada-{rev}-{batch_idx}");
            hidden_docs.push((
                id.clone(),
                vec![samples::chunk(
                    &id,
                    0,
                    "Hidden",
                    &body,
                    &["principal:human:idp/ada"],
                )],
            ));
        }
        commit_both(hidden_docs, rev);
        added_eval = target;
        let (pg_p, emb_p) = measure(&format!("augmented-1000 hidden={target}"), "body:plat*");
        assert_eq!(pg_p, base_plat_pg);
        assert_eq!(emb_p, base_plat_emb);
    }
}
