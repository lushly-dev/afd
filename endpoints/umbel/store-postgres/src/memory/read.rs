//! PostgreSQL memory store read paths: `get`, `history`, `list`, `left_out`, `changes`, `head`,
//! `usage`, and `counts` (phase 6 specification, section 4.9; phase 3 section 5.2).

use std::collections::{HashMap, HashSet};

use tokio_postgres::Transaction;
use umbel_store::memory::{
    AsOf, ClassCounts, LeftOut, MAX_MEMORY_CHANGES_LIMIT, MAX_MEMORY_LIST_LIMIT, MemoryChange,
    MemoryCounts, MemoryCursor, MemoryList, MemoryMeta, MemoryPage, MemoryRecord, MemoryUsage,
    Millis, ProjectMatch, PushFilter, ReadFlags, ScopeQuery, check_limit, refuse_derivation,
};
use umbel_store::{AccessSet, Authority, MemoryClass, ReaderFilter, Rev, StoreError};

use crate::error::{map_pg_error, map_pool_error};
use crate::seal::{LookupDomain, lookup_value, partition_lookup_value};
use crate::space::{EpochKeyMap, MAX_EPOCH_RETRIES, rev_to_i64, sorted_epochs};
use crate::tx::{TxAccess, begin_read_tx};

use super::codec::{
    CHANGE_SELECT, KEY_SELECT, OpenedKeyRow, PARTITION_SELECT, RECORD_COL_COUNT,
    RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED, VerifiedPartition, all_epoch_lookups,
    assemble_memory_meta, assemble_memory_record, is_pending_mirror,
    load_keys_by_lookup_for_reader, lookup_epoch, open_full_version, open_memory_change_row,
    open_memory_record_row, open_memory_version_row, open_partition_row, open_pending_record_row,
    open_pending_version_row, open_record_body, parse_class, parse_version_i64,
    try_open_memory_key_row,
};
use super::write::usage_and_oldest_in_tx;
use super::{PgMemoryStore, require_provisioned};

/// Maximum partitions processed per SQL statement chunk (section 4.9).
pub(crate) const PARTITION_CHUNK_SIZE: usize = 512;

/// Extract bound reader lookup tokens from `TxAccess::Read` (refuses non-Read contexts).
pub(crate) fn reader_tokens_from_access(tx_access: &TxAccess) -> Result<&[Vec<u8>], StoreError> {
    match tx_access {
        TxAccess::Read(tokens) => Ok(tokens.as_slice()),
        _ => Err(StoreError::invalid(
            "memory read requires a reader access token list",
        )),
    }
}

/// Load and verify all readable partitions from `memory_partitions` in the caller's transaction,
/// enforcing BOTH forced RLS and an explicit bound `access && $reader` predicate.
pub(crate) async fn load_readable_partitions(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    reader_tokens: &[Vec<u8>],
) -> Result<Vec<VerifiedPartition>, StoreError> {
    if reader_tokens.is_empty() {
        return Ok(Vec::new());
    }
    let rows = tx
        .query(
            &format!(
                "SELECT {PARTITION_SELECT} FROM {s}.memory_partitions \
                 WHERE access OPERATOR(pg_catalog.&&) $1"
            ),
            &[&reader_tokens],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(open_partition_row(&row, space_id, keys)?);
    }
    Ok(out)
}

/// Look up the latest authoring actor for `(record_id, record_version)` from `memory_changes`.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn load_trace_principal(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    reader_tokens: &[Vec<u8>],
    record_id: &str,
    record_version: u32,
) -> Result<Option<String>, StoreError> {
    let mut map = load_trace_principals_batch(
        tx,
        s,
        space_id,
        keys,
        live_epochs,
        reader_tokens,
        &[(record_id.to_owned(), record_version)],
    )
    .await?;
    Ok(map.remove(&(record_id.to_owned(), record_version)))
}

/// Batch lookup of authoring actors for a set of `(record_id, record_version)` pairs in ONE SQL
/// statement, enforcing BOTH forced RLS and explicit bound `access && $reader`.
pub(crate) async fn load_trace_principals_batch(
    tx: &Transaction<'_>,
    s: &str,
    space_id: &str,
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    reader_tokens: &[Vec<u8>],
    targets: &[(String, u32)],
) -> Result<HashMap<(String, u32), String>, StoreError> {
    let mut out: HashMap<(String, u32), String> = HashMap::new();
    if targets.is_empty() || reader_tokens.is_empty() {
        return Ok(out);
    }
    let mut target_set: HashSet<(&str, u32)> = HashSet::with_capacity(targets.len());
    let mut unique_ids: Vec<&str> = Vec::with_capacity(targets.len());
    let mut seen_ids: HashSet<&str> = HashSet::with_capacity(targets.len());
    for (id, ver) in targets {
        target_set.insert((id.as_str(), *ver));
        if seen_ids.insert(id.as_str()) {
            unique_ids.push(id.as_str());
        }
    }
    let mut lookups = Vec::with_capacity(unique_ids.len() * live_epochs.len());
    for id in unique_ids {
        lookups.extend(all_epoch_lookups(
            keys,
            live_epochs,
            LookupDomain::MemoryRecord,
            id.as_bytes(),
        )?);
    }
    let rows = tx
        .query(
            &format!(
                "SELECT {CHANGE_SELECT} FROM {s}.memory_changes \
                 WHERE record_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND access OPERATOR(pg_catalog.&&) $2 \
                   AND kind OPERATOR(pg_catalog.=) ANY(ARRAY['created', 'invalidated', 'confirmed']) \
                 ORDER BY rev DESC"
            ),
            &[&lookups, &reader_tokens],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for row in rows {
        let (_, mirror, payload) = open_memory_change_row(&row, space_id, keys)?;
        let ver = parse_version_i64(mirror.record_version)?;
        if target_set.contains(&(mirror.record_id.as_str(), ver))
            && let Some(principal) = payload.principal
        {
            out.entry((mirror.record_id, ver)).or_insert(principal);
        }
    }
    Ok(out)
}

/// Precomputed per-partition filter parameters for a chunk of up to 512 partitions.
pub(crate) struct PartitionFilterArrays {
    pub(crate) pids: Vec<Vec<u8>>,
    pub(crate) projects: Vec<Option<Vec<u8>>>,
    pub(crate) agent_ids: Vec<Option<Vec<u8>>>,
    pub(crate) sessions: Vec<Option<Vec<u8>>>,
    /// Per required tag (index `t`), a vector of length `pids.len()` holding `tag_lookup` for
    /// each partition in the chunk.
    pub(crate) tag_columns: Vec<Vec<Vec<u8>>>,
}

pub(crate) fn build_partition_filter_arrays(
    chunk: &[VerifiedPartition],
    scope: &ScopeQuery,
    tags: &[String],
) -> PartitionFilterArrays {
    let n = chunk.len();
    let mut pids = Vec::with_capacity(n);
    let mut projects = Vec::with_capacity(n);
    let mut agent_ids = Vec::with_capacity(n);
    let mut sessions = Vec::with_capacity(n);
    let mut tag_columns: Vec<Vec<Vec<u8>>> =
        (0..tags.len()).map(|_| Vec::with_capacity(n)).collect();

    let proj_str = match &scope.project {
        ProjectMatch::Any => None,
        ProjectMatch::Exact(p) | ProjectMatch::ExactOrUnset(p) => Some(p.as_str()),
    };

    for part in chunk {
        pids.push(part.partition_id.clone());
        projects.push(proj_str.map(|p| {
            partition_lookup_value(
                &part.partition_key,
                LookupDomain::MemoryScopeProject,
                p.as_bytes(),
            )
        }));
        agent_ids.push(scope.agent.as_deref().map(|a| {
            partition_lookup_value(
                &part.partition_key,
                LookupDomain::MemoryScopeAgentId,
                a.as_bytes(),
            )
        }));
        sessions.push(scope.session.as_deref().map(|sess| {
            partition_lookup_value(
                &part.partition_key,
                LookupDomain::MemoryScopeSession,
                sess.as_bytes(),
            )
        }));
        for (i, tag) in tags.iter().enumerate() {
            tag_columns[i].push(partition_lookup_value(
                &part.partition_key,
                LookupDomain::MemoryTag,
                tag.as_bytes(),
            ));
        }
    }

    PartitionFilterArrays {
        pids,
        projects,
        agent_ids,
        sessions,
        tag_columns,
    }
}

/// Build space-keyed `owner_lookup` values for `scope.principal` + `scope.equivalents` across all
/// live epochs.
pub(crate) fn owner_scope_lookups(
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    scope: &ScopeQuery,
) -> Result<Option<Vec<Vec<u8>>>, StoreError> {
    let Some(principal) = scope.principal.as_deref() else {
        return Ok(None);
    };
    let mut out = Vec::new();
    for &ep in live_epochs {
        let (_, lk) = lookup_epoch(keys, ep)?;
        out.push(lookup_value(lk, LookupDomain::Owner, principal.as_bytes()));
        for eq in &scope.equivalents {
            out.push(lookup_value(lk, LookupDomain::Owner, eq.as_bytes()));
        }
    }
    Ok(Some(out))
}

/// Build space-keyed `owner_lookup` values for `push.caller` across all live epochs.
pub(crate) fn caller_owner_lookups(
    keys: &EpochKeyMap,
    live_epochs: &[u64],
    caller: &str,
) -> Result<Vec<Vec<u8>>, StoreError> {
    all_epoch_lookups(keys, live_epochs, LookupDomain::Owner, caller.as_bytes())
}

/// Push standard memory filter clauses (`as_of`, `flags`, `scope`, `classes`, `tags`,
/// `authorities`, `push`) onto a dynamic SQL query where `r` is `memory_records`, `v` is
/// `memory_versions`, `$1` holds the bound reader tokens `bytea[]`, and `p` is the
/// `unnest(...) AS p(pid, proj_l, agent_l, sess_l, tag0, ...)` partition lookup CTE/table.
#[allow(clippy::too_many_arguments)]
pub(crate) fn append_memory_where_clauses(
    sql: &mut String,
    params: &mut Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>>,
    as_of: AsOf,
    flags: ReadFlags,
    scope: &ScopeQuery,
    classes: &[MemoryClass],
    tag_count: usize,
    authorities: &[Authority],
    push: Option<&PushFilter>,
    owner_lookups: Option<Vec<Vec<u8>>>,
    push_caller_lookups: Option<Vec<Vec<u8>>>,
) {
    let push_param = |params: &mut Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>>,
                      val: Box<dyn tokio_postgres::types::ToSql + Sync + Send>|
     -> usize {
        params.push(val);
        params.len()
    };

    // Independent explicit reader access check alongside forced RLS (section 4.5), reusing `$1`
    // so `$1` is always referenced even when term filters simplify to `FALSE`.
    sql.push_str(
        " AND r.access OPERATOR(pg_catalog.&&) $1 \
          AND v.access OPERATOR(pg_catalog.&&) $1",
    );

    // Bitemporal `as_of`: recorded_at <= R < recorded_until AND valid_from <= V < valid_until.
    let p_rec = push_param(params, Box::new(as_of.recorded));
    let p_val = push_param(params, Box::new(as_of.valid));
    sql.push_str(&format!(
        " AND v.recorded_at OPERATOR(pg_catalog.<=) ${p_rec} \
          AND (v.recorded_until IS NULL OR v.recorded_until OPERATOR(pg_catalog.>) ${p_rec}) \
          AND v.valid_from OPERATOR(pg_catalog.<=) ${p_val} \
          AND (v.valid_until IS NULL OR v.valid_until OPERATOR(pg_catalog.>) ${p_val})"
    ));

    // Flags & expiry.
    if !flags.include_expired {
        let p_now = push_param(params, Box::new(flags.now));
        sql.push_str(&format!(
            " AND r.expires_at OPERATOR(pg_catalog.>) ${p_now}"
        ));
    }
    if !flags.include_flagged {
        sql.push_str(" AND NOT r.flagged");
    }

    // Scope: project (partition-keyed via p.proj_l).
    match &scope.project {
        ProjectMatch::Any => {}
        ProjectMatch::Exact(_) => {
            sql.push_str(" AND r.project_lookup OPERATOR(pg_catalog.=) p.proj_l");
        }
        ProjectMatch::ExactOrUnset(_) => {
            sql.push_str(
                " AND (r.project_lookup IS NULL OR r.project_lookup OPERATOR(pg_catalog.=) p.proj_l)",
            );
        }
    }
    // Scope: owner / equivalents (space-keyed).
    if let Some(owners) = owner_lookups {
        let p_owners = push_param(params, Box::new(owners));
        sql.push_str(&format!(
            " AND r.owner_lookup OPERATOR(pg_catalog.=) ANY(${p_owners})"
        ));
    }
    // Scope: agent_id & session (partition-keyed).
    if scope.agent.is_some() {
        sql.push_str(" AND r.agent_id_lookup OPERATOR(pg_catalog.=) p.agent_l");
    }
    if scope.session.is_some() {
        sql.push_str(" AND r.session_lookup OPERATOR(pg_catalog.=) p.sess_l");
    }

    // Classes.
    if !classes.is_empty() {
        let class_strs: Vec<String> = classes.iter().map(|c| c.as_str().to_owned()).collect();
        let p_cls = push_param(params, Box::new(class_strs));
        sql.push_str(&format!(
            " AND r.class OPERATOR(pg_catalog.=) ANY(${p_cls})"
        ));
    }

    // Required tags (every tag in `tags` must appear in `r.tags`).
    for t in 0..tag_count {
        sql.push_str(&format!(
            " AND r.tags OPERATOR(pg_catalog.@>) ARRAY[p.tag_{t}]"
        ));
    }

    // Authorities.
    if !authorities.is_empty() {
        let auth_strs: Vec<String> = authorities.iter().map(|a| a.as_str().to_owned()).collect();
        let p_auth = push_param(params, Box::new(auth_strs));
        sql.push_str(&format!(
            " AND v.authority OPERATOR(pg_catalog.=) ANY(${p_auth})"
        ));
    }

    // Push filter (phase 3 section 9.3).
    if let (Some(pf), Some(caller_l)) = (push, push_caller_lookups) {
        let own_auths: Vec<String> = pf.own.iter().map(|a| a.as_str().to_owned()).collect();
        let foreign_auths: Vec<String> = pf.foreign.iter().map(|a| a.as_str().to_owned()).collect();
        let p_caller = push_param(params, Box::new(caller_l));
        let p_own = push_param(params, Box::new(own_auths));
        let p_foreign = push_param(params, Box::new(foreign_auths));
        sql.push_str(&format!(
            " AND NOT r.flagged \
              AND (CASE WHEN r.owner_lookup OPERATOR(pg_catalog.=) ANY(${p_caller}) \
                        THEN v.authority OPERATOR(pg_catalog.=) ANY(${p_own}) \
                        ELSE v.authority OPERATOR(pg_catalog.=) ANY(${p_foreign}) END)"
        ));
        if !matches!(scope.project, ProjectMatch::Any) {
            let unset_auths: Vec<String> = pf
                .unset_project
                .iter()
                .map(|a| a.as_str().to_owned())
                .collect();
            let p_unset = push_param(params, Box::new(unset_auths));
            sql.push_str(&format!(
                " AND (r.project_lookup IS NOT NULL OR v.authority OPERATOR(pg_catalog.=) ANY(${p_unset}))"
            ));
        }
    }
}

/// Build the `JOIN unnest(...) AS p(pid, proj_l, agent_l, sess_l, tag_0, ...)` SQL fragment and
/// append its array parameters to `params`.
pub(crate) fn push_partition_unnest(
    sql: &mut String,
    params: &mut Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>>,
    arr: PartitionFilterArrays,
) {
    params.push(Box::new(arr.pids));
    let p_pids = params.len();
    params.push(Box::new(arr.projects));
    let p_proj = params.len();
    params.push(Box::new(arr.agent_ids));
    let p_agent = params.len();
    params.push(Box::new(arr.sessions));
    let p_sess = params.len();

    let mut unnest_args = format!(
        "pg_catalog.unnest(${p_pids}::pg_catalog.bytea[]), \
         pg_catalog.unnest(${p_proj}::pg_catalog.bytea[]), \
         pg_catalog.unnest(${p_agent}::pg_catalog.bytea[]), \
         pg_catalog.unnest(${p_sess}::pg_catalog.bytea[])"
    );
    let mut col_names = String::from("pid, proj_l, agent_l, sess_l");
    for (i, col) in arr.tag_columns.into_iter().enumerate() {
        params.push(Box::new(col));
        let p_tag = params.len();
        unnest_args.push_str(&format!(
            ", pg_catalog.unnest(${p_tag}::pg_catalog.bytea[])"
        ));
        col_names.push_str(&format!(", tag_{i}"));
    }
    sql.push_str(&format!(
        " JOIN ROWS FROM ({unnest_args}) AS p({col_names}) \
          ON r.partition_id OPERATOR(pg_catalog.=) p.pid"
    ));
}

impl PgMemoryStore {
    pub(super) fn do_get(
        &self,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
        reader: &ReaderFilter,
    ) -> Result<Option<MemoryRecord>, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        let id_owned = id.to_owned();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let reader_c = reader.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let id_c = id_owned.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let rdr = reader_c.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    if reader_tokens.is_empty() {
                        return Ok(None);
                    }
                    let lookups = all_epoch_lookups(
                        keys,
                        &head.live_epochs,
                        LookupDomain::MemoryRecord,
                        id_c.as_bytes(),
                    )?;
                    let mut sql = format!(
                        "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                     FROM {s}.memory_records r \
                     JOIN {s}.memory_versions v \
                       ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                     WHERE r.record_lookup OPERATOR(pg_catalog.=) ANY($1) \
                       AND r.access OPERATOR(pg_catalog.&&) $2 \
                       AND v.access OPERATOR(pg_catalog.&&) $2 \
                       AND v.recorded_at OPERATOR(pg_catalog.<=) $3 \
                       AND (v.recorded_until IS NULL OR v.recorded_until OPERATOR(pg_catalog.>) $3) \
                       AND v.valid_from OPERATOR(pg_catalog.<=) $4 \
                       AND (v.valid_until IS NULL OR v.valid_until OPERATOR(pg_catalog.>) $4)"
                    );
                    let mut params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>> = vec![
                        Box::new(lookups),
                        Box::new(reader_tokens.to_vec()),
                        Box::new(as_of.recorded),
                        Box::new(as_of.valid),
                    ];
                    if !flags.include_expired {
                        params.push(Box::new(flags.now));
                        let idx = params.len();
                        sql.push_str(&format!(" AND r.expires_at OPERATOR(pg_catalog.>) ${idx}"));
                    }
                    if !flags.include_flagged {
                        sql.push_str(" AND NOT r.flagged");
                    }
                    let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                        params.iter().map(|b| &**b as _).collect();
                    let Some(row) = tx
                        .query_opt(&sql, &refs)
                        .await
                        .map_err(|e| map_pg_error(&e))?
                    else {
                        return Ok(None);
                    };

                    let rec_lookup: Vec<u8> = row.get(0);
                    let key_row = tx
                        .query_opt(
                            &format!(
                                "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                                 WHERE record_lookup OPERATOR(pg_catalog.=) $1 \
                                   AND access OPERATOR(pg_catalog.&&) $2"
                            ),
                            &[&rec_lookup, &reader_tokens],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .ok_or_else(|| StoreError::KeyAbsent { id: id_c.clone() })?;
                    let rk = match try_open_memory_key_row(&key_row, &space_c, keys) {
                        Ok(OpenedKeyRow::Live { rk, .. }) => rk,
                        Ok(OpenedKeyRow::Pending { .. }) => {
                            return Err(StoreError::KeyAbsent { id: id_c.clone() });
                        }
                        Err(StoreError::EpochMissing { .. }) => {
                            return Err(StoreError::SealInvalid { id: id_c.clone() });
                        }
                        Err(err) => return Err(err),
                    };

                    let rec = open_memory_record_row(&row, 0, &space_c, keys, &rk)?;
                    if rec.mirror.record_id != id_c {
                        return Ok(None);
                    }
                    let access = AccessSet::new(rec.mirror.access.clone())?;
                    if !rdr.admits(&access) {
                        return Ok(None);
                    }
                    let ver_row =
                        open_memory_version_row(&row, RECORD_COL_COUNT, &space_c, keys, &rk)?;
                    let body = open_record_body(&space_c, &rec, &rk)?;
                    let full_ver = open_full_version(&space_c, &rec.mirror.owner, &ver_row, &rk)?;
                    let trace_principal = load_trace_principal(
                        tx,
                        &s,
                        &space_c,
                        keys,
                        &head.live_epochs,
                        reader_tokens,
                        &id_c,
                        full_ver.number,
                    )
                    .await?;
                    Ok(Some(assemble_memory_record(
                        &space_c,
                        &rec,
                        full_ver,
                        body,
                        trace_principal,
                    )?))
                })
            })
    }

    pub(super) fn do_history(
        &self,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Vec<MemoryRecord>, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        let id_owned = id.to_owned();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let reader_c = reader.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let id_c = id_owned.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let rdr = reader_c.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    if reader_tokens.is_empty() {
                        return Ok(Vec::new());
                    }
                    let lookups = all_epoch_lookups(
                        keys,
                        &head.live_epochs,
                        LookupDomain::MemoryRecord,
                        id_c.as_bytes(),
                    )?;
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                             FROM {s}.memory_records r \
                             JOIN {s}.memory_versions v \
                               ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                             WHERE r.record_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND r.access OPERATOR(pg_catalog.&&) $2 \
                               AND v.access OPERATOR(pg_catalog.&&) $2 \
                             ORDER BY v.record_version ASC"
                            ),
                            &[&lookups, &reader_tokens],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;
                    if rows.is_empty() {
                        return Ok(Vec::new());
                    }

                    let rec_lookup: Vec<u8> = rows[0].get(0);
                    let key_row = tx
                        .query_opt(
                            &format!(
                                "SELECT {KEY_SELECT} FROM {s}.memory_keys \
                                 WHERE record_lookup OPERATOR(pg_catalog.=) $1 \
                                   AND access OPERATOR(pg_catalog.&&) $2"
                            ),
                            &[&rec_lookup, &reader_tokens],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                        .ok_or_else(|| StoreError::KeyAbsent { id: id_c.clone() })?;
                    let rk = match try_open_memory_key_row(&key_row, &space_c, keys) {
                        Ok(OpenedKeyRow::Live { rk, .. }) => rk,
                        Ok(OpenedKeyRow::Pending { .. }) => {
                            return Err(StoreError::KeyAbsent { id: id_c.clone() });
                        }
                        Err(StoreError::EpochMissing { .. }) => {
                            return Err(StoreError::SealInvalid { id: id_c.clone() });
                        }
                        Err(err) => return Err(err),
                    };

                    let rec = open_memory_record_row(&rows[0], 0, &space_c, keys, &rk)?;
                    if rec.mirror.record_id != id_c {
                        return Ok(Vec::new());
                    }
                    let access = AccessSet::new(rec.mirror.access.clone())?;
                    if !rdr.admits(&access) {
                        return Ok(Vec::new());
                    }
                    let body = open_record_body(&space_c, &rec, &rk)?;

                    let mut versions = Vec::with_capacity(rows.len());
                    let mut trace_targets = Vec::with_capacity(rows.len());
                    for row in &rows {
                        let ver_row =
                            open_memory_version_row(row, RECORD_COL_COUNT, &space_c, keys, &rk)?;
                        let full_ver =
                            open_full_version(&space_c, &rec.mirror.owner, &ver_row, &rk)?;
                        trace_targets.push((id_c.clone(), full_ver.number));
                        versions.push(full_ver);
                    }
                    let mut principals = load_trace_principals_batch(
                        tx,
                        &s,
                        &space_c,
                        keys,
                        &head.live_epochs,
                        reader_tokens,
                        &trace_targets,
                    )
                    .await?;
                    let mut out = Vec::with_capacity(versions.len());
                    for full_ver in versions {
                        let trace_principal = principals.remove(&(id_c.clone(), full_ver.number));
                        out.push(assemble_memory_record(
                            &space_c,
                            &rec,
                            full_ver,
                            body.clone(),
                            trace_principal,
                        )?);
                    }
                    Ok(out)
                })
            })
    }

    pub(super) fn do_list(
        &self,
        query: &MemoryList,
        reader: &ReaderFilter,
    ) -> Result<MemoryPage, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        check_limit("list", query.limit, MAX_MEMORY_LIST_LIMIT)?;

        let query_c = query.clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let reader_c = reader.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let q = query_c.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let rdr = reader_c.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    let partitions =
                        load_readable_partitions(tx, &s, &space_c, keys, reader_tokens).await?;
                    if partitions.is_empty() {
                        return Ok(MemoryPage {
                            items: Vec::new(),
                            next: None,
                            unreadable: 0,
                        });
                    }

                    let owner_l = owner_scope_lookups(keys, &head.live_epochs, &q.scope)?;
                    let push_caller_l = match &q.push {
                        Some(pf) => {
                            Some(caller_owner_lookups(keys, &head.live_epochs, &pf.caller)?)
                        }
                        None => None,
                    };

                    // Progressive bounded fetch per partition chunk: fetch in descending
                    // `recorded_at` order using `LIMIT`, expanding only if boundary ties or
                    // cursor filtering require additional rows.
                    let limit = q.limit as usize;
                    let mut chunk_limit: i64 = (i64::from(q.limit) + 1).max(64);
                    let mut opened: Vec<MemoryMeta> = Vec::new();
                    let mut unreadable: u64;
                    let mut saw_more_in_db: bool;

                    loop {
                        let mut matched_rows = Vec::new();
                        let mut any_chunk_hit_limit = false;
                        let mut max_truncated_ts: Option<i64> = None;
                        for chunk in partitions.chunks(PARTITION_CHUNK_SIZE) {
                            let arr = build_partition_filter_arrays(chunk, &q.scope, &q.tags);
                            let mut sql = format!(
                                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                                 FROM {s}.memory_records r \
                                 JOIN {s}.memory_versions v \
                                   ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup"
                            );
                            let mut params: Vec<
                                Box<dyn tokio_postgres::types::ToSql + Sync + Send>,
                            > = vec![Box::new(reader_tokens.to_vec())];
                            push_partition_unnest(&mut sql, &mut params, arr);
                            sql.push_str(" WHERE TRUE");
                            append_memory_where_clauses(
                                &mut sql,
                                &mut params,
                                q.as_of,
                                q.flags,
                                &q.scope,
                                &q.classes,
                                q.tags.len(),
                                &q.authorities,
                                q.push.as_ref(),
                                owner_l.clone(),
                                push_caller_l.clone(),
                            );
                            if let Some(after) = &q.after {
                                params.push(Box::new(after.recorded_at));
                                let idx = params.len();
                                sql.push_str(&format!(
                                    " AND v.recorded_at OPERATOR(pg_catalog.<=) ${idx}"
                                ));
                            }
                            params.push(Box::new(chunk_limit));
                            let lim_idx = params.len();
                            sql.push_str(&format!(
                                " ORDER BY v.recorded_at DESC, r.record_lookup ASC LIMIT ${lim_idx}"
                            ));
                            let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                                params.iter().map(|b| &**b as _).collect();
                            let rows = tx.query(&sql, &refs).await.map_err(|e| map_pg_error(&e))?;
                            if rows.len() as i64 >= chunk_limit {
                                any_chunk_hit_limit = true;
                                if let Some(last) = rows.last() {
                                    let last_ts: i64 = last.get(RECORD_COL_COUNT + 6);
                                    max_truncated_ts = Some(
                                        max_truncated_ts.map_or(last_ts, |cur| cur.max(last_ts)),
                                    );
                                }
                            }
                            matched_rows.extend(rows);
                        }

                        matched_rows.sort_by(|a, b| {
                            let ra: i64 = a.get(RECORD_COL_COUNT + 6);
                            let rb: i64 = b.get(RECORD_COL_COUNT + 6);
                            rb.cmp(&ra)
                        });

                        let lookups: Vec<Vec<u8>> = matched_rows.iter().map(|r| r.get(0)).collect();
                        let key_map = load_keys_by_lookup_for_reader(
                            tx,
                            &s,
                            &space_c,
                            keys,
                            &lookups,
                            reader_tokens,
                        )
                        .await?;

                        opened.clear();
                        unreadable = 0;
                        saw_more_in_db = any_chunk_hit_limit;

                        let mut idx = 0usize;
                        let mut boundary_ts_complete = true;
                        while idx < matched_rows.len() {
                            let group_ts: i64 = matched_rows[idx].get(RECORD_COL_COUNT + 6);
                            let mut end = idx + 1;
                            while end < matched_rows.len()
                                && matched_rows[end].get::<_, i64>(RECORD_COL_COUNT + 6) == group_ts
                            {
                                end += 1;
                            }
                            if opened.len() > limit {
                                saw_more_in_db = true;
                                break;
                            }
                            // Any row at or below a truncated chunk's cutoff timestamp may sit
                            // behind unfetched rows in that chunk; widen `chunk_limit` before
                            // accepting rows from this timestamp downward.
                            if let Some(cut) = max_truncated_ts
                                && group_ts <= cut
                            {
                                boundary_ts_complete = false;
                                if chunk_limit < 1_000_000 {
                                    break;
                                }
                            }
                            for row in &matched_rows[idx..end] {
                                let rec_lookup: Vec<u8> = row.get(0);
                                let rec_mirror_blob: Vec<u8> = row.get(21);
                                if is_pending_mirror(&rec_mirror_blob) {
                                    let rec = open_pending_record_row(row, 0, &space_c, keys)?;
                                    let _ver = open_pending_version_row(
                                        row,
                                        RECORD_COL_COUNT,
                                        &space_c,
                                        keys,
                                    )?;
                                    let access = AccessSet::new(rec.mirror.access.clone())?;
                                    if rdr.admits(&access) {
                                        unreadable += 1;
                                    }
                                    continue;
                                }
                                let Some((_, _, rk)) = key_map.get(&rec_lookup) else {
                                    return Err(StoreError::Corrupt(
                                        "missing or unreadable record key for non-pending memory record during list"
                                            .to_owned(),
                                    ));
                                };
                                let rec = open_memory_record_row(row, 0, &space_c, keys, rk)?;
                                let access = AccessSet::new(rec.mirror.access.clone())?;
                                if !rdr.admits(&access) {
                                    continue;
                                }
                                let ver = open_memory_version_row(
                                    row,
                                    RECORD_COL_COUNT,
                                    &space_c,
                                    keys,
                                    rk,
                                )?;
                                let body = open_record_body(&space_c, &rec, rk)?;
                                let meta = assemble_memory_meta(&space_c, &rec, &ver, body)?;
                                if let Some(after) = &q.after {
                                    let past = meta.recorded_at < after.recorded_at
                                        || (meta.recorded_at == after.recorded_at
                                            && meta.id > after.id);
                                    if !past {
                                        continue;
                                    }
                                }
                                opened.push(meta);
                            }
                            if end == matched_rows.len() && any_chunk_hit_limit {
                                boundary_ts_complete = false;
                            }
                            idx = end;
                        }

                        if !any_chunk_hit_limit
                            || (opened.len() > limit && boundary_ts_complete)
                            || chunk_limit >= 1_000_000
                        {
                            break;
                        }
                        chunk_limit = chunk_limit.saturating_mul(4);
                    }

                    opened.sort_by(|a, b| {
                        b.recorded_at
                            .cmp(&a.recorded_at)
                            .then_with(|| a.id.cmp(&b.id))
                    });

                    let more = opened.len() > limit || saw_more_in_db;
                    opened.truncate(limit);
                    let next = if more {
                        opened.last().map(|m| MemoryCursor {
                            recorded_at: m.recorded_at,
                            id: m.id.clone(),
                        })
                    } else {
                        None
                    };
                    Ok(MemoryPage {
                        items: opened,
                        next,
                        unreadable,
                    })
                })
            })
    }

    pub(super) fn do_left_out(
        &self,
        scope: &ScopeQuery,
        classes: &[MemoryClass],
        push: &PushFilter,
        as_of: AsOf,
        now: Millis,
        reader: &ReaderFilter,
    ) -> Result<LeftOut, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        let class_list: Vec<MemoryClass> = if classes.is_empty() {
            MemoryClass::ALL.to_vec()
        } else {
            classes.to_vec()
        };
        let scope_c = scope.clone();
        let push_c = push.clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let sc = scope_c.clone();
                let cls = class_list.clone();
                let pf = push_c.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    let mut out = LeftOut::default();
                    for c in &cls {
                        out.by_class.insert(*c, Default::default());
                    }

                    let partitions =
                        load_readable_partitions(tx, &s, &space_c, keys, reader_tokens).await?;
                    if partitions.is_empty() {
                        return Ok(out);
                    }

                    let owner_l = owner_scope_lookups(keys, &head.live_epochs, &sc)?;

                    for chunk in partitions.chunks(PARTITION_CHUNK_SIZE) {
                        let arr = build_partition_filter_arrays(chunk, &sc, &[]);
                        let mut sql = format!(
                            "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                             FROM {s}.memory_records r \
                             JOIN {s}.memory_versions v \
                               ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup"
                        );
                        let mut params: Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>> =
                            vec![Box::new(reader_tokens.to_vec())];
                        push_partition_unnest(&mut sql, &mut params, arr);
                        sql.push_str(" WHERE TRUE");
                        let flags = ReadFlags {
                            now,
                            include_expired: false,
                            include_flagged: true,
                        };
                        append_memory_where_clauses(
                            &mut sql,
                            &mut params,
                            as_of,
                            flags,
                            &sc,
                            &cls,
                            0,
                            &[],
                            None,
                            owner_l.clone(),
                            None,
                        );
                        let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                            params.iter().map(|b| &**b as _).collect();
                        let rows = tx.query(&sql, &refs).await.map_err(|e| map_pg_error(&e))?;
                        let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
                        let key_map = load_keys_by_lookup_for_reader(
                            tx,
                            &s,
                            &space_c,
                            keys,
                            &lookups,
                            reader_tokens,
                        )
                        .await?;

                        // Authenticate mirrors (never decrypting `sealed_record` / `sealed_version`
                        // bodies; pending rows authenticate via their epoch-sealed pending mirrors).
                        for row in &rows {
                            let rec_lookup: Vec<u8> = row.get(0);
                            let rec_sm: Vec<u8> = row.get(21);
                            let (rec, ver) = if is_pending_mirror(&rec_sm) {
                                (
                                    open_pending_record_row(row, 0, &space_c, keys)?,
                                    open_pending_version_row(
                                        row,
                                        RECORD_COL_COUNT,
                                        &space_c,
                                        keys,
                                    )?,
                                )
                            } else if let Some((_, _, rk)) = key_map.get(&rec_lookup) {
                                (
                                    open_memory_record_row(row, 0, &space_c, keys, rk)?,
                                    open_memory_version_row(
                                        row,
                                        RECORD_COL_COUNT,
                                        &space_c,
                                        keys,
                                        rk,
                                    )?,
                                )
                            } else {
                                return Err(StoreError::Corrupt(
                                    "live memory record missing readable memory_keys entry"
                                        .to_owned(),
                                ));
                            };
                            let class = parse_class(&rec.mirror.class)?;
                            let authority =
                                Authority::parse(&ver.mirror.authority).ok_or_else(|| {
                                    StoreError::Corrupt(format!(
                                        "authority `{}`",
                                        ver.mirror.authority
                                    ))
                                })?;
                            let counts = out.by_class.entry(class).or_default();
                            if rec.mirror.flagged {
                                counts.flagged += 1;
                            } else if !pf.admits(
                                &rec.mirror.owner,
                                authority,
                                rec.mirror.project.as_deref(),
                                &sc.project,
                                false,
                            ) {
                                counts.authority += 1;
                            }
                        }
                    }
                    Ok(out)
                })
            })
    }

    pub(super) fn do_changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        check_limit("changes", limit, MAX_MEMORY_CHANGES_LIMIT)?;
        let after_i64 = rev_to_i64(after)?;
        let limit_i64 = i64::from(limit);
        let trace_owned = trace.map(str::to_owned);
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let tr = trace_owned.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    if reader_tokens.is_empty() {
                        return Ok(Vec::new());
                    }
                    let rows = if let Some(trace_id) = tr {
                        tx.query(
                            &format!(
                                "SELECT {CHANGE_SELECT} FROM {s}.memory_changes \
                                 WHERE rev OPERATOR(pg_catalog.>) $1 \
                                   AND access OPERATOR(pg_catalog.&&) $2 \
                                   AND trace_id OPERATOR(pg_catalog.=) $3 \
                                 ORDER BY rev ASC LIMIT $4"
                            ),
                            &[&after_i64, &reader_tokens, &trace_id, &limit_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                    } else {
                        tx.query(
                            &format!(
                                "SELECT {CHANGE_SELECT} FROM {s}.memory_changes \
                                 WHERE rev OPERATOR(pg_catalog.>) $1 \
                                   AND access OPERATOR(pg_catalog.&&) $2 \
                                 ORDER BY rev ASC LIMIT $3"
                            ),
                            &[&after_i64, &reader_tokens, &limit_i64],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?
                    };
                    let mut out = Vec::with_capacity(rows.len());
                    for row in rows {
                        let (ch, _, _) = open_memory_change_row(&row, &space_c, keys)?;
                        out.push(ch);
                    }
                    Ok(out)
                })
            })
    }

    pub(super) fn do_head(&self) -> Result<Rev, StoreError> {
        umbel_store::blocking::check()?;
        let head = self.ctx.read_head_hint()?;
        require_provisioned(&head)?;
        Ok(head.memory_rev)
    }

    pub(super) fn do_usage(
        &self,
        owner: &str,
        agent: Option<&str>,
        since: Millis,
    ) -> Result<MemoryUsage, StoreError> {
        umbel_store::blocking::check()?;
        let hint = self.ctx.read_head_hint()?;
        require_provisioned(&hint)?;
        let mut keys = self.ctx.preload_epochs(&hint.live_epochs)?;
        let mut preloaded = sorted_epochs(&hint.live_epochs);

        let pool = self.ctx.pool.inner().clone();
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();

        for _ in 0..MAX_EPOCH_RETRIES {
            let pool_c = pool.clone();
            let schema_c = schema.clone();
            let space_c = space_id.clone();
            let keys_c = keys.clone();
            let preloaded_c = preloaded.clone();
            let owner_c = owner.to_owned();
            let agent_c = agent.map(str::to_owned);
            let ctx_c = self.ctx.clone();

            let outcome: Result<MemoryUsage, Vec<u64>> =
                self.ctx.pool.runtime().block_on(async move {
                    let mut client = pool_c.get().await.map_err(|e| map_pool_error(&e))?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = ctx_c.check_readable_head_auth(&tx).await?;
                    require_provisioned(&head)?;
                    let missing: Vec<u64> = head
                        .live_epochs
                        .iter()
                        .copied()
                        .filter(|ep| !preloaded_c.contains(ep))
                        .collect();
                    if !missing.is_empty() {
                        return Ok(Err(missing));
                    }
                    let (usage, _) = usage_and_oldest_in_tx(
                        &tx,
                        schema_c.as_str(),
                        &space_c,
                        &head.live_epochs,
                        &keys_c,
                        &owner_c,
                        agent_c.as_deref(),
                        since,
                        None,
                    )
                    .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(Ok(usage))
                })?;

            match outcome {
                Ok(usage) => return Ok(usage),
                Err(missing) => {
                    self.ctx.ensure_epochs_loaded(&mut keys, &missing)?;
                    preloaded.extend(missing);
                    preloaded.sort_unstable();
                    preloaded.dedup();
                }
            }
        }
        Err(StoreError::Busy)
    }

    pub(super) fn do_counts(
        &self,
        now: Millis,
        expiring_within_ms: Millis,
        reader: &ReaderFilter,
    ) -> Result<MemoryCounts, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let reader_c = reader.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let rdr = reader_c.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    if reader_tokens.is_empty() {
                        return Ok(MemoryCounts::default());
                    }
                    let rows = tx
                        .query(
                            &format!(
                                "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED}, \
                                        EXISTS ( \
                                            SELECT 1 FROM {s}.memory_terms t \
                                            WHERE t.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                              AND t.record_version OPERATOR(pg_catalog.=) v.record_version \
                                              AND t.access OPERATOR(pg_catalog.&&) $1 \
                                        ) AS has_terms \
                                 FROM {s}.memory_records r \
                                 JOIN {s}.memory_versions v \
                                   ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                  AND v.recorded_until IS NULL \
                                 WHERE r.access OPERATOR(pg_catalog.&&) $1 \
                                   AND v.access OPERATOR(pg_catalog.&&) $1"
                            ),
                            &[&reader_tokens],
                        )
                        .await
                        .map_err(|e| map_pg_error(&e))?;

                    let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
                    let key_map = load_keys_by_lookup_for_reader(
                        tx,
                        &s,
                        &space_c,
                        keys,
                        &lookups,
                        reader_tokens,
                    )
                    .await?;
                    let mut out = MemoryCounts::default();

                    for row in &rows {
                        let rec_lookup: Vec<u8> = row.get(0);
                        let has_terms: bool = row.get(RECORD_COL_COUNT + 17);
                        let rec_mirror_blob: Vec<u8> = row.get(21);
                        if is_pending_mirror(&rec_mirror_blob) {
                            let rec = open_pending_record_row(row, 0, &space_c, keys)?;
                            let _ver =
                                open_pending_version_row(row, RECORD_COL_COUNT, &space_c, keys)?;
                            let access = AccessSet::new(rec.mirror.access.clone())?;
                            if rdr.admits(&access) {
                                out.unreadable += 1;
                            }
                            continue;
                        }
                        let Some((_, _, rk)) = key_map.get(&rec_lookup) else {
                            return Err(StoreError::Corrupt(
                                "missing or unreadable record key for non-pending memory record during counts"
                                    .to_owned(),
                            ));
                        };
                        let rec = open_memory_record_row(row, 0, &space_c, keys, rk)?;
                        let access = AccessSet::new(rec.mirror.access.clone())?;
                        if !rdr.admits(&access) {
                            continue;
                        }
                        let ver =
                            open_memory_version_row(row, RECORD_COL_COUNT, &space_c, keys, rk)?;
                        if !has_terms {
                            out.unreadable += 1;
                            continue;
                        }
                        let class = parse_class(&rec.mirror.class)?;
                        let flagged = rec.mirror.flagged;
                        let expires = rec.mirror.expires_at;
                        let valid_from = ver.mirror.valid_from;
                        let valid_until = ver.mirror.valid_until;
                        let c: &mut ClassCounts = out.by_class.entry(class).or_default();
                        if expires <= now {
                            c.expired += 1;
                        } else if valid_until.is_some_and(|u| u <= now) {
                            c.invalidated += 1;
                        } else if valid_from > now {
                            c.not_yet_valid += 1;
                        } else {
                            if flagged {
                                c.flagged += 1;
                            } else {
                                c.live += 1;
                            }
                            if expires <= now.saturating_add(expiring_within_ms) {
                                c.expiring_soon += 1;
                            }
                        }
                    }
                    Ok(out)
                })
            })
    }
}
