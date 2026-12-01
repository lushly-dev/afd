//! `StoreAdmin::check` memory integrity verification for `umbel-store-postgres` (phase 6
//! specification, sections 4.9 and 6.1).

use std::collections::{BTreeSet, HashMap};

use tokio_postgres::Transaction;
use umbel_store::{Rev, StoreError};

use crate::error::map_pg_error;
use crate::mirrors::{MemoryKeyMirror, MemoryRecordMirror};
use crate::seal::{
    AAD_VERSION_V1, DataKey, LookupDomain, access_lookups, derive_partition_lookup_key,
    partition_id_lookup, partition_lookup_value,
};
use crate::space::EpochKeyMap;
use crate::tx::HeadRow;

use super::codec::{
    CHANGE_SELECT, ERASE_REQ_SELECT, KEY_SELECT, MARKER_SELECT, MAX_INDEXED_PREFIX_CHARS,
    MIN_PADDED_TERM_ARRAY, MemoryMarkerPayload, OUTBOX_SELECT, OpenedKeyRow, OpenedRecordRow,
    OpenedVersionRow, PARTITION_SELECT, PendingKeyMirror, RECORD_SELECT_ALIASED,
    VERSION_SELECT_ALIASED, is_pending_mirror, is_v1_epoch_envelope, lookup_epoch,
    mirror_requires_v1_envelope, open_erase_request_row, open_marker_row, open_memory_change_row,
    open_memory_record_row, open_memory_version_row, open_outbox_row, open_partition_row,
    open_pending_record_row, open_pending_version_row, open_record_body, parse_epoch_i64,
    parse_version_i64, tokenize_body_columns, try_open_memory_key_row, unwrap_v1_blob_pending,
};

pub(crate) struct MemoryCheckErrors {
    pub(crate) seal_errors: Vec<String>,
    pub(crate) log_errors: Vec<String>,
    pub(crate) access_errors: Vec<String>,
}

fn verify_padded_term_array(expected_hashes: &[Vec<u8>], stored: &[Vec<u8>]) -> Result<(), String> {
    let expected_len = expected_hashes
        .len()
        .max(MIN_PADDED_TERM_ARRAY)
        .next_power_of_two();
    if stored.len() != expected_len {
        return Err(format!(
            "padded length {} != expected {expected_len}",
            stored.len()
        ));
    }
    for (i, item) in stored.iter().enumerate() {
        if item.len() != 32 {
            return Err(format!("entry {i} has length {} (expected 32)", item.len()));
        }
        if i > 0 && stored[i - 1] > *item {
            return Err("array is not sorted".to_owned());
        }
    }
    for exp in expected_hashes {
        if stored.binary_search(exp).is_err() {
            return Err("missing expected token hash".to_owned());
        }
    }
    Ok(())
}

/// Verify every memory table's seals, mirrors, access sets, key completeness, current-version
/// completeness, `memory_terms` coverage/padding, and dense `memory_changes` sequence inside
/// `PgSpaceAdmin::check`'s read-only snapshot transaction.
pub(crate) async fn check_memory_in_tx(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    head: &HeadRow,
    keys: &EpochKeyMap,
) -> Result<MemoryCheckErrors, StoreError> {
    let mut errs = MemoryCheckErrors {
        seal_errors: Vec::new(),
        log_errors: Vec::new(),
        access_errors: Vec::new(),
    };

    // 1. Partitions.
    let part_rows = tx
        .query(
            &format!("SELECT {PARTITION_SELECT} FROM {s}.memory_partitions"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in part_rows {
        if let Err(err) = open_partition_row(&row, space_id, keys)
            && errs.seal_errors.len() < 10
        {
            errs.seal_errors
                .push(format!("memory_partitions row failed verification: {err}"));
        }
    }

    // 2. Keys (both live and legitimately pending/unreadable rows).
    let key_rows = tx
        .query(&format!("SELECT {KEY_SELECT} FROM {s}.memory_keys"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut live_keys: HashMap<Vec<u8>, (MemoryKeyMirror, DataKey)> =
        HashMap::with_capacity(key_rows.len());
    let mut pending_keys: HashMap<Vec<u8>, PendingKeyMirror> = HashMap::new();
    for row in key_rows {
        let lookup: Vec<u8> = row.get(0);
        match try_open_memory_key_row(&row, space_id, keys) {
            Ok(OpenedKeyRow::Live { mirror, rk, .. }) => {
                if mirror.access.is_empty() && errs.access_errors.len() < 10 {
                    errs.access_errors
                        .push(format!("memory key {}", mirror.record_id));
                }
                live_keys.insert(lookup, (mirror, rk));
            }
            Ok(OpenedKeyRow::Pending { mirror, .. }) => {
                if mirror.access.is_empty() && errs.access_errors.len() < 10 {
                    errs.access_errors
                        .push(format!("pending memory key {}", mirror.record_id));
                }
                pending_keys.insert(lookup, mirror);
            }
            Err(err) => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors
                        .push(format!("memory_keys row failed verification: {err}"));
                }
            }
        }
    }

    // 3. Records & versions (including access-set cross-checks and body/version authentication).
    let rec_rows = tx
        .query(
            &format!("SELECT {RECORD_SELECT_ALIASED} FROM {s}.memory_records r"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut live_recs: HashMap<Vec<u8>, (OpenedRecordRow, [Vec<String>; 3])> =
        HashMap::with_capacity(rec_rows.len());
    let mut pending_recs: HashMap<Vec<u8>, MemoryRecordMirror> = HashMap::new();
    for row in rec_rows {
        let lookup: Vec<u8> = row.get(0);
        let rec_mirror_blob: Vec<u8> = row.get(21);
        if is_pending_mirror(&rec_mirror_blob) {
            match open_pending_record_row(&row, 0, space_id, keys) {
                Ok(rec) => {
                    if rec.mirror.access.is_empty() && errs.access_errors.len() < 10 {
                        errs.access_errors
                            .push(format!("pending memory record {}", rec.mirror.record_id));
                    }
                    if let Some(pk_m) = pending_keys.get(&lookup)
                        && (pk_m.access != rec.mirror.access
                            || pk_m.record_id != rec.mirror.record_id)
                        && errs.access_errors.len() < 10
                    {
                        errs.access_errors.push(format!(
                            "pending memory record {} disagrees with memory_keys mirror",
                            rec.mirror.record_id
                        ));
                    }
                    let rec_req_env = mirror_requires_v1_envelope(rec.mirror.meta.as_ref());
                    if rec.mirror.aad_version == AAD_VERSION_V1
                        && (rec_req_env || is_v1_epoch_envelope(&rec.sealed_record))
                        && let Ok((ek_rec, _)) = lookup_epoch(keys, rec.epoch)
                        && let Err(err) = unwrap_v1_blob_pending(
                            ek_rec,
                            space_id,
                            rec.epoch,
                            "memory_records",
                            &rec.mirror.record_id,
                            0,
                            &rec.sealed_record,
                            rec_req_env,
                        )
                        && errs.seal_errors.len() < 10
                    {
                        errs.seal_errors.push(format!(
                            "pending memory_records `{}` envelope failed verification: {err}",
                            rec.mirror.record_id
                        ));
                    }
                    pending_recs.insert(lookup, rec.mirror);
                }
                Err(err) => {
                    if errs.seal_errors.len() < 10 {
                        errs.seal_errors.push(format!(
                            "pending memory_records row failed verification: {err}"
                        ));
                    }
                }
            }
            continue;
        }
        let Some((key_mirror, rk)) = live_keys.get(&lookup) else {
            if errs.seal_errors.len() < 10 {
                errs.seal_errors
                    .push("memory_records row has no matching memory_keys entry".to_owned());
            }
            continue;
        };
        match open_memory_record_row(&row, 0, space_id, keys, rk) {
            Ok(rec) => {
                if rec.mirror.access.is_empty() && errs.access_errors.len() < 10 {
                    errs.access_errors
                        .push(format!("memory record {}", rec.mirror.record_id));
                }
                if (rec.mirror.access != key_mirror.access
                    || rec.mirror.record_id != key_mirror.record_id)
                    && errs.access_errors.len() < 10
                {
                    errs.access_errors.push(format!(
                        "memory record {} disagrees with memory_keys mirror",
                        rec.mirror.record_id
                    ));
                }
                match open_record_body(space_id, &rec, rk) {
                    Ok(body) => {
                        let cols = tokenize_body_columns(&body.subject, &body.tags, &body.text);
                        live_recs.insert(lookup, (rec, cols));
                    }
                    Err(err) => {
                        if errs.seal_errors.len() < 10 {
                            errs.seal_errors.push(format!(
                                "memory_records `{}` body failed verification: {err}",
                                rec.mirror.record_id
                            ));
                        }
                    }
                }
            }
            Err(err) => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors
                        .push(format!("memory_records row failed verification: {err}"));
                }
            }
        }
    }

    let ver_rows = tx
        .query(
            &format!("SELECT {VERSION_SELECT_ALIASED} FROM {s}.memory_versions v"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut current_ver_count: HashMap<Vec<u8>, usize> = HashMap::new();
    let mut current_ver_num: HashMap<Vec<u8>, u32> = HashMap::new();
    let mut live_versions: HashMap<(Vec<u8>, i64), OpenedVersionRow> =
        HashMap::with_capacity(ver_rows.len());
    for row in ver_rows {
        let lookup: Vec<u8> = row.get(0);
        let ver_mirror_blob: Vec<u8> = row.get(16);
        if is_pending_mirror(&ver_mirror_blob) {
            match open_pending_version_row(&row, 0, space_id, keys) {
                Ok(ver) => {
                    if ver.mirror.access.is_empty() && errs.access_errors.len() < 10 {
                        errs.access_errors.push(format!(
                            "pending memory version {} v{}",
                            ver.mirror.record_id, ver.mirror.record_version
                        ));
                    }
                    let rec_req_env = pending_recs
                        .get(&lookup)
                        .is_some_and(|m| mirror_requires_v1_envelope(m.meta.as_ref()));
                    if let Some(rec_m) = pending_recs.get(&lookup) {
                        if (ver.mirror.access != rec_m.access
                            || ver.mirror.record_id != rec_m.record_id)
                            && errs.access_errors.len() < 10
                        {
                            errs.access_errors.push(format!(
                                "pending memory version {} v{} disagrees with record mirror",
                                ver.mirror.record_id, ver.mirror.record_version
                            ));
                        }
                    } else if errs.seal_errors.len() < 10 {
                        errs.seal_errors.push(format!(
                            "pending memory_versions `{}` v{} has no matching pending record",
                            ver.mirror.record_id, ver.mirror.record_version
                        ));
                    }
                    let ver_req_env =
                        mirror_requires_v1_envelope(ver.mirror.meta.as_ref()) || rec_req_env;
                    if ver.mirror.aad_version == AAD_VERSION_V1
                        && (ver_req_env || is_v1_epoch_envelope(&ver.sealed_version))
                        && let Ok((ek_ver, _)) = lookup_epoch(keys, ver.epoch)
                        && let Ok(ver_u32) = parse_version_i64(ver.mirror.record_version)
                        && let Err(err) = unwrap_v1_blob_pending(
                            ek_ver,
                            space_id,
                            ver.epoch,
                            "memory_versions",
                            &ver.mirror.record_id,
                            u64::from(ver_u32),
                            &ver.sealed_version,
                            ver_req_env,
                        )
                        && errs.seal_errors.len() < 10
                    {
                        errs.seal_errors.push(format!(
                            "pending memory_versions `{}` v{} envelope failed verification: {err}",
                            ver.mirror.record_id, ver.mirror.record_version
                        ));
                    }
                    if ver.mirror.recorded_until.is_none() {
                        *current_ver_count.entry(lookup.clone()).or_insert(0) += 1;
                        if let Ok(vn) = parse_version_i64(ver.mirror.record_version) {
                            current_ver_num.insert(lookup, vn);
                        }
                    }
                }
                Err(err) => {
                    if errs.seal_errors.len() < 10 {
                        errs.seal_errors.push(format!(
                            "pending memory_versions row failed verification: {err}"
                        ));
                    }
                }
            }
            continue;
        }
        let Some((key_mirror, rk)) = live_keys.get(&lookup) else {
            if errs.seal_errors.len() < 10 {
                errs.seal_errors
                    .push("memory_versions row has no matching memory_keys entry".to_owned());
            }
            continue;
        };
        match open_memory_version_row(&row, 0, space_id, keys, rk) {
            Ok(ver) => {
                if ver.mirror.access.is_empty() && errs.access_errors.len() < 10 {
                    errs.access_errors.push(format!(
                        "memory version {} v{}",
                        ver.mirror.record_id, ver.mirror.record_version
                    ));
                }
                if (ver.mirror.access != key_mirror.access
                    || ver.mirror.record_id != key_mirror.record_id)
                    && errs.access_errors.len() < 10
                {
                    errs.access_errors.push(format!(
                        "memory version {} v{} disagrees with memory_keys mirror",
                        ver.mirror.record_id, ver.mirror.record_version
                    ));
                }
                if let Some((rec, _)) = live_recs.get(&lookup) {
                    if ver.mirror.access != rec.mirror.access && errs.access_errors.len() < 10 {
                        errs.access_errors.push(format!(
                            "memory version {} v{} disagrees with memory_records mirror",
                            ver.mirror.record_id, ver.mirror.record_version
                        ));
                    }
                    if let Err(err) =
                        super::codec::open_full_version(space_id, &rec.mirror.owner, &ver, rk)
                        && errs.seal_errors.len() < 10
                    {
                        errs.seal_errors.push(format!(
                            "memory_versions `{}` v{} failed verification: {err}",
                            ver.mirror.record_id, ver.mirror.record_version
                        ));
                    }
                }
                if ver.mirror.recorded_until.is_none() {
                    *current_ver_count.entry(lookup.clone()).or_insert(0) += 1;
                    if let Ok(vn) = parse_version_i64(ver.mirror.record_version) {
                        current_ver_num.insert(lookup.clone(), vn);
                    }
                }
                live_versions.insert((lookup, ver.mirror.record_version), ver);
            }
            Err(err) => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors
                        .push(format!("memory_versions row failed verification: {err}"));
                }
            }
        }
    }

    // 3b. Every record (live or pending) must have exactly one current version.
    for (lookup, (rec, _)) in &live_recs {
        let count = current_ver_count.get(lookup).copied().unwrap_or(0);
        if count != 1 && errs.seal_errors.len() < 10 {
            errs.seal_errors.push(format!(
                "memory record `{}` has {count} current versions (expected 1)",
                rec.mirror.record_id
            ));
        }
    }
    for (lookup, rec_m) in &pending_recs {
        let count = current_ver_count.get(lookup).copied().unwrap_or(0);
        if count != 1 && errs.seal_errors.len() < 10 {
            errs.seal_errors.push(format!(
                "pending memory record `{}` has {count} current versions (expected 1)",
                rec_m.record_id
            ));
        }
    }

    // 3c. Verify `memory_terms` rows against every live version's authenticated body, partition,
    //     epoch, access set, token coverage, and power-of-2 padding shape.
    type TermRowData = (Vec<u8>, u64, Vec<Vec<u8>>, Vec<Vec<u8>>, Vec<Vec<u8>>);
    let term_rows = tx
        .query(
            &format!(
                "SELECT record_lookup, record_version, column_idx, partition_id, epoch, \
                        access, terms, prefixes \
                 FROM {s}.memory_terms"
            ),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut terms_map: HashMap<(Vec<u8>, i64, i16), TermRowData> =
        HashMap::with_capacity(term_rows.len());
    for row in term_rows {
        let lookup: Vec<u8> = row.get(0);
        let ver_num: i64 = row.get(1);
        let col_idx: i16 = row.get(2);
        let pid: Vec<u8> = row.get(3);
        let ep = match parse_epoch_i64(row.get(4)) {
            Ok(e) => e,
            Err(err) => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors
                        .push(format!("memory_terms row invalid epoch: {err}"));
                }
                continue;
            }
        };
        let access_col: Vec<Vec<u8>> = row.get(5);
        let terms_col: Vec<Vec<u8>> = row.get(6);
        let prefixes_col: Vec<Vec<u8>> = row.get(7);
        if !live_versions.contains_key(&(lookup.clone(), ver_num)) || !(0..=2).contains(&col_idx) {
            if errs.seal_errors.len() < 10 {
                errs.seal_errors.push(format!(
                    "stray memory_terms row for version {ver_num} col {col_idx}"
                ));
            }
            continue;
        }
        terms_map.insert(
            (lookup, ver_num, col_idx),
            (pid, ep, access_col, terms_col, prefixes_col),
        );
    }

    for ((lookup, ver_num), ver) in &live_versions {
        let Some((rec, cols)) = live_recs.get(lookup) else {
            continue;
        };
        let Ok((_, lk)) = lookup_epoch(keys, ver.epoch) else {
            continue;
        };
        let expected_pid = partition_id_lookup(lk, &rec.mirror.access);
        let expected_access = access_lookups(lk, &rec.mirror.access);
        let pk = derive_partition_lookup_key(lk, &rec.mirror.access);

        for (idx, col_toks) in cols.iter().enumerate() {
            let col_idx = i16::try_from(idx).unwrap_or(0);
            let Some((pid, ep, access_col, stored_terms, stored_prefixes)) =
                terms_map.get(&(lookup.clone(), *ver_num, col_idx))
            else {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors.push(format!(
                        "memory_terms missing for `{}` v{ver_num} col {col_idx}",
                        rec.mirror.record_id
                    ));
                }
                continue;
            };
            if *pid != expected_pid || *ep != ver.epoch {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors.push(format!(
                        "memory_terms `{}` v{ver_num} col {col_idx} partition/epoch mismatch",
                        rec.mirror.record_id
                    ));
                }
                continue;
            }
            if *access_col != expected_access && errs.access_errors.len() < 10 {
                errs.access_errors.push(format!(
                    "memory_terms `{}` v{ver_num} col {col_idx} access mismatch",
                    rec.mirror.record_id
                ));
            }

            let mut term_set: BTreeSet<&str> = BTreeSet::new();
            let mut prefix_set: BTreeSet<String> = BTreeSet::new();
            for tok in col_toks {
                if tok.is_empty() {
                    continue;
                }
                term_set.insert(tok.as_str());
                let mut prefix = String::new();
                for (i, ch) in tok.chars().enumerate() {
                    if i >= MAX_INDEXED_PREFIX_CHARS {
                        break;
                    }
                    prefix.push(ch);
                    prefix_set.insert(prefix.clone());
                }
            }
            let expected_terms: Vec<Vec<u8>> = term_set
                .into_iter()
                .map(|t| partition_lookup_value(&pk, LookupDomain::MemoryTerm, t.as_bytes()))
                .collect();
            let expected_prefixes: Vec<Vec<u8>> = prefix_set
                .into_iter()
                .map(|p| partition_lookup_value(&pk, LookupDomain::MemoryPrefix, p.as_bytes()))
                .collect();
            if let Err(msg) = verify_padded_term_array(&expected_terms, stored_terms)
                && errs.seal_errors.len() < 10
            {
                errs.seal_errors.push(format!(
                    "memory_terms `{}` v{ver_num} col {col_idx} terms invalid: {msg}",
                    rec.mirror.record_id
                ));
            }
            if let Err(msg) = verify_padded_term_array(&expected_prefixes, stored_prefixes)
                && errs.seal_errors.len() < 10
            {
                errs.seal_errors.push(format!(
                    "memory_terms `{}` v{ver_num} col {col_idx} prefixes invalid: {msg}",
                    rec.mirror.record_id
                ));
            }
        }
    }

    // 4. Memory changes (dense 1..=head.memory_rev).
    let ch_rows = tx
        .query(
            &format!("SELECT {CHANGE_SELECT} FROM {s}.memory_changes ORDER BY rev ASC"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut expected_rev: Rev = 1;
    let mut max_seen_rev: Rev = 0;
    for row in ch_rows {
        match open_memory_change_row(&row, space_id, keys) {
            Ok((ch, mirror, _)) => {
                if ch.rev != expected_rev && errs.log_errors.len() < 10 {
                    errs.log_errors.push(format!(
                        "memory change log gap: expected rev {expected_rev}, found rev {}",
                        ch.rev
                    ));
                }
                expected_rev = ch.rev.saturating_add(1);
                max_seen_rev = ch.rev;
                if mirror.access.is_empty() && errs.access_errors.len() < 10 {
                    errs.access_errors.push(format!("memory change {}", ch.rev));
                }
            }
            Err(err) => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors
                        .push(format!("memory_changes row failed verification: {err}"));
                }
            }
        }
    }
    if max_seen_rev != head.memory_rev && errs.log_errors.len() < 10 {
        errs.log_errors.push(format!(
            "head.memory_rev ({}) disagrees with memory_changes max rev ({max_seen_rev})",
            head.memory_rev
        ));
    }

    // 5. Markers (including `erase_target` 1-to-1 coverage and version/access parity), erase
    //    requests, and outbox.
    type EraseTargetInfo = (String, u32, Vec<String>, Option<String>, Option<String>);
    let mut erase_targets_by_id: HashMap<String, EraseTargetInfo> = HashMap::new();
    let marker_rows = tx
        .query(
            &format!("SELECT {MARKER_SELECT} FROM {s}.memory_markers"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in marker_rows {
        match open_marker_row(&row, space_id, keys) {
            Ok((
                _,
                MemoryMarkerPayload::EraseTarget {
                    record_id,
                    owner,
                    latest_version,
                    access,
                    capture_key,
                    agent_id,
                },
            )) => {
                if erase_targets_by_id
                    .insert(
                        record_id.clone(),
                        (owner, latest_version, access, capture_key, agent_id),
                    )
                    .is_some()
                    && errs.seal_errors.len() < 10
                {
                    errs.seal_errors
                        .push(format!("duplicate erase_target marker for `{record_id}`"));
                }
            }
            Ok(_) => {}
            Err(err) => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors
                        .push(format!("memory_markers row failed verification: {err}"));
                }
            }
        }
    }
    let all_mirrors = live_recs
        .iter()
        .map(|(l, (rec, _))| (l, &rec.mirror))
        .chain(pending_recs.iter());
    for (lookup, rec_m) in all_mirrors {
        match erase_targets_by_id.remove(&rec_m.record_id) {
            None => {
                if errs.seal_errors.len() < 10 {
                    errs.seal_errors.push(format!(
                        "memory record `{}` missing erase_target marker",
                        rec_m.record_id
                    ));
                }
            }
            Some((m_owner, m_ver, m_access, m_cap, m_agent)) => {
                let expected_ver = current_ver_num.get(lookup).copied();
                if expected_ver.is_some_and(|v| v != m_ver) && errs.seal_errors.len() < 10 {
                    errs.seal_errors.push(format!(
                        "erase_target marker for `{}` is stale (v{m_ver} != current v{})",
                        rec_m.record_id,
                        expected_ver.unwrap_or(0)
                    ));
                }
                if (m_owner != rec_m.owner
                    || m_access != rec_m.access
                    || m_cap != rec_m.capture_key
                    || m_agent != rec_m.agent_id)
                    && errs.access_errors.len() < 10
                {
                    errs.access_errors.push(format!(
                        "erase_target marker for `{}` disagrees with record mirror",
                        rec_m.record_id
                    ));
                }
            }
        }
    }
    for stray_id in erase_targets_by_id.keys() {
        if errs.seal_errors.len() < 10 {
            errs.seal_errors.push(format!(
                "stray erase_target marker for absent memory record `{stray_id}`"
            ));
        }
    }

    let req_rows = tx
        .query(
            &format!("SELECT {ERASE_REQ_SELECT} FROM {s}.memory_erase_requests"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in req_rows {
        if let Err(err) = open_erase_request_row(&row, space_id, keys)
            && errs.seal_errors.len() < 10
        {
            errs.seal_errors.push(format!(
                "memory_erase_requests row failed verification: {err}"
            ));
        }
    }

    let outbox_rows = tx
        .query(
            &format!("SELECT {OUTBOX_SELECT} FROM {s}.memory_erasure_outbox"),
            &[],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in outbox_rows {
        if let Err(err) = open_outbox_row(&row, space_id, keys)
            && errs.seal_errors.len() < 10
        {
            errs.seal_errors.push(format!(
                "memory_erasure_outbox row failed verification: {err}"
            ));
        }
    }

    Ok(errs)
}
