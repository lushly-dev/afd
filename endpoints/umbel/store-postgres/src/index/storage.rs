//! PostgreSQL SQL transaction helpers for [`super::PgDirectory`]: reading `index_meta`,
//! loading `index_atomic`, streaming 1 MiB sealed chunks in `index_files` + `index_chunks` via
//! PostgreSQL portals, compare-and-set atomic commits, orphan reconciliation, deferred deletion
//! using PostgreSQL server time, and fail-closed expired-file purges.

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::sync::Arc;

use umbel_store::{Rev, StoreError};

use crate::connect::PgDedicatedConnection;
use crate::error::{map_pg_error, map_pool_error};
use crate::index::codec::{
    INDEX_ATOMIC_SELECT, INDEX_CHUNK_BYTES, INDEX_FILES_SELECT, OpenedFileRow,
    expected_chunk_count, open_index_chunk, open_index_file_row, seal_index_atomic_row,
    seal_index_chunk, seal_index_file_header, validate_atomic_manifest_rows,
};
pub(crate) use crate::index::storage_gc::{
    mark_deleted, purge_deleted_files, reconcile_uncommitted_segments, soft_delete_names_on_conn,
};
use crate::schema::SchemaName;
use crate::seal::{DataKey, LookupDomain};
use crate::space::{
    EpochKeyMap, MAX_EPOCH_RETRIES, PgSpaceContext, all_epoch_lookups, rev_to_i64, sorted_epochs,
};
use crate::tx::{HeadRow, TxAccess, TxMode, begin_read_tx, begin_write_tx, check_readable_head};

pub(crate) type AtomicSnapshot = (i64, HashMap<String, Vec<u8>>);

/// Callback type for [`set_upload_after_chunk_hook`].
#[cfg(feature = "testkit")]
pub type UploadAfterChunkHook = Arc<dyn Fn(&str, u32) + Send + Sync>;

#[cfg(feature = "testkit")]
static UPLOAD_AFTER_CHUNK_HOOK: std::sync::Mutex<Option<UploadAfterChunkHook>> =
    std::sync::Mutex::new(None);

/// Testkit hook invoked inside `upload_segment_from_file` right after inserting `chunk_idx` while
/// the write transaction is open and before `SELECT ... FROM head FOR SHARE` (used by overlap
/// tests to prove document writes and epoch switches do not block on multi-chunk uploads).
#[cfg(feature = "testkit")]
pub fn set_upload_after_chunk_hook(hook: Option<UploadAfterChunkHook>) {
    *UPLOAD_AFTER_CHUNK_HOOK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = hook;
}

#[cfg(feature = "testkit")]
fn fire_upload_after_chunk_hook(name: &str, chunk_idx: u32) {
    let hook = UPLOAD_AFTER_CHUNK_HOOK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    if let Some(f) = hook {
        f(name, chunk_idx);
    }
}

/// Read PostgreSQL's server wall clock in epoch milliseconds inside `tx`, eliminating host clock
/// skew from deferred-deletion grace periods and timestamps (phase 6 specification, section 4.8).
pub(crate) async fn pg_clock_ms(tx: &tokio_postgres::Transaction<'_>) -> Result<i64, StoreError> {
    let row = tx
        .query_one(
            "SELECT pg_catalog.floor(\
                 pg_catalog.date_part('epoch', pg_catalog.clock_timestamp()) \
                 OPERATOR(pg_catalog.*) 1000.0\
             )::bigint",
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(row.get(0))
}

pub(crate) fn read_head_and_generation(ctx: &PgSpaceContext) -> Result<(HeadRow, i64), StoreError> {
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let ctx_c = ctx.clone();
    ctx.pool.runtime().block_on(async move {
        let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
        let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
        let head = ctx_c.check_readable_head_auth(&tx).await?;
        let s = schema.as_str();
        let row = tx
            .query_opt(
                &format!("SELECT generation FROM {s}.index_meta WHERE id OPERATOR(pg_catalog.=) 1"),
                &[],
            )
            .await
            .map_err(|e| map_pg_error(&e))?
            .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.index_meta row")))?;
        let gen_i64: i64 = row.get(0);
        if gen_i64 < 0 {
            return Err(StoreError::Corrupt(format!(
                "negative index_meta.generation {gen_i64}"
            )));
        }
        tx.commit().await.map_err(|e| map_pg_error(&e))?;
        Ok((head, gen_i64))
    })
}

pub(crate) fn load_atomic_snapshot(
    ctx: &PgSpaceContext,
    hint_head: &HeadRow,
) -> Result<AtomicSnapshot, StoreError> {
    let mut keys = ctx.preload_epochs(&hint_head.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint_head.live_epochs);
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<AtomicSnapshot, Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
                let head = ctx_c.check_readable_head_auth(&tx).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                let s = schema_c.as_str();
                let meta_row = tx
                    .query_opt(
                        &format!(
                            "SELECT generation, applied_rev FROM {s}.index_meta \
                             WHERE id OPERATOR(pg_catalog.=) 1"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .ok_or_else(|| StoreError::Corrupt(format!("missing {s}.index_meta row")))?;
                let gen_i64: i64 = meta_row.get(0);
                let applied_i64: i64 = meta_row.get(1);

                let rows = tx
                    .query(
                        &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                let manifests =
                    validate_atomic_manifest_rows(gen_i64, applied_i64, &rows, &space_c, &keys_c)?;
                Ok(Ok((gen_i64, manifests.files)))
            })?;

        match outcome {
            Ok(pair) => return Ok(pair),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

enum FetchOutput {
    Staging(File),
    Memory(Vec<u8>),
}

impl FetchOutput {
    fn write_chunk(&mut self, name: &str, bytes: &[u8]) -> Result<(), StoreError> {
        match self {
            Self::Staging(f) => f
                .write_all(bytes)
                .map_err(|e| StoreError::Io(format!("write staging `{name}`: {e}"))),
            Self::Memory(buf) => {
                buf.extend_from_slice(bytes);
                Ok(())
            }
        }
    }

    fn finish(self, name: &str) -> Result<Option<Vec<u8>>, StoreError> {
        match self {
            Self::Staging(mut f) => {
                f.flush()
                    .and_then(|()| f.sync_all())
                    .map_err(|e| StoreError::Io(format!("sync staging `{name}`: {e}")))?;
                Ok(None)
            }
            Self::Memory(buf) => Ok(Some(buf)),
        }
    }
}

struct FetchResult {
    size_bytes: u64,
    bytes: Option<Vec<u8>>,
}

/// Stream, verify and decrypt a segment file from PostgreSQL one 1 MiB chunk at a time via a
/// server-side portal directly into `staging_file`, checking split-epoch header agreement,
/// per-chunk `epoch` matching its verified parent header, contiguous `0..chunk_count` indices,
/// AEAD tags and exact decrypted byte total before returning `Ok(Some(size_bytes))`.
///
/// Memory stays O(1 MiB) regardless of segment size, and callers only publish `staging_file` after
/// this function returns `Ok(Some(_))`.
pub(crate) fn fetch_segment_to_staging(
    ctx: &PgSpaceContext,
    name: &str,
    staging_file: &mut File,
) -> Result<Option<u64>, StoreError> {
    let mut make_output = || -> Result<FetchOutput, StoreError> {
        staging_file
            .set_len(0)
            .and_then(|()| staging_file.seek(SeekFrom::Start(0)))
            .map_err(|e| StoreError::Io(format!("reset staging for `{name}`: {e}")))?;
        let staging_clone = staging_file
            .try_clone()
            .map_err(|e| StoreError::Io(format!("dup staging for `{name}`: {e}")))?;
        Ok(FetchOutput::Staging(staging_clone))
    };
    Ok(fetch_segment_into(ctx, name, &mut make_output)?.map(|r| r.size_bytes))
}

/// Stream, verify and decrypt a segment file from PostgreSQL into an in-memory buffer (used ONLY
/// by bare `PgSpaceAdmin::new(ctx).show(&reader)` when no on-disk cache root is registered on
/// `ctx`, so no temporary plaintext files are ever written outside section 4.8's declared cache).
pub(crate) fn fetch_segment_to_vec(
    ctx: &PgSpaceContext,
    name: &str,
) -> Result<Option<Vec<u8>>, StoreError> {
    let mut make_output = || Ok(FetchOutput::Memory(Vec::new()));
    Ok(fetch_segment_into(ctx, name, &mut make_output)?.and_then(|r| r.bytes))
}

fn fetch_segment_into(
    ctx: &PgSpaceContext,
    name: &str,
    make_output: &mut impl FnMut() -> Result<FetchOutput, StoreError>,
) -> Result<Option<FetchResult>, StoreError> {
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let name_owned = name.to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let mut output = make_output()?;
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let name_c = name_owned.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<Option<FetchResult>, Vec<u64>> =
            ctx.pool.runtime().block_on(async move {
                let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
                let head = ctx_c.check_readable_head_auth(&tx).await?;
                let missing: Vec<u64> = head
                    .live_epochs
                    .iter()
                    .copied()
                    .filter(|ep| !preloaded_c.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    return Ok(Err(missing));
                }
                let lookups = all_epoch_lookups(
                    LookupDomain::IndexFile,
                    name_c.as_bytes(),
                    &head.live_epochs,
                    &keys_c,
                )?;
                let s = schema_c.as_str();
                let header_rows = tx
                    .query(
                        &format!(
                            "SELECT {INDEX_FILES_SELECT} FROM {s}.index_files \
                             WHERE name_lookup = ANY($1)"
                        ),
                        &[&lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                if header_rows.is_empty() {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(Ok(None));
                }

                let mut opened_headers: Vec<OpenedFileRow> = Vec::with_capacity(header_rows.len());
                let mut header_epoch_by_lookup: HashMap<Vec<u8>, u64> =
                    HashMap::with_capacity(header_rows.len());
                for hrow in &header_rows {
                    let opened = open_index_file_row(hrow, &space_c, &keys_c)?;
                    if opened.name != name_c {
                        return Err(StoreError::Corrupt(format!(
                            "index_files row name `{}` disagrees with requested `{name_c}`",
                            opened.name
                        )));
                    }
                    header_epoch_by_lookup.insert(opened.name_lookup.clone(), opened.epoch);
                    opened_headers.push(opened);
                }
                let primary = &opened_headers[0];
                for dup in &opened_headers[1..] {
                    if dup.size_bytes != primary.size_bytes
                        || dup.chunk_count != primary.chunk_count
                        || dup.data_key.as_bytes() != primary.data_key.as_bytes()
                    {
                        return Err(StoreError::Corrupt(format!(
                            "split-epoch index_files rows for `{name_c}` disagree"
                        )));
                    }
                }

                let expected_chunks = expected_chunk_count(primary.size_bytes)?;
                if primary.chunk_count != expected_chunks {
                    return Err(StoreError::Corrupt(format!(
                        "index_files `{name_c}` chunk_count {} disagrees with size {}",
                        primary.chunk_count, primary.size_bytes
                    )));
                }

                let stmt = tx
                    .prepare(&format!(
                        "SELECT name_lookup, chunk_index, epoch, sealed_bytes \
                         FROM {s}.index_chunks \
                         WHERE name_lookup = ANY($1) \
                         ORDER BY chunk_index ASC"
                    ))
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let portal = tx
                    .bind(&stmt, &[&lookups])
                    .await
                    .map_err(|e| map_pg_error(&e))?;

                let mut expected_idx: u32 = 0;
                let mut written_bytes: u64 = 0;
                loop {
                    let batch = tx
                        .query_portal(&portal, 1)
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    let Some(crow) = batch.into_iter().next() else {
                        break;
                    };
                    if expected_idx >= primary.chunk_count {
                        return Err(StoreError::Corrupt(format!(
                            "index_chunks `{name_c}` has more chunks than header {}",
                            primary.chunk_count
                        )));
                    }
                    let lookup: Vec<u8> = crow.get(0);
                    let chunk_index_raw: i32 = crow.get(1);
                    let chunk_epoch_raw: i64 = crow.get(2);
                    let sealed_bytes: Vec<u8> = crow.get(3);

                    let Some(&parent_epoch) = header_epoch_by_lookup.get(&lookup) else {
                        return Err(StoreError::Corrupt(format!(
                            "index_chunks `{name_c}` row has no verified parent index_files row"
                        )));
                    };
                    if u64::try_from(chunk_epoch_raw).ok() != Some(parent_epoch) {
                        return Err(StoreError::Corrupt(format!(
                            "index_chunks `{name_c}`[{chunk_index_raw}] epoch {chunk_epoch_raw} disagrees with parent header epoch {parent_epoch}"
                        )));
                    }
                    let expected_i32 = i32::try_from(expected_idx)
                        .map_err(|_| StoreError::Corrupt("chunk index overflow".to_owned()))?;
                    if chunk_index_raw != expected_i32 {
                        return Err(StoreError::Corrupt(format!(
                            "index_chunks `{name_c}` gap or duplicate at index {expected_idx} (got {chunk_index_raw})"
                        )));
                    }
                    let chunk_plain = open_index_chunk(
                        &primary.data_key,
                        &space_c,
                        &name_c,
                        expected_idx,
                        &sealed_bytes,
                    )?;
                    if chunk_plain.len() > INDEX_CHUNK_BYTES {
                        return Err(StoreError::Corrupt(format!(
                            "index_chunks `{name_c}` chunk {expected_idx} exceeds 1 MiB"
                        )));
                    }
                    let next_written = written_bytes
                        .checked_add(u64::try_from(chunk_plain.len()).unwrap_or(u64::MAX))
                        .ok_or_else(|| {
                            StoreError::Corrupt("decrypted segment length overflow".into())
                        })?;
                    if next_written > primary.size_bytes {
                        return Err(StoreError::Corrupt(format!(
                            "index file `{name_c}` decrypted length exceeds header {}",
                            primary.size_bytes
                        )));
                    }
                    output.write_chunk(&name_c, &chunk_plain)?;
                    written_bytes = next_written;
                    expected_idx += 1;
                }
                drop(portal);
                tx.commit().await.map_err(|e| map_pg_error(&e))?;

                if expected_idx != primary.chunk_count {
                    return Err(StoreError::Corrupt(format!(
                        "index_chunks `{name_c}` count {expected_idx} disagrees with header {}",
                        primary.chunk_count
                    )));
                }
                if written_bytes != primary.size_bytes {
                    return Err(StoreError::Corrupt(format!(
                        "index file `{name_c}` decrypted length {written_bytes} disagrees with header {}",
                        primary.size_bytes
                    )));
                }
                let maybe_buf = output.finish(&name_c)?;
                Ok(Ok(Some(FetchResult {
                    size_bytes: primary.size_bytes,
                    bytes: maybe_buf,
                })))
            })?;

        match outcome {
            Ok(result) => return Ok(result),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

pub(crate) fn segment_exists(
    ctx: &PgSpaceContext,
    name: &str,
    include_deleted: bool,
) -> Result<bool, StoreError> {
    let hint = ctx.read_head_hint()?;
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let name_owned = name.to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let name_c = name_owned.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<bool, Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            let tx = begin_read_tx(&mut client, &TxAccess::Read(Vec::new()), true).await?;
            let head = ctx_c.check_readable_head_auth(&tx).await?;
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !preloaded_c.contains(ep))
                .collect();
            if !missing.is_empty() {
                return Ok(Err(missing));
            }
            let lookups = all_epoch_lookups(
                LookupDomain::IndexFile,
                name_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let filter = if include_deleted {
                ""
            } else {
                " AND deleted_at IS NULL"
            };
            let exists: bool = tx
                .query_one(
                    &format!(
                        "SELECT EXISTS (SELECT 1 FROM {s}.index_files \
                         WHERE name_lookup = ANY($1){filter})"
                    ),
                    &[&lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(exists))
        })?;

        match outcome {
            Ok(found) => return Ok(found),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

/// Stream a segment file's 1 MiB sealed chunks from an already-open staging [`File`] descriptor
/// into PostgreSQL without holding `head FOR UPDATE` across the upload (section 4.7/4.8).
///
/// Takes `SELECT ... FROM {s}.head WHERE id = 1 FOR SHARE` right before `tx.commit()`, re-checking
/// that the space is neither retired nor frozen and that the chosen sealing epoch is still in
/// `head.live_epochs` (retrying if the epoch retired concurrently). Any concurrent `destroy_epoch`
/// or `retire` takes `head FOR UPDATE` and therefore waits for our commit and observes our row.
pub(crate) fn upload_segment_from_file(
    ctx: &PgSpaceContext,
    name: &str,
    staging_file: &File,
    size_bytes: u64,
) -> Result<(), StoreError> {
    let size_i64 = i64::try_from(size_bytes)
        .map_err(|_| StoreError::TooLarge("segment file exceeds i64".to_owned()))?;
    let chunk_count = expected_chunk_count(size_bytes)?;
    let chunk_count_i32 = i32::try_from(chunk_count)
        .map_err(|_| StoreError::TooLarge("segment chunk count exceeds i32".to_owned()))?;

    let hint = ctx.read_head_hint()?;
    if hint.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let move_auth = if ctx.move_writer_guard.is_some() || ctx.needs_move_auth_preload() {
        Some(ctx.load_move_auth_keys()?)
    } else {
        None
    };
    let dk = DataKey::generate()?;
    let pool = ctx.pool.inner().clone();
    let schema = ctx.schema.clone();
    let space_id = ctx.space_id.clone();
    let name_owned = name.to_owned();

    for _ in 0..MAX_EPOCH_RETRIES {
        let mut file_clone = staging_file
            .try_clone()
            .map_err(|e| StoreError::Io(format!("dup staging fd for `{name}`: {e}")))?;
        file_clone
            .seek(SeekFrom::Start(0))
            .map_err(|e| StoreError::Io(format!("seek staging fd for `{name}`: {e}")))?;

        let pool_c = pool.clone();
        let schema_c = schema.clone();
        let space_c = space_id.clone();
        let name_c = name_owned.clone();
        let dk_c = dk.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let guard_c = ctx.move_writer_guard.clone();
        let move_auth_c = move_auth.clone();
        let bound_c = ctx.bound_store_id().map(str::to_owned);
        let ctx_c = ctx.clone();

        let outcome: Result<(), Vec<u64>> = ctx.pool.runtime().block_on(async move {
            let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
            // Do NOT lock `head FOR UPDATE` while streaming multi-MiB chunks so document writes
            // and rotation batches are never blocked by segment flushes or merges. For guarded
            // move-target uploads, lock `<schema>.head FOR SHARE` BEFORE locking and authenticating
            // `umbel_meta.moves FOR UPDATE` so lock order matches `moves.rs` (`head` -> `moves`)
            // and abort transitions cannot deadlock (`#270`, `#273`, `#277`). Trade-off (`#286`):
            // holding `head FOR SHARE` and `moves FOR UPDATE` for the duration of a single segment
            // upload serializes a concurrent abort behind that segment's upload (failing `Busy` if
            // it exceeds `lock_timeout`) rather than risking a `40P01` deadlock or uncommitted
            // write leak.
            let tx = begin_write_tx(&mut client, TxMode::Derivation).await?;
            let head = if let Some((exp_move_id, exp_store_id)) = guard_c.as_ref() {
                let head = crate::tx::lock_head_share(&tx, &schema_c).await?;
                if head.retired_move_id.is_some() {
                    return Err(StoreError::Retired {
                        to: head.retired_target,
                    });
                }
                if head.frozen_move_id.is_some() {
                    return Err(StoreError::Frozen);
                }
                let auth = move_auth_c
                    .as_ref()
                    .ok_or(StoreError::Unavailable { retryable: false })?;
                ctx_c
                    .verify_copying_move_write_locked(&tx, &head, exp_move_id, exp_store_id, auth)
                    .await?;
                head
            } else {
                let head = check_readable_head(&tx, &schema_c).await?;
                if head.frozen_move_id.is_some() {
                    return Err(StoreError::Frozen);
                }
                ctx_c
                    .verify_head_move_access(&tx, &head, move_auth_c.as_ref())
                    .await?;
                if let Some(exp) = bound_c.as_deref()
                    && head.store_id != exp
                {
                    return Err(StoreError::Busy);
                }
                head
            };
            let missing: Vec<u64> = head
                .live_epochs
                .iter()
                .copied()
                .filter(|ep| !preloaded_c.contains(ep))
                .collect();
            if !missing.is_empty() {
                return Ok(Err(missing));
            }

            let cur_epoch = head.current_epoch;
            let cur_epoch_i64 = i64::try_from(cur_epoch)
                .map_err(|_| StoreError::Corrupt("current_epoch exceeds i64".to_owned()))?;
            let (cur_ek, cur_lk) = keys_c
                .get(&cur_epoch)
                .ok_or(StoreError::EpochMissing { epoch: cur_epoch })?;

            let all_lookups = all_epoch_lookups(
                LookupDomain::IndexFile,
                name_c.as_bytes(),
                &head.live_epochs,
                &keys_c,
            )?;
            let s = schema_c.as_str();
            let already: bool = tx
                .query_one(
                    &format!(
                        "SELECT EXISTS (SELECT 1 FROM {s}.index_files \
                         WHERE name_lookup = ANY($1))"
                    ),
                    &[&all_lookups],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if already {
                return Err(StoreError::Conflict { current: None });
            }

            let header = seal_index_file_header(
                cur_ek,
                cur_lk,
                &space_c,
                cur_epoch,
                &name_c,
                size_i64,
                chunk_count_i32,
                None,
                &dk_c,
            )?;

            tx.execute(
                &format!(
                    "INSERT INTO {s}.index_files \
                     (name_lookup, size_bytes, chunk_count, epoch, deleted_at, \
                      wrapped_key, sealed_name, sealed_mirror) \
                     VALUES ($1, $2, $3, $4, NULL, $5, $6, $7)"
                ),
                &[
                    &header.name_lookup,
                    &size_i64,
                    &chunk_count_i32,
                    &cur_epoch_i64,
                    &header.wrapped_key,
                    &header.sealed_name,
                    &header.sealed_mirror,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            tx.execute(
                "INSERT INTO umbel_meta.index_files \
                 (schema_name, name_lookup, size_bytes, epoch, deleted_at) \
                 VALUES ($1, $2, $3, $4, NULL)",
                &[&s, &header.name_lookup, &size_i64, &cur_epoch_i64],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;

            let insert_chunk_sql = format!(
                "INSERT INTO {s}.index_chunks \
                 (name_lookup, chunk_index, epoch, sealed_bytes) \
                 VALUES ($1, $2, $3, $4)"
            );
            let mut buf = vec![0u8; INDEX_CHUNK_BYTES];
            let mut remaining = size_bytes;
            let mut chunk_idx: u32 = 0;
            while remaining > 0 {
                let to_read = usize::try_from(
                    remaining.min(u64::try_from(INDEX_CHUNK_BYTES).unwrap_or(1024 * 1024)),
                )
                .unwrap_or(INDEX_CHUNK_BYTES);
                file_clone
                    .read_exact(&mut buf[..to_read])
                    .map_err(|e| StoreError::Io(format!("read staging chunk {chunk_idx}: {e}")))?;
                let sealed =
                    seal_index_chunk(&dk_c, &space_c, &name_c, chunk_idx, &buf[..to_read])?;
                let chunk_idx_i32 = i32::try_from(chunk_idx)
                    .map_err(|_| StoreError::TooLarge("chunk index exceeds i32".to_owned()))?;
                tx.execute(
                    &insert_chunk_sql,
                    &[&header.name_lookup, &chunk_idx_i32, &cur_epoch_i64, &sealed],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
                #[cfg(feature = "testkit")]
                fire_upload_after_chunk_hook(&name_c, chunk_idx);
                remaining -= u64::try_from(to_read).unwrap_or(0);
                chunk_idx += 1;
            }
            if chunk_idx != chunk_count {
                return Err(StoreError::Corrupt(format!(
                    "uploaded {chunk_idx} chunks for `{name_c}`, expected {chunk_count}"
                )));
            }

            // Lock `head FOR SHARE` right before commit and re-verify that `cur_epoch` is still in
            // `live_epochs` and the space is neither frozen nor retired. Concurrent `retire` and
            // `destroy_epoch` take `head FOR UPDATE`, so they serialize after this commit and
            // count our newly inserted row.
            let head_row = tx
                .query_one(
                    &format!(
                        "SELECT live_epochs, frozen_move_id, retired_move_id, retired_target, store_id \
                         FROM {s}.head WHERE id OPERATOR(pg_catalog.=) 1 FOR SHARE"
                    ),
                    &[],
                )
                .await
                .map_err(|e| map_pg_error(&e))?;
            let live_raw: Vec<i64> = head_row.get(0);
            let frozen_move_id: Option<String> = head_row.get(1);
            let retired_move_id: Option<String> = head_row.get(2);
            let retired_target: Option<String> = head_row.get(3);
            let live_store_id: String = head_row.get(4);
            if retired_move_id.is_some() {
                return Err(StoreError::Retired { to: retired_target });
            }
            if frozen_move_id.is_some() {
                return Err(StoreError::Frozen);
            }
            if let Some((_, exp_store_id)) = guard_c.as_ref() {
                if live_store_id != *exp_store_id {
                    return Err(StoreError::Busy);
                }
            } else if let Some(exp) = bound_c.as_deref()
                && live_store_id != exp
            {
                return Err(StoreError::Busy);
            }
            let live_u64: Vec<u64> = live_raw
                .into_iter()
                .map(|ep| {
                    u64::try_from(ep)
                        .map_err(|_| StoreError::Corrupt(format!("invalid live epoch {ep}")))
                })
                .collect::<Result<_, _>>()?;
            if !live_u64.contains(&cur_epoch) {
                return Ok(Err(live_u64));
            }

            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(Ok(()))
        })?;

        match outcome {
            Ok(()) => return Ok(()),
            Err(retry_epochs) => {
                let missing: Vec<u64> = retry_epochs
                    .into_iter()
                    .filter(|ep| !preloaded.contains(ep))
                    .collect();
                if !missing.is_empty() {
                    ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
    }
    Err(StoreError::Busy)
}

pub(crate) fn commit_atomic_cas(
    ctx: &PgSpaceContext,
    dedicated_conn: Option<&Arc<PgDedicatedConnection>>,
    expected_gen: i64,
    new_applied: Option<Rev>,
    entries: &[(String, Vec<u8>)],
) -> Result<i64, StoreError> {
    let hint = ctx.read_head_hint()?;
    if hint.frozen_move_id.is_some() {
        return Err(StoreError::Frozen);
    }
    let mut keys = ctx.preload_epochs(&hint.live_epochs)?;
    let mut preloaded = sorted_epochs(&hint.live_epochs);
    let applied_i64 = match new_applied {
        Some(rev) => Some(rev_to_i64(rev)?),
        None => None,
    };

    for _ in 0..MAX_EPOCH_RETRIES {
        let schema_c = ctx.schema.clone();
        let space_c = ctx.space_id.clone();
        let keys_c = keys.clone();
        let preloaded_c = preloaded.clone();
        let entries_c = entries.to_vec();
        let guard_c = ctx.move_writer_guard.clone();
        let ctx_c = ctx.clone();

        let outcome: Result<i64, Vec<u64>> = if let Some(conn) = dedicated_conn {
            conn.with_client(move |client_mutex| async move {
                let mut client = client_mutex.lock().await;
                run_atomic_cas_tx(
                    &mut client,
                    &ctx_c,
                    &schema_c,
                    &space_c,
                    expected_gen,
                    applied_i64,
                    &entries_c,
                    &keys_c,
                    &preloaded_c,
                    guard_c.as_ref(),
                )
                .await
            })?
        } else {
            let pool = ctx.pool.inner().clone();
            ctx.pool.runtime().block_on(async move {
                let mut client = pool.get().await.map_err(|e| map_pool_error(&e))?;
                run_atomic_cas_tx(
                    &mut client,
                    &ctx_c,
                    &schema_c,
                    &space_c,
                    expected_gen,
                    applied_i64,
                    &entries_c,
                    &keys_c,
                    &preloaded_c,
                    guard_c.as_ref(),
                )
                .await
            })?
        };

        match outcome {
            Ok(new_gen) => return Ok(new_gen),
            Err(missing) => {
                ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                preloaded.extend(missing);
                preloaded.sort_unstable();
                preloaded.dedup();
            }
        }
    }
    Err(StoreError::Busy)
}

#[allow(clippy::too_many_arguments)]
async fn run_atomic_cas_tx(
    client: &mut tokio_postgres::Client,
    ctx: &PgSpaceContext,
    schema: &SchemaName,
    space_id: &str,
    expected_gen: i64,
    applied_i64: Option<i64>,
    entries: &[(String, Vec<u8>)],
    keys: &EpochKeyMap,
    preloaded: &[u64],
    move_writer_guard: Option<&(String, String)>,
) -> Result<Result<i64, Vec<u64>>, StoreError> {
    let (tx, head) = if let Some((exp_move_id, exp_store_id)) = move_writer_guard {
        let move_auth = ctx.load_move_auth_keys_async().await?;
        let tx = begin_write_tx(client, TxMode::Derivation).await?;
        let head = crate::tx::lock_head(&tx, schema).await?;
        if head.retired_move_id.is_some() {
            return Err(StoreError::Retired {
                to: head.retired_target,
            });
        }
        if head.frozen_move_id.is_some() {
            return Err(StoreError::Frozen);
        }
        ctx.verify_copying_move_write_locked(&tx, &head, exp_move_id, exp_store_id, &move_auth)
            .await?;
        (tx, head)
    } else {
        ctx.begin_space_write_tx(client, TxMode::Derivation).await?
    };
    let missing: Vec<u64> = head
        .live_epochs
        .iter()
        .copied()
        .filter(|ep| !preloaded.contains(ep))
        .collect();
    if !missing.is_empty() {
        return Ok(Err(missing));
    }

    let s = schema.as_str();
    let now = pg_clock_ms(&tx).await?;
    let updated = if let Some(applied) = applied_i64 {
        tx.execute(
            &format!(
                "UPDATE {s}.index_meta \
                 SET generation = generation OPERATOR(pg_catalog.+) 1, \
                     applied_rev = $1, updated_at = $2 \
                 WHERE id OPERATOR(pg_catalog.=) 1 AND generation OPERATOR(pg_catalog.=) $3"
            ),
            &[&applied, &now, &expected_gen],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    } else {
        tx.execute(
            &format!(
                "UPDATE {s}.index_meta \
                 SET generation = generation OPERATOR(pg_catalog.+) 1, updated_at = $1 \
                 WHERE id OPERATOR(pg_catalog.=) 1 AND generation OPERATOR(pg_catalog.=) $2"
            ),
            &[&now, &expected_gen],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
    };

    if updated == 0 {
        return Err(StoreError::Busy);
    }

    let new_gen = expected_gen
        .checked_add(1)
        .ok_or_else(|| StoreError::Corrupt("index_meta.generation overflow".to_owned()))?;
    let cur_epoch = head.current_epoch;
    let cur_epoch_i64 = i64::try_from(cur_epoch)
        .map_err(|_| StoreError::Corrupt("current_epoch exceeds i64".to_owned()))?;
    let (cur_ek, cur_lk) = keys
        .get(&cur_epoch)
        .ok_or(StoreError::EpochMissing { epoch: cur_epoch })?;

    let delete_sql = format!("DELETE FROM {s}.index_atomic WHERE name_lookup = ANY($1)");
    let insert_sql = format!(
        "INSERT INTO {s}.index_atomic \
         (name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror) \
         VALUES ($1, $2, $3, $4, $5, $6, $7)"
    );

    for (name, bytes) in entries {
        let all_lookups = all_epoch_lookups(
            LookupDomain::IndexFile,
            name.as_bytes(),
            &head.live_epochs,
            keys,
        )?;
        tx.execute(&delete_sql, &[&all_lookups])
            .await
            .map_err(|e| map_pg_error(&e))?;
        let sealed =
            seal_index_atomic_row(cur_ek, cur_lk, space_id, cur_epoch, name, new_gen, bytes)?;
        tx.execute(
            &insert_sql,
            &[
                &sealed.name_lookup,
                &cur_epoch_i64,
                &new_gen,
                &sealed.wrapped_key,
                &sealed.sealed_name,
                &sealed.sealed_bytes,
                &sealed.sealed_mirror,
            ],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    tx.commit().await.map_err(|e| map_pg_error(&e))?;
    Ok(Ok(new_gen))
}
