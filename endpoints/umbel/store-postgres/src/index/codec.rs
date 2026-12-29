//! Cryptographic sealing, opening and canonical-mirror verification for PostgreSQL lexical index
//! tables (`index_atomic`, `index_files`, `index_chunks`; phase 6 specification, sections 4.6,
//! 4.7 and 4.8).
//!
//! Matches `rotation_rows.rs` (`rewrap_index_atomic`, `rewrap_index_files`) and `mirrors.rs`
//! (`IndexAtomicMirror`, `IndexFileMirror`) so epoch rotation rewraps `wrapped_key` and
//! `name_lookup` without re-encrypting 1 MiB segment chunks.

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use serde_json::Value;
use umbel_store::{Rev, StoreError};

use crate::mirrors::{IndexAtomicMirror, IndexFileMirror};
use crate::seal::{
    AAD_VERSION_V2, DataKey, EpochKey, LookupDomain, LookupKey, PaddingBucket, ValueAad,
    lookup_value, open_mirror, open_value, seal_mirror, seal_value, unwrap_data_key, wrap_data_key,
};
use crate::space::{EpochKeyMap, parse_epoch_i64};

/// Chunk size for sealed segment files in `index_chunks`: 1 MiB (phase 6 specification, 4.8).
pub const INDEX_CHUNK_BYTES: usize = 1024 * 1024;

/// Default deferred-deletion grace period for deleted segment files: 10 minutes (section 4.8).
pub const DEFAULT_DELETE_GRACE: Duration = Duration::from_secs(600);

/// Column list for reading `<schema>.index_atomic`.
pub(crate) const INDEX_ATOMIC_SELECT: &str =
    "name_lookup, epoch, generation, wrapped_key, sealed_name, sealed_bytes, sealed_mirror";

/// Column list for reading `<schema>.index_files`.
pub(crate) const INDEX_FILES_SELECT: &str = "name_lookup, size_bytes, chunk_count, epoch, deleted_at, wrapped_key, sealed_name, sealed_mirror";

/// Sealed columns for one `<schema>.index_atomic` row.
pub(crate) struct SealedAtomicRow {
    pub(crate) name_lookup: Vec<u8>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_name: Vec<u8>,
    pub(crate) sealed_bytes: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// Verified plaintext opened from one `<schema>.index_atomic` row.
pub(crate) struct OpenedAtomicRow {
    pub(crate) name: String,
    pub(crate) bytes: Vec<u8>,
}

/// Sealed columns for one `<schema>.index_files` header row.
pub(crate) struct SealedFileRow {
    pub(crate) name_lookup: Vec<u8>,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) sealed_name: Vec<u8>,
    pub(crate) sealed_mirror: Vec<u8>,
}

/// Verified metadata opened from one `<schema>.index_files` row.
pub(crate) struct OpenedFileRow {
    pub(crate) name: String,
    pub(crate) size_bytes: u64,
    pub(crate) chunk_count: u32,
    pub(crate) epoch: u64,
    pub(crate) deleted_at: Option<i64>,
    pub(crate) name_lookup: Vec<u8>,
    pub(crate) data_key: DataKey,
}

/// Seal one `<schema>.index_atomic` row (`meta.json` or `.managed.json`) under a freshly minted
/// 256-bit [`DataKey`].
pub(crate) fn seal_index_atomic_row(
    ek: &EpochKey,
    lk: &LookupKey,
    space_id: &str,
    epoch: u64,
    name: &str,
    generation: i64,
    plaintext: &[u8],
) -> Result<SealedAtomicRow, StoreError> {
    let gen_u64 = u64::try_from(generation)
        .map_err(|_| StoreError::Corrupt(format!("negative index generation {generation}")))?;
    let dk = DataKey::generate()?;
    let name_lookup = lookup_value(lk, LookupDomain::IndexFile, name.as_bytes());
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "index_atomic", &name_lookup, &dk)?;
    let mirror = IndexAtomicMirror {
        name: name.to_owned(),
        generation,
    };
    let (sealed_mirror, _) = seal_mirror(&dk, space_id, "index_atomic", AAD_VERSION_V2, &mirror)?;
    let sealed_name = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "index_atomic",
            row_id: name,
            rev: gen_u64,
            column: "sealed_name",
        },
        name.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    let sealed_bytes = seal_value(
        &dk,
        &ValueAad {
            space_id,
            table: "index_atomic",
            row_id: name,
            rev: gen_u64,
            column: "sealed_bytes",
        },
        plaintext,
        PaddingBucket::Content,
    )?;
    Ok(SealedAtomicRow {
        name_lookup,
        wrapped_key,
        sealed_name,
        sealed_bytes,
        sealed_mirror,
    })
}

/// Open and verify one `<schema>.index_atomic` row (matching [`INDEX_ATOMIC_SELECT`]).
pub(crate) fn open_index_atomic_row(
    row: &tokio_postgres::Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedAtomicRow, StoreError> {
    let name_lookup: Vec<u8> = row.get(0);
    let epoch = parse_epoch_i64(row.get(1))?;
    let generation: i64 = row.get(2);
    let wrapped_key: Vec<u8> = row.get(3);
    let sealed_name: Vec<u8> = row.get(4);
    let sealed_bytes: Vec<u8> = row.get(5);
    let sealed_mirror: Vec<u8> = row.get(6);

    let gen_u64 = u64::try_from(generation).map_err(|_| {
        StoreError::Corrupt(format!("negative index_atomic generation {generation}"))
    })?;
    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let dk = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "index_atomic",
        &name_lookup,
        &wrapped_key,
    )?;
    let (mirror, _): (IndexAtomicMirror, _) = open_mirror(
        &dk,
        space_id,
        "index_atomic",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(lk, &name_lookup, generation)?;

    let opened_name_bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "index_atomic",
            row_id: &mirror.name,
            rev: gen_u64,
            column: "sealed_name",
        },
        &sealed_name,
        PaddingBucket::Identifier,
    )?;
    if opened_name_bytes != mirror.name.as_bytes() {
        return Err(StoreError::Corrupt(
            "index_atomic.sealed_name disagrees with canonical mirror".to_owned(),
        ));
    }

    let bytes = open_value(
        &dk,
        &ValueAad {
            space_id,
            table: "index_atomic",
            row_id: &mirror.name,
            rev: gen_u64,
            column: "sealed_bytes",
        },
        &sealed_bytes,
        PaddingBucket::Content,
    )?;

    Ok(OpenedAtomicRow {
        name: mirror.name,
        bytes,
    })
}

/// Seal one `<schema>.index_files` header row under `dk`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn seal_index_file_header(
    ek: &EpochKey,
    lk: &LookupKey,
    space_id: &str,
    epoch: u64,
    name: &str,
    size_bytes: i64,
    chunk_count: i32,
    deleted_at: Option<i64>,
    dk: &DataKey,
) -> Result<SealedFileRow, StoreError> {
    let name_lookup = lookup_value(lk, LookupDomain::IndexFile, name.as_bytes());
    let wrapped_key = wrap_data_key(ek, space_id, epoch, "index_files", &name_lookup, dk)?;
    let mirror = IndexFileMirror {
        name: name.to_owned(),
        size_bytes,
        chunk_count,
        deleted_at,
    };
    let (sealed_mirror, _) = seal_mirror(dk, space_id, "index_files", AAD_VERSION_V2, &mirror)?;
    let sealed_name = seal_value(
        dk,
        &ValueAad {
            space_id,
            table: "index_files",
            row_id: name,
            rev: 0,
            column: "sealed_name",
        },
        name.as_bytes(),
        PaddingBucket::Identifier,
    )?;
    Ok(SealedFileRow {
        name_lookup,
        wrapped_key,
        sealed_name,
        sealed_mirror,
    })
}

/// Seal one chunk of an `<schema>.index_files` segment for `<schema>.index_chunks`.
///
/// The AAD binds `(space_id, "index_chunks", name, chunk_index, "sealed_bytes")` without `epoch`
/// so rotation rewraps the parent `index_files` row and moves `index_chunks.name_lookup` without
/// re-encrypting the 1 MiB chunk payload.
pub(crate) fn seal_index_chunk(
    dk: &DataKey,
    space_id: &str,
    name: &str,
    chunk_index: u32,
    plain: &[u8],
) -> Result<Vec<u8>, StoreError> {
    seal_value(
        dk,
        &ValueAad {
            space_id,
            table: "index_chunks",
            row_id: name,
            rev: u64::from(chunk_index),
            column: "sealed_bytes",
        },
        plain,
        PaddingBucket::Content,
    )
}

/// Open and verify one `<schema>.index_files` row (matching [`INDEX_FILES_SELECT`]).
pub(crate) fn open_index_file_row(
    row: &tokio_postgres::Row,
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<OpenedFileRow, StoreError> {
    let name_lookup: Vec<u8> = row.get(0);
    let size_bytes_raw: i64 = row.get(1);
    let chunk_count_raw: i32 = row.get(2);
    let epoch = parse_epoch_i64(row.get(3))?;
    let deleted_at: Option<i64> = row.get(4);
    let wrapped_key: Vec<u8> = row.get(5);
    let sealed_name: Vec<u8> = row.get(6);
    let sealed_mirror: Vec<u8> = row.get(7);

    let size_bytes = u64::try_from(size_bytes_raw)
        .map_err(|_| StoreError::Corrupt(format!("negative index_files size {size_bytes_raw}")))?;
    let chunk_count = u32::try_from(chunk_count_raw).map_err(|_| {
        StoreError::Corrupt(format!(
            "negative index_files chunk_count {chunk_count_raw}"
        ))
    })?;
    let (ek, lk) = keys.get(&epoch).ok_or(StoreError::EpochMissing { epoch })?;
    let data_key = unwrap_data_key(
        ek,
        space_id,
        epoch,
        "index_files",
        &name_lookup,
        &wrapped_key,
    )?;
    let (mirror, _): (IndexFileMirror, _) = open_mirror(
        &data_key,
        space_id,
        "index_files",
        AAD_VERSION_V2,
        &sealed_mirror,
    )?;
    mirror.verify(
        lk,
        &name_lookup,
        size_bytes_raw,
        chunk_count_raw,
        deleted_at,
    )?;

    let opened_name_bytes = open_value(
        &data_key,
        &ValueAad {
            space_id,
            table: "index_files",
            row_id: &mirror.name,
            rev: 0,
            column: "sealed_name",
        },
        &sealed_name,
        PaddingBucket::Identifier,
    )?;
    if opened_name_bytes != mirror.name.as_bytes() {
        return Err(StoreError::Corrupt(
            "index_files.sealed_name disagrees with canonical mirror".to_owned(),
        ));
    }

    Ok(OpenedFileRow {
        name: mirror.name,
        size_bytes,
        chunk_count,
        epoch,
        deleted_at,
        name_lookup,
        data_key,
    })
}

/// Open and verify one chunk from `<schema>.index_chunks`.
pub(crate) fn open_index_chunk(
    dk: &DataKey,
    space_id: &str,
    name: &str,
    chunk_index: u32,
    sealed_bytes: &[u8],
) -> Result<Vec<u8>, StoreError> {
    open_value(
        dk,
        &ValueAad {
            space_id,
            table: "index_chunks",
            row_id: name,
            rev: u64::from(chunk_index),
            column: "sealed_bytes",
        },
        sealed_bytes,
        PaddingBucket::Content,
    )
}

/// Re-seal `IndexFileMirror` with updated `deleted_at` under the row's existing [`DataKey`].
pub(crate) fn reseal_deleted_file_mirror(
    opened: &OpenedFileRow,
    space_id: &str,
    deleted_at: i64,
) -> Result<Vec<u8>, StoreError> {
    let size_bytes = i64::try_from(opened.size_bytes)
        .map_err(|_| StoreError::Corrupt("index file size exceeds i64".to_owned()))?;
    let chunk_count = i32::try_from(opened.chunk_count)
        .map_err(|_| StoreError::Corrupt("index file chunk_count exceeds i32".to_owned()))?;
    let mirror = IndexFileMirror {
        name: opened.name.clone(),
        size_bytes,
        chunk_count,
        deleted_at: Some(deleted_at),
    };
    let (sealed_mirror, _) = seal_mirror(
        &opened.data_key,
        space_id,
        "index_files",
        AAD_VERSION_V2,
        &mirror,
    )?;
    Ok(sealed_mirror)
}

/// Summary extracted from a tantivy `meta.json` payload without opening a full `LexicalIndex`.
#[derive(Debug, Clone)]
pub(crate) struct MetaSummary {
    pub(crate) schema: u32,
    pub(crate) applied: Rev,
    pub(crate) segments: usize,
    pub(crate) chunks: u64,
    /// Exact component filenames required to open every committed segment (`.term`, `.store`,
    /// `.idx`, `.fast`, `.fieldnorm`, plus the active `.<opstamp>.del` whenever
    /// `num_deleted_docs > 0`).
    pub(crate) required_files: HashSet<String>,
    /// Exact live component filenames belonging to committed segments (all `required_files`, plus
    /// `.pos`, any `.<opstamp>.del` referenced by `deletes`, and any `persisted_custom_extensions`).
    /// Superseded delete bitsets (`<uuid>.<old_opstamp>.del`) are excluded.
    pub(crate) live_files: HashSet<String>,
}

/// Core segment extensions that `tantivy::SegmentReader::open` unconditionally opens for every
/// committed segment.
const REQUIRED_SEGMENT_EXTENSIONS: &[&str] = &["term", "store", "idx", "fast", "fieldnorm"];

/// Parse tantivy's `meta.json` into its committed `applied` revision, segment count, live doc
/// (chunk) count (`sum(max_doc - deletes.num_deleted_docs)`), and exact required/live segment
/// component filenames.
pub(crate) fn parse_meta_summary(meta_bytes: &[u8]) -> Result<MetaSummary, StoreError> {
    let meta: Value = serde_json::from_slice(meta_bytes)
        .map_err(|e| StoreError::Corrupt(format!("malformed tantivy meta.json: {e}")))?;
    let (applied, schema) = parse_commit(&meta)?;
    let segments_arr = meta
        .get("segments")
        .and_then(Value::as_array)
        .ok_or_else(|| StoreError::Corrupt("tantivy meta.json lacks `segments` array".into()))?;
    let custom_exts: Vec<String> = match meta.get("persisted_custom_extensions") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|v| {
                v.as_str().map(str::to_owned).ok_or_else(|| {
                    StoreError::Corrupt(
                        "tantivy meta.json persisted_custom_extensions entry is not a string"
                            .into(),
                    )
                })
            })
            .collect::<Result<Vec<_>, _>>()?,
        Some(_) => {
            return Err(StoreError::Corrupt(
                "tantivy meta.json persisted_custom_extensions is not an array".into(),
            ));
        }
    };
    let mut chunks = 0u64;
    let mut required_files =
        HashSet::with_capacity(segments_arr.len() * (REQUIRED_SEGMENT_EXTENSIONS.len() + 1));
    let mut live_files =
        HashSet::with_capacity(segments_arr.len() * (REQUIRED_SEGMENT_EXTENSIONS.len() + 2));
    for seg in segments_arr {
        let seg_id = seg
            .get("segment_id")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                StoreError::Corrupt("tantivy meta.json segment lacks string `segment_id`".into())
            })?;
        let max_doc = seg.get("max_doc").and_then(Value::as_u64).ok_or_else(|| {
            StoreError::Corrupt("tantivy meta.json segment lacks numeric `max_doc`".into())
        })?;
        let (deleted, delete_opstamp) = match seg.get("deletes") {
            None | Some(Value::Null) => (0u64, None),
            Some(del_obj) => {
                let num = del_obj
                    .get("num_deleted_docs")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        StoreError::Corrupt(
                            "tantivy meta.json deletes lacks numeric `num_deleted_docs`".into(),
                        )
                    })?;
                let opstamp = del_obj
                    .get("opstamp")
                    .and_then(Value::as_u64)
                    .ok_or_else(|| {
                        StoreError::Corrupt(
                            "tantivy meta.json deletes lacks numeric `opstamp`".into(),
                        )
                    })?;
                (num, Some(opstamp))
            }
        };
        if deleted > max_doc {
            return Err(StoreError::Corrupt(format!(
                "tantivy meta.json segment `{seg_id}` deleted {deleted} > max_doc {max_doc}"
            )));
        }
        chunks = chunks.saturating_add(max_doc - deleted);
        // Tantivy serializes `SegmentId` as a hyphenated UUID string in `meta.json` while
        // generating segment filenames using the 32-digit lowercase hex UUID without hyphens
        // (`SegmentId::uuid_string()`). Normalize both representations here.
        let uuid_hex = seg_id.replace('-', "").to_ascii_lowercase();
        if uuid_hex.len() != 32 || !uuid_hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(StoreError::Corrupt(format!(
                "tantivy meta.json segment_id `{seg_id}` is not a valid 128-bit UUID"
            )));
        }
        for ext in REQUIRED_SEGMENT_EXTENSIONS {
            let fname = format!("{uuid_hex}.{ext}");
            required_files.insert(fname.clone());
            live_files.insert(fname);
        }
        live_files.insert(format!("{uuid_hex}.pos"));
        if let Some(opstamp) = delete_opstamp {
            let del_name = format!("{uuid_hex}.{opstamp}.del");
            if deleted > 0 {
                required_files.insert(del_name.clone());
            }
            live_files.insert(del_name);
        }
        for ext in &custom_exts {
            live_files.insert(format!("{uuid_hex}.{ext}"));
        }
    }
    Ok(MetaSummary {
        schema,
        applied,
        segments: segments_arr.len(),
        chunks,
        required_files,
        live_files,
    })
}

fn parse_commit(meta: &Value) -> Result<(Rev, u32), StoreError> {
    let Some(payload_val) = meta.get("payload") else {
        return Ok((0, umbel_store_lexical::SCHEMA_VERSION));
    };
    if payload_val.is_null() {
        return Ok((0, umbel_store_lexical::SCHEMA_VERSION));
    }
    let Some(payload_str) = payload_val.as_str() else {
        return Err(StoreError::Corrupt(
            "tantivy meta.json payload is not a string".to_owned(),
        ));
    };
    let payload: Value = serde_json::from_str(payload_str)
        .map_err(|e| StoreError::Corrupt(format!("malformed index commit payload: {e}")))?;
    let applied = payload
        .get("applied")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            StoreError::Corrupt("index commit payload lacks numeric `applied`".into())
        })?;
    let schema = payload
        .get("schema")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| StoreError::Corrupt("index commit payload lacks numeric `schema`".into()))?;
    Ok((applied, schema))
}

/// Extract the `applied` revision from a tantivy `meta.json` payload (returning `0` for an empty
/// freshly created index with no commit payload yet).
pub(crate) fn parse_applied_rev_from_meta(meta_bytes: &[u8]) -> Result<Rev, StoreError> {
    let meta: Value = serde_json::from_slice(meta_bytes)
        .map_err(|e| StoreError::Corrupt(format!("malformed tantivy meta.json: {e}")))?;
    parse_commit(&meta).map(|(applied, _)| applied)
}

/// Parse tantivy's `.managed.json` (JSON array of relative filenames) into a set of filenames.
pub(crate) fn parse_managed_paths(
    managed_bytes: &[u8],
) -> Result<std::collections::HashSet<String>, StoreError> {
    let paths: Vec<String> = serde_json::from_slice(managed_bytes)
        .map_err(|e| StoreError::Corrupt(format!("malformed tantivy .managed.json: {e}")))?;
    Ok(paths.into_iter().collect())
}

/// Validated manifests decoded from `<schema>.index_atomic`.
#[derive(Debug, Clone)]
pub(crate) struct ValidatedAtomicManifests {
    pub(crate) files: HashMap<String, Vec<u8>>,
    pub(crate) managed: HashSet<String>,
    pub(crate) live_files: HashSet<String>,
}

/// Open and strictly validate `<schema>.index_atomic` rows against `index_meta.generation` and
/// `index_meta.applied_rev`.
///
/// Rejects duplicate logical filenames across live epochs, nonzero `applied_rev` or committed
/// `index_atomic` rows at `gen_i64 == 0`, missing `meta.json` or `.managed.json` whenever
/// `gen_i64 > 0`, malformed JSON/UUIDs, and `applied_rev` disagreements.
pub(crate) fn validate_atomic_manifest_rows(
    gen_i64: i64,
    applied_i64: i64,
    rows: &[tokio_postgres::Row],
    space_id: &str,
    keys: &EpochKeyMap,
) -> Result<ValidatedAtomicManifests, StoreError> {
    if gen_i64 < 0 {
        return Err(StoreError::Corrupt(format!(
            "negative index_meta.generation {gen_i64}"
        )));
    }
    let expected_applied = u64::try_from(applied_i64).map_err(|_| {
        StoreError::Corrupt(format!("negative index_meta.applied_rev {applied_i64}"))
    })?;
    let mut map = HashMap::with_capacity(rows.len());
    for row in rows {
        let opened = open_index_atomic_row(row, space_id, keys)?;
        if map.insert(opened.name.clone(), opened.bytes).is_some() {
            return Err(StoreError::Corrupt(format!(
                "duplicate index_atomic row for `{}` across live epochs",
                opened.name
            )));
        }
    }
    if gen_i64 == 0 {
        if expected_applied != 0 {
            return Err(StoreError::Corrupt(format!(
                "index_meta.generation is 0 but index_meta.applied_rev is {expected_applied}"
            )));
        }
        if !map.is_empty() {
            return Err(StoreError::Corrupt(format!(
                "index_meta.generation is 0 but index_atomic contains {} committed row(s)",
                map.len()
            )));
        }
        return Ok(ValidatedAtomicManifests {
            files: map,
            managed: HashSet::new(),
            live_files: HashSet::new(),
        });
    }
    let meta_bytes = map.get("meta.json").ok_or_else(|| {
        StoreError::Corrupt(format!(
            "missing `meta.json` in index_atomic at generation {gen_i64}"
        ))
    })?;
    let summary = parse_meta_summary(meta_bytes)?;
    if summary.applied != expected_applied {
        return Err(StoreError::Corrupt(format!(
            "sealed `meta.json` applied revision {} disagrees with index_meta.applied_rev {expected_applied}",
            summary.applied
        )));
    }
    let managed_bytes = map.get(".managed.json").ok_or_else(|| {
        StoreError::Corrupt(format!(
            "missing `.managed.json` in index_atomic at generation {gen_i64}"
        ))
    })?;
    let managed = parse_managed_paths(managed_bytes)?;
    Ok(ValidatedAtomicManifests {
        files: map,
        managed,
        live_files: summary.live_files,
    })
}

/// Check whether `filename` is referenced by either `.managed.json` or the exact live component
/// filenames derived from committed segments in `meta.json` (excluding superseded `.del` files).
pub(crate) fn is_file_live_in_metadata(
    filename: &str,
    managed: &HashSet<String>,
    meta_live_files: &HashSet<String>,
) -> bool {
    managed.contains(filename) || meta_live_files.contains(filename)
}

/// Expected number of 1 MiB chunks for a segment file of `size_bytes`.
pub(crate) fn expected_chunk_count(size_bytes: u64) -> Result<u32, StoreError> {
    let chunk_sz = u64::try_from(INDEX_CHUNK_BYTES).unwrap_or(1024 * 1024);
    let count = size_bytes.div_ceil(chunk_sz);
    u32::try_from(count).map_err(|_| StoreError::TooLarge("segment chunk count exceeds u32".into()))
}

/// Verify every sealed row and canonical mirror in `<schema>.index_atomic`, `<schema>.index_files`
/// and `<schema>.index_chunks` inside `tx` (streaming `index_chunks` one row at a time via a
/// PostgreSQL cursor so memory stays O(1 MiB)), appending up to `max_errors` failure messages to
/// `seal_errors` (used by [`crate::PgSpaceAdmin::check`]).
pub(crate) async fn verify_index_tables_in_tx(
    tx: &tokio_postgres::Transaction<'_>,
    schema: &crate::schema::SchemaName,
    space_id: &str,
    keys: &EpochKeyMap,
    seal_errors: &mut Vec<String>,
    max_errors: usize,
) -> Result<(), StoreError> {
    use crate::error::map_pg_error;
    use std::collections::{HashMap, HashSet};

    let s = schema.as_str();
    let meta_row = tx
        .query_opt(
            &format!(
                "SELECT generation, applied_rev FROM {s}.index_meta \
                 WHERE id OPERATOR(pg_catalog.=) 1"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let (meta_gen, meta_applied) = match meta_row {
        Some(row) => (row.get::<_, i64>(0), row.get::<_, i64>(1)),
        None => {
            if seal_errors.len() < max_errors {
                seal_errors.push(format!("missing {s}.index_meta row"));
            }
            (0, 0)
        }
    };

    let atomic_rows = tx
        .query(
            &format!("SELECT {INDEX_ATOMIC_SELECT} FROM {s}.index_atomic"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut atomic_by_name: HashMap<String, Vec<u8>> = HashMap::with_capacity(atomic_rows.len());
    for row in atomic_rows {
        match open_index_atomic_row(&row, space_id, keys) {
            Ok(opened) => {
                if atomic_by_name
                    .insert(opened.name.clone(), opened.bytes)
                    .is_some()
                    && seal_errors.len() < max_errors
                {
                    seal_errors.push(format!(
                        "duplicate index_atomic row for `{}` across live epochs",
                        opened.name
                    ));
                }
            }
            Err(err) => {
                if seal_errors.len() < max_errors {
                    seal_errors.push(format!("index_atomic row failed verification: {err}"));
                }
            }
        }
    }
    let mut committed_managed: Option<HashSet<String>> = None;
    let mut committed_required: HashSet<String> = HashSet::new();
    let mut committed_live: HashSet<String> = HashSet::new();
    if meta_gen == 0 {
        if meta_applied != 0 && seal_errors.len() < max_errors {
            seal_errors.push(format!(
                "index_meta.generation is 0 but index_meta.applied_rev is {meta_applied}"
            ));
        }
        if !atomic_by_name.is_empty() && seal_errors.len() < max_errors {
            seal_errors.push(format!(
                "index_meta.generation is 0 but index_atomic contains {} committed row(s)",
                atomic_by_name.len()
            ));
        }
    } else if meta_gen > 0 {
        match atomic_by_name.get("meta.json") {
            Some(meta_bytes) => match parse_meta_summary(meta_bytes) {
                Ok(summary) => {
                    if u64::try_from(meta_applied).ok() != Some(summary.applied)
                        && seal_errors.len() < max_errors
                    {
                        seal_errors.push(format!(
                            "index_meta.applied_rev ({meta_applied}) disagrees with sealed meta.json ({})",
                            summary.applied
                        ));
                    }
                    committed_required = summary.required_files;
                    committed_live = summary.live_files;
                }
                Err(err) if seal_errors.len() < max_errors => {
                    seal_errors.push(format!("sealed meta.json failed validation: {err}"));
                }
                Err(_) => {}
            },
            None if seal_errors.len() < max_errors => {
                seal_errors.push(format!(
                    "missing meta.json in index_atomic at generation {meta_gen}"
                ));
            }
            None => {}
        }
        match atomic_by_name.get(".managed.json") {
            Some(managed_bytes) => match parse_managed_paths(managed_bytes) {
                Ok(paths) => {
                    committed_managed = Some(paths);
                }
                Err(err) if seal_errors.len() < max_errors => {
                    seal_errors.push(format!("sealed .managed.json failed validation: {err}"));
                }
                Err(_) => {}
            },
            None if seal_errors.len() < max_errors => {
                seal_errors.push(format!(
                    "missing .managed.json in index_atomic at generation {meta_gen}"
                ));
            }
            None => {}
        }
    }

    let file_rows = tx
        .query(
            &format!("SELECT {INDEX_FILES_SELECT} FROM {s}.index_files"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut files_by_lookup: HashMap<Vec<u8>, OpenedFileRow> =
        HashMap::with_capacity(file_rows.len());
    let mut expected_headers_by_name: HashMap<String, (u64, u32, [u8; 32], bool)> = HashMap::new();
    for row in file_rows {
        match open_index_file_row(&row, space_id, keys) {
            Ok(opened) => {
                let is_live = opened.deleted_at.is_none();
                if let Some((sz, cc, dk_bytes, live_flag)) =
                    expected_headers_by_name.get_mut(&opened.name)
                {
                    if (*sz != opened.size_bytes
                        || *cc != opened.chunk_count
                        || dk_bytes != opened.data_key.as_bytes())
                        && seal_errors.len() < max_errors
                    {
                        seal_errors.push(format!(
                            "split-epoch index_files rows for `{}` disagree",
                            opened.name
                        ));
                    }
                    *live_flag |= is_live;
                } else {
                    expected_headers_by_name.insert(
                        opened.name.clone(),
                        (
                            opened.size_bytes,
                            opened.chunk_count,
                            *opened.data_key.as_bytes(),
                            is_live,
                        ),
                    );
                }
                files_by_lookup.insert(opened.name_lookup.clone(), opened);
            }
            Err(err) => {
                if seal_errors.len() < max_errors {
                    seal_errors.push(format!("index_files row failed verification: {err}"));
                }
            }
        }
    }

    // Compare committed live segment filenames against verified live `index_files` headers in the
    // same snapshot so a missing/deleted PostgreSQL segment file is caught even when the caller's
    // local cache is warm, and require every mandatory segment component derived from `meta.json`
    // to be present in BOTH `.managed.json` and verified live `index_files` headers.
    if meta_gen > 0 {
        if let Some(managed) = &committed_managed {
            let mut sorted_managed: Vec<&String> = managed.iter().collect();
            sorted_managed.sort();
            for fname in sorted_managed {
                if fname == "meta.json" || fname == ".managed.json" {
                    continue;
                }
                if !committed_live.contains(fname) {
                    continue;
                }
                let present_live = expected_headers_by_name
                    .get(fname)
                    .is_some_and(|(_, _, _, live)| *live);
                if !present_live && seal_errors.len() < max_errors {
                    seal_errors.push(format!(
                        "committed live segment file `{fname}` is missing or deleted in index_files"
                    ));
                }
            }
        }
        let mut sorted_required: Vec<&String> = committed_required.iter().collect();
        sorted_required.sort();
        for fname in sorted_required {
            let in_managed = committed_managed.as_ref().is_none_or(|m| m.contains(fname));
            if !in_managed && seal_errors.len() < max_errors {
                seal_errors.push(format!(
                    "required segment component `{fname}` is missing from committed .managed.json"
                ));
            }
            let present_live = expected_headers_by_name
                .get(fname)
                .is_some_and(|(_, _, _, live)| *live);
            if !present_live && seal_errors.len() < max_errors {
                seal_errors.push(format!(
                    "required segment component `{fname}` is missing or deleted in index_files"
                ));
            }
        }
    }

    // Stream `index_chunks` one row at a time ordered by `chunk_index ASC` so each logical file's
    // chunks arrive in non-decreasing index order even across split epochs mid-rotation, allowing
    // O(1) memory per file (`next_expected_idx`, `observed_bytes`, `had_order_error`).
    let chunk_stmt = tx
        .prepare(&format!(
            "SELECT name_lookup, chunk_index, epoch, sealed_bytes FROM {s}.index_chunks \
             ORDER BY chunk_index ASC, name_lookup ASC"
        ))
        .await
        .map_err(|e| map_pg_error(&e))?;
    let chunk_portal = tx
        .bind(&chunk_stmt, &[])
        .await
        .map_err(|e| map_pg_error(&e))?;

    struct ChunkProgress {
        next_idx: u32,
        bytes: u64,
        had_error: bool,
    }
    let mut progress_by_name: HashMap<String, ChunkProgress> =
        HashMap::with_capacity(expected_headers_by_name.len());
    loop {
        let batch = tx
            .query_portal(&chunk_portal, 1)
            .await
            .map_err(|e| map_pg_error(&e))?;
        let Some(row) = batch.into_iter().next() else {
            break;
        };
        let lookup: Vec<u8> = row.get(0);
        let chunk_idx_raw: i32 = row.get(1);
        let chunk_epoch_raw: i64 = row.get(2);
        let sealed_bytes: Vec<u8> = row.get(3);
        let Some(header) = files_by_lookup.get(&lookup) else {
            if seal_errors.len() < max_errors {
                seal_errors.push("index_chunks row has no verified parent index_files row".into());
            }
            continue;
        };
        if u64::try_from(chunk_epoch_raw).ok() != Some(header.epoch) {
            if seal_errors.len() < max_errors {
                seal_errors.push(format!(
                    "index_chunks row `{}`[{chunk_idx_raw}] epoch {chunk_epoch_raw} disagrees with parent header epoch {}",
                    header.name, header.epoch
                ));
            }
            progress_by_name
                .entry(header.name.clone())
                .or_insert(ChunkProgress {
                    next_idx: 0,
                    bytes: 0,
                    had_error: false,
                })
                .had_error = true;
            continue;
        }
        let Ok(chunk_idx) = u32::try_from(chunk_idx_raw) else {
            if seal_errors.len() < max_errors {
                seal_errors.push(format!("index_chunks negative chunk_index {chunk_idx_raw}"));
            }
            continue;
        };
        let prog = progress_by_name
            .entry(header.name.clone())
            .or_insert(ChunkProgress {
                next_idx: 0,
                bytes: 0,
                had_error: false,
            });
        match open_index_chunk(
            &header.data_key,
            space_id,
            &header.name,
            chunk_idx,
            &sealed_bytes,
        ) {
            Ok(plain) => {
                if plain.len() > INDEX_CHUNK_BYTES {
                    prog.had_error = true;
                    if seal_errors.len() < max_errors {
                        seal_errors.push(format!(
                            "index_chunks row `{}`[{chunk_idx}] exceeds 1 MiB ({} bytes)",
                            header.name,
                            plain.len()
                        ));
                    }
                    continue;
                }
                if chunk_idx == prog.next_idx {
                    prog.next_idx = prog.next_idx.saturating_add(1);
                    prog.bytes = prog
                        .bytes
                        .saturating_add(u64::try_from(plain.len()).unwrap_or(0));
                } else {
                    prog.had_error = true;
                    if seal_errors.len() < max_errors {
                        seal_errors.push(format!(
                            "index_chunks `{}` expected chunk_index {}, found {chunk_idx}",
                            header.name, prog.next_idx
                        ));
                    }
                }
            }
            Err(err) => {
                prog.had_error = true;
                if seal_errors.len() < max_errors {
                    seal_errors.push(format!(
                        "index_chunks row `{}`[{chunk_idx}] failed verification: {err}",
                        header.name
                    ));
                }
            }
        }
    }
    drop(chunk_portal);

    for (name, (expected_sz, expected_chunks, _dk, _live)) in expected_headers_by_name {
        let prog = progress_by_name.remove(&name).unwrap_or(ChunkProgress {
            next_idx: 0,
            bytes: 0,
            had_error: false,
        });
        if prog.had_error {
            continue;
        }
        if prog.next_idx != expected_chunks && seal_errors.len() < max_errors {
            seal_errors.push(format!(
                "index_files `{name}` expects contiguous chunks 0..{expected_chunks}, verified {}",
                prog.next_idx
            ));
        } else if prog.bytes != expected_sz && seal_errors.len() < max_errors {
            seal_errors.push(format!(
                "index_files `{name}` decrypted byte total {} disagrees with header {expected_sz}",
                prog.bytes
            ));
        }
    }
    Ok(())
}

/// Validate a tantivy segment file's IEEE 802.3 CRC-32 footer incrementally in 1 MiB ranges so
/// `store-check` never allocates a whole segment file into memory (section 4.8).
pub(crate) fn validate_tantivy_checksum_streaming(
    handle: std::sync::Arc<dyn tantivy::directory::FileHandle>,
    label: &str,
) -> Result<bool, StoreError> {
    use tantivy::HasLen as _;
    let slice = tantivy::directory::FileSlice::new(handle);
    let (footer, data) = tantivy::directory::footer::Footer::extract_footer(slice)
        .map_err(|e| StoreError::Corrupt(format!("extract tantivy footer `{label}`: {e}")))?;
    footer.is_compatible().map_err(|e| {
        StoreError::Corrupt(format!("incompatible tantivy footer `{label}`: {e:?}"))
    })?;
    let total = data.len();
    let mut crc: u32 = 0xFFFF_FFFF;
    let mut offset = 0usize;
    while offset < total {
        let end = offset.saturating_add(INDEX_CHUNK_BYTES).min(total);
        let chunk = data
            .slice(offset..end)
            .read_bytes()
            .map_err(|e| StoreError::Io(format!("read segment `{label}` {offset}..{end}: {e}")))?;
        crc = update_crc32_ieee(crc, chunk.as_slice());
        offset = end;
    }
    let computed = !crc;
    Ok(computed == footer.crc)
}

fn update_crc32_ieee(mut crc: u32, bytes: &[u8]) -> u32 {
    for &b in bytes {
        crc ^= u32::from(b);
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    crc
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_applied_rev_from_tantivy_meta_json() {
        assert_eq!(
            parse_applied_rev_from_meta(br#"{"segments":[]}"#).unwrap(),
            0
        );
        assert_eq!(
            parse_applied_rev_from_meta(br#"{"segments":[],"payload":null}"#).unwrap(),
            0
        );
        assert_eq!(
            parse_applied_rev_from_meta(
                br#"{"segments":[],"payload":"{\"applied\":42,\"schema\":2}"}"#
            )
            .unwrap(),
            42
        );
        assert!(parse_applied_rev_from_meta(br#"{"payload":"not-json"}"#).is_err());
    }

    #[test]
    fn computes_chunk_counts_for_boundaries() {
        assert_eq!(expected_chunk_count(0).unwrap(), 0);
        assert_eq!(expected_chunk_count(1).unwrap(), 1);
        assert_eq!(expected_chunk_count(1024 * 1024).unwrap(), 1);
        assert_eq!(expected_chunk_count(1024 * 1024 + 1).unwrap(), 2);
    }
}
