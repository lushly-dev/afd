//! Row-level schema constraint validation for `umbel_keyring` tables parsed from `pg_dump` SQL
//! (split out of `dump_sql.rs`).

use std::collections::BTreeMap;

use umbel_store::StoreError;

use super::{
    DumpEpochRow, DumpLongLivedRow, DumpPendingDestructionRow, ParsedKeyringDump, decode_pg_bytea,
    validate_schema_columns,
};
use crate::keyring::pg_migrate::{PERIOD_KEY_PREFIX, ROOT_KEY_PREFIX};

pub(super) fn apply_table_row(
    parsed: &mut ParsedKeyringDump,
    table: &str,
    cols: &[String],
    fields: &[Option<String>],
) -> Result<(), StoreError> {
    validate_schema_columns(table, cols)?;
    if cols.len() != fields.len() {
        return Err(StoreError::Corrupt(format!(
            "column count mismatch in umbel_keyring.{table} dump row ({} vs {})",
            cols.len(),
            fields.len()
        )));
    }
    let map: BTreeMap<&str, Option<&str>> = cols
        .iter()
        .zip(fields.iter())
        .map(|(k, v)| (k.as_str(), v.as_deref()))
        .collect();
    let req = |col: &str| -> Result<&str, StoreError> {
        map.get(col)
            .copied()
            .flatten()
            .ok_or_else(|| StoreError::Corrupt(format!("missing `{col}` in umbel_keyring.{table}")))
    };
    let req_i64 = |col: &str| -> Result<i64, StoreError> {
        req(col)?.parse::<i64>().map_err(|_| {
            StoreError::Corrupt(format!("invalid `{col}` bigint in umbel_keyring.{table}"))
        })
    };
    let opt_i64 = |col: &str| -> Result<Option<i64>, StoreError> {
        map.get(col)
            .copied()
            .flatten()
            .map(|raw| {
                raw.parse::<i64>().map_err(|_| {
                    StoreError::Corrupt(format!("invalid `{col}` bigint in umbel_keyring.{table}"))
                })
            })
            .transpose()
    };
    let corrupt = |m: &str| StoreError::Corrupt(m.to_owned());

    match table {
        "schema_version" => {
            if req_i64("id")? != 1 {
                return Err(corrupt(
                    "invalid umbel_keyring.schema_version.id (CHECK id = 1)",
                ));
            }
            let v: u32 = req("version")?
                .parse::<i32>()
                .ok()
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| corrupt("invalid schema_version integer"))?;
            let _ = req_i64("updated_at")?;
            if parsed.schema_version.replace(v).is_some() {
                return Err(corrupt(
                    "duplicate umbel_keyring.schema_version row (PRIMARY KEY id = 1)",
                ));
            }
        }
        "state" => {
            if req_i64("id")? != 1 {
                return Err(corrupt("invalid umbel_keyring.state.id (CHECK id = 1)"));
            }
            let generation = u64::try_from(req_i64("generation")?)
                .ok()
                .filter(|&g| g >= 1)
                .ok_or_else(|| {
                    corrupt("invalid umbel_keyring.state.generation (CHECK generation >= 1)")
                })?;
            let root = req("root_key_handle")?.to_owned();
            if !root.starts_with(ROOT_KEY_PREFIX) {
                return Err(StoreError::Corrupt(format!(
                    "invalid umbel_keyring.state.root_key_handle (expected `{ROOT_KEY_PREFIX}` prefix)"
                )));
            }
            let _ = (
                req_i64("root_created_at")?,
                opt_i64("last_verified_at")?,
                req_i64("updated_at")?,
            );
            if parsed.root_key_handle.replace(root).is_some() {
                return Err(corrupt(
                    "duplicate umbel_keyring.state row (PRIMARY KEY id = 1)",
                ));
            }
            parsed.state_generation = Some(generation);
        }
        "period_keys" => {
            let backend_id = req("backend_id")?.to_owned();
            let period_id = u64::try_from(req_i64("period_id")?)
                .map_err(|_| corrupt("negative period_keys.period_id (CHECK >= 0)"))?;
            let key_handle = req("key_handle")?.to_owned();
            if !key_handle.starts_with(PERIOD_KEY_PREFIX) {
                return Err(StoreError::Corrupt(format!(
                    "invalid umbel_keyring.period_keys.key_handle (expected `{PERIOD_KEY_PREFIX}` prefix)"
                )));
            }
            let state = req("state")?.to_owned();
            if !matches!(
                state.as_str(),
                "creating" | "active" | "destroying" | "destroyed"
            ) {
                return Err(corrupt(
                    "invalid umbel_keyring.period_keys.state (CHECK constraint)",
                ));
            }
            let _ = (req_i64("created_at")?, opt_i64("destroyed_at")?);
            if !parsed.period_handles.insert(key_handle.clone()) {
                return Err(corrupt(
                    "duplicate umbel_keyring.period_keys.key_handle (UNIQUE constraint)",
                ));
            }
            if parsed
                .periods
                .insert((backend_id, period_id), (key_handle, state))
                .is_some()
            {
                return Err(corrupt(
                    "duplicate umbel_keyring.period_keys row (PRIMARY KEY)",
                ));
            }
        }
        "long_lived_keys" => {
            let name = req("name")?.to_owned();
            let version = u64::try_from(req_i64("version")?)
                .ok()
                .filter(|&v| v >= 1)
                .ok_or_else(|| {
                    corrupt("invalid umbel_keyring.long_lived_keys.version (CHECK >= 1)")
                })?;
            let root_key_handle = req("root_key_handle")?.to_owned();
            if !root_key_handle.starts_with(ROOT_KEY_PREFIX) {
                return Err(StoreError::Corrupt(format!(
                    "invalid umbel_keyring.long_lived_keys.root_key_handle (expected `{ROOT_KEY_PREFIX}` prefix)"
                )));
            }
            let wrapped_key = decode_pg_bytea(req("wrapped_key")?)?;
            let _ = (req_i64("created_at")?, req_i64("updated_at")?);
            if !parsed.long_lived_names.insert(name.clone()) {
                return Err(corrupt(
                    "duplicate umbel_keyring.long_lived_keys row (PRIMARY KEY)",
                ));
            }
            parsed.long_lived.push(DumpLongLivedRow {
                name,
                version,
                root_key_handle,
                wrapped_key,
            });
        }
        "epoch_keys" => {
            let backend_id = req("backend_id")?.to_owned();
            let schema_name = req("schema_name")?.to_owned();
            let epoch = u64::try_from(req_i64("epoch")?)
                .ok()
                .filter(|&e| e >= 1)
                .ok_or_else(|| {
                    corrupt("invalid umbel_keyring.epoch_keys.epoch (CHECK epoch >= 1)")
                })?;
            let period_id = u64::try_from(req_i64("period_id")?)
                .map_err(|_| corrupt("negative epoch_keys.period_id (CHECK >= 0)"))?;
            let state = req("state")?.to_owned();
            if !matches!(state.as_str(), "created" | "current" | "retired") {
                return Err(corrupt(
                    "invalid umbel_keyring.epoch_keys.state (CHECK constraint)",
                ));
            }
            let wrapped_key = decode_pg_bytea(req("wrapped_key")?)?;
            let _ = (req_i64("created_at")?, opt_i64("switched_at")?);
            let retired_at = opt_i64("retired_at")?;
            if !parsed
                .epoch_keys_seen
                .insert((backend_id.clone(), schema_name.clone(), epoch))
            {
                return Err(corrupt(
                    "duplicate umbel_keyring.epoch_keys row (PRIMARY KEY)",
                ));
            }
            parsed.epochs.push(DumpEpochRow {
                backend_id,
                schema_name,
                epoch,
                period_id,
                state,
                wrapped_key,
                retired_at,
            });
        }
        "pending_key_destructions" => {
            let key_handle = req("key_handle")?.to_owned();
            let kind = req("kind")?.to_owned();
            let created_at = req_i64("created_at")?;
            let destroyed_at = opt_i64("destroyed_at")?;
            if !parsed.pending_handles_seen.insert(key_handle.clone()) {
                return Err(corrupt(
                    "duplicate umbel_keyring.pending_key_destructions row (PRIMARY KEY)",
                ));
            }
            parsed.pending_destructions.push(DumpPendingDestructionRow {
                key_handle,
                kind,
                created_at,
                destroyed_at,
            });
        }
        "move_reservations" => {
            if req_i64("id")? != 1 {
                return Err(corrupt(
                    "invalid umbel_keyring.move_reservations.id (CHECK id = 1)",
                ));
            }
            let raw_move = req("move_id")?;
            let parsed_move =
                crate::keyring::pg_move_keys::parse_keyring_move(raw_move).map_err(|_| {
                    corrupt("invalid umbel_keyring.move_reservations.move_id (CHECK constraint)")
                })?;
            let revision = req_i64("revision")?;
            if revision < 1 {
                return Err(corrupt(
                    "invalid umbel_keyring.move_reservations.revision (CHECK revision >= 1)",
                ));
            }
            let _ = req_i64("created_at")?;
            let state_tag = match parsed_move.state {
                crate::keyring::pg_move_keys::KeyringMoveState::Open => "open",
                crate::keyring::pg_move_keys::KeyringMoveState::Sealed => "sealed",
                crate::keyring::pg_move_keys::KeyringMoveState::Cleaning => "cleaning",
            };
            let redacted = format!("{state_tag}:{}:{revision}", parsed_move.move_id);
            if parsed.move_reservation.replace(redacted).is_some() {
                return Err(corrupt(
                    "duplicate umbel_keyring.move_reservations row (PRIMARY KEY id = 1)",
                ));
            }
        }
        "state_binding" => {
            if req_i64("id")? != 1 {
                return Err(corrupt(
                    "invalid umbel_keyring.state_binding.id (CHECK id = 1)",
                ));
            }
            let state_system_identifier = req("state_system_identifier")?.to_owned();
            let state_database = req("state_database")?.to_owned();
            let state_endpoint = req("state_endpoint")?.to_owned();
            let fence_nonce = req("fence_nonce")?.to_owned();
            let bound_at = req_i64("bound_at")?;
            let state_timeline_id = req("state_timeline_id")?
                .parse::<i32>()
                .ok()
                .filter(|&n| n >= 1)
                .ok_or_else(|| {
                    corrupt("invalid umbel_keyring.state_binding.state_timeline_id (CHECK >= 1)")
                })?;
            let fence_seq = req_i64("fence_seq")?;
            if fence_seq < 1 {
                return Err(corrupt(
                    "invalid umbel_keyring.state_binding.fence_seq (CHECK >= 1)",
                ));
            }
            let snapshot = crate::keyring::StateBindingSnapshot {
                state_system_identifier,
                state_database,
                state_endpoint,
                state_timeline_id,
                fence_seq,
                fence_nonce,
                bound_at,
            };
            if parsed.state_binding.replace(snapshot).is_some() {
                return Err(corrupt(
                    "duplicate umbel_keyring.state_binding row (PRIMARY KEY id = 1)",
                ));
            }
        }
        _ => {}
    }
    Ok(())
}
