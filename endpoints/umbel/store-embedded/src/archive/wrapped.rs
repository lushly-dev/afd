//! Persistence and validation of unresolved PostgreSQL wrapped memory key descriptors and AD v2
//! mirrors in embedded memory schema v3 (#3701).
//!
//! These tables kept unresolved records unreadable on embedded without losing their wrapped key
//! descriptor (`epoch`, `wrapped`), AD version (`aad`), or authenticated mirrors (`recordMirror`,
//! `versionMirror`), so a later `store-backup` re-exported them verbatim. Since #4539 row 26 (D251)
//! the importer refuses any `Wrapped` descriptor it cannot resolve (`EpochMissing`), so no new
//! rows are written here; reading, erasing and exporting existing rows stays until a follow-up
//! removes the pending-row code.

use std::collections::BTreeMap;

use rusqlite::{Connection, OptionalExtension, params};
use umbel_store::StoreError;
use umbel_store::archive::base64url_decode;

use crate::error::{Fail, to_i64};

/// Validate and persist any AD v2 / mirror metadata carried by an imported live `ArchiveItem::Memory`.
pub(super) fn record_memory_item(
    conn: &Connection,
    id: &str,
    version: u32,
    aad: u32,
    sealed: &BTreeMap<String, String>,
    has_nonempty_version: bool,
    is_first_version: bool,
) -> Result<(), Fail> {
    if aad != 1 && aad != 2 {
        return Err(StoreError::invalid(format!(
            "unsupported memory aad version {aad} for `{id}`"
        ))
        .into());
    }
    let record_mirror = sealed
        .get("recordMirror")
        .map(|b64| base64url_decode(b64))
        .transpose()?;
    if record_mirror.as_ref().is_some_and(Vec::is_empty) {
        return Err(StoreError::invalid(format!(
            "live memory `{id}` carries an empty sealed.recordMirror"
        ))
        .into());
    }
    let version_mirror = sealed
        .get("versionMirror")
        .map(|b64| base64url_decode(b64))
        .transpose()?;
    if version_mirror.as_ref().is_some_and(Vec::is_empty) {
        return Err(StoreError::invalid(format!(
            "live memory `{id}` version {version} carries an empty sealed.versionMirror"
        ))
        .into());
    }
    if aad == 2 {
        if record_mirror.is_none() {
            return Err(StoreError::invalid(format!(
                "aad v2 live memory `{id}` missing sealed.recordMirror"
            ))
            .into());
        }
        if version_mirror.is_none() {
            return Err(StoreError::invalid(format!(
                "aad v2 live memory `{id}` version {version} missing sealed.versionMirror"
            ))
            .into());
        }
        if !has_nonempty_version {
            return Err(StoreError::invalid(format!(
                "aad v2 live memory `{id}` version {version} missing non-empty sealed.version"
            ))
            .into());
        }
    }
    if aad == 1 && record_mirror.is_some() {
        return Err(StoreError::invalid(format!(
            "aad v1 live memory `{id}` must not carry sealed.recordMirror"
        ))
        .into());
    }

    let aad_i = i64::from(aad);
    if is_first_version {
        if aad == 2 || record_mirror.is_some() || version_mirror.is_some() {
            conn.execute(
                "INSERT INTO pending_wrapped_records
                     (id, epoch, wrapped_key, aad_version, record_mirror)
                 VALUES (?1, NULL, NULL, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET
                     aad_version = excluded.aad_version,
                     record_mirror = excluded.record_mirror",
                params![id, aad_i, record_mirror.as_deref()],
            )?;
        }
    } else {
        let existing: Option<(i64, Option<Vec<u8>>)> = conn
            .query_row(
                "SELECT aad_version, record_mirror FROM pending_wrapped_records WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        match existing {
            Some((prev_aad, prev_rm)) => {
                if prev_aad != aad_i || prev_rm != record_mirror {
                    return Err(StoreError::invalid(format!(
                        "live memory `{id}` version {version} disagrees with earlier versions on aad or recordMirror"
                    ))
                    .into());
                }
            }
            None => {
                if aad != 1 || record_mirror.is_some() {
                    return Err(StoreError::invalid(format!(
                        "live memory `{id}` version {version} disagrees with earlier versions on aad or recordMirror"
                    ))
                    .into());
                }
                if version_mirror.is_some() {
                    conn.execute(
                        "INSERT INTO pending_wrapped_records
                             (id, epoch, wrapped_key, aad_version, record_mirror)
                         VALUES (?1, NULL, NULL, 1, NULL)",
                        [id],
                    )?;
                }
            }
        }
    }

    if let Some(vm) = version_mirror {
        conn.execute(
            "INSERT INTO pending_wrapped_versions (id, record_version, version_mirror)
             VALUES (?1, ?2, ?3)",
            params![id, version, vm],
        )?;
    }
    Ok(())
}

/// Validate and persist an unresolved `ArchiveMemoryKey::Wrapped` descriptor.
pub(super) fn record_wrapped_key(
    conn: &Connection,
    id: &str,
    epoch: u64,
    wrapped: &str,
) -> Result<(), Fail> {
    let ep_i = to_i64(epoch)?;
    let decoded = base64url_decode(wrapped)?;
    if decoded.is_empty() {
        return Err(StoreError::invalid(format!(
            "wrapped memory key for `{id}` must not be empty"
        ))
        .into());
    }
    let existing: Option<Option<i64>> = conn
        .query_row(
            "SELECT epoch FROM pending_wrapped_records WHERE id = ?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    match existing {
        Some(Some(_)) => {
            return Err(
                StoreError::invalid(format!("duplicate wrapped memory key for `{id}`")).into(),
            );
        }
        Some(None) => {
            conn.execute(
                "UPDATE pending_wrapped_records SET epoch = ?1, wrapped_key = ?2 WHERE id = ?3",
                params![ep_i, wrapped, id],
            )?;
        }
        None => {
            conn.execute(
                "INSERT INTO pending_wrapped_records
                     (id, epoch, wrapped_key, aad_version, record_mirror)
                 VALUES (?1, ?2, ?3, 1, NULL)",
                params![id, ep_i, wrapped],
            )?;
        }
    }
    Ok(())
}

/// Verify relational and key-binding invariants of `pending_wrapped_records` and
/// `pending_wrapped_versions` before committing an archive import.
pub(super) fn verify_before_commit(conn: &Connection) -> Result<(), Fail> {
    if let Some(id) = conn
        .query_row(
            "SELECT id FROM pending_wrapped_records
             WHERE epoch IS NULL OR wrapped_key IS NULL
             ORDER BY id LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return Err(StoreError::invalid(format!(
            "memory record `{id}` carries AD v2 mirror metadata without a wrapped key descriptor"
        ))
        .into());
    }
    if let Some(id) = conn
        .query_row(
            "SELECT p.id FROM pending_wrapped_records p
             LEFT JOIN records r ON r.id = p.id
             WHERE r.id IS NULL
             ORDER BY p.id LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return Err(StoreError::invalid(format!(
            "wrapped memory key references non-live record `{id}`"
        ))
        .into());
    }
    if let Some((id, ver)) = conn
        .query_row(
            "SELECT pv.id, pv.record_version FROM pending_wrapped_versions pv
             LEFT JOIN versions v ON v.id = pv.id AND v.record_version = pv.record_version
             WHERE v.id IS NULL
             ORDER BY pv.id, pv.record_version LIMIT 1",
            [],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?)),
        )
        .optional()?
    {
        return Err(StoreError::invalid(format!(
            "pending wrapped version mirror references missing version `{id}` v{ver}"
        ))
        .into());
    }
    if let Some(id) = conn
        .query_row(
            "SELECT pv.id FROM pending_wrapped_versions pv
             LEFT JOIN pending_wrapped_records pr ON pr.id = pv.id
             WHERE pr.id IS NULL
             ORDER BY pv.id LIMIT 1",
            [],
            |r| r.get::<_, String>(0),
        )
        .optional()?
    {
        return Err(StoreError::invalid(format!(
            "pending wrapped version mirror for `{id}` lacks a wrapped record descriptor"
        ))
        .into());
    }
    Ok(())
}
