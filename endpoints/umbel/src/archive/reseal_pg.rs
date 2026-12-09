//! A restore into PostgreSQL reseals memory as a move does (D252, review section 4 row 26).
//!
//! A live record sealed with associated data version 1 whose key the embedded key file supplied
//! is resealed at version 2 with the move's `reseal_archived_memory_v1_to_v2`, which keeps the
//! content digest. Any other item passes through.

use afd::CommandError;
use umbel_store::StoreError;
use umbel_store::archive::{ArchiveItem, MemoryArchiveState};

use super::keys::{PreparedRestoreKeys, map_unwrap_error};
use super::restore_invalid;

const UNDAMAGED: &str = "Restore from an undamaged archive written by store-backup.";

/// `item` as a restore into PostgreSQL imports it.
pub(crate) fn reseal_v1_for_postgres(
    space: &str,
    item: ArchiveItem,
    prepared: &PreparedRestoreKeys,
) -> Result<ArchiveItem, CommandError> {
    let ArchiveItem::Memory {
        id,
        state: MemoryArchiveState::Live,
        aad: 1,
        ..
    } = &item
    else {
        return Ok(item);
    };
    let Some(rk) = prepared
        .pg_keys
        .get(id)
        .filter(|_| prepared.pg_reseal_v1.contains(id))
    else {
        return Ok(item);
    };
    umbel_store_postgres::reseal_archived_memory_v1_to_v2(space, item, rk).map_err(|e| match e {
        // Damaged metadata or a failed seal is the archive's fault, as the importer reports it.
        StoreError::Invalid(why) => restore_invalid(why, Some("memory.jsonl"), UNDAMAGED),
        other => map_unwrap_error(&other, "memory.jsonl"),
    })
}
