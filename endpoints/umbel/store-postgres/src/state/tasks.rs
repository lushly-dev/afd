//! PostgreSQL sealed [`TaskStore`] (phase 6 specification, sections 3.1, 5.3 and 5.4).
//!
//! Stores durable MCP tasks in `<state>.tasks`: owner payloads, commands, spaces, reader digests,
//! lease process names, status, status messages, results and errors live strictly inside
//! `sealed_body` / `sealed_mirror`, while `id_lookup`, epoch-keyed `owner_lookup` and
//! `status_lookup`, timestamps and `lease_until_ms` are plain columns verified against
//! `sealed_mirror` on every read.
//!
//! A `tasks` 1.0 store: it leaves [`TaskStore::keeps_input`] at its default `false`, so a host on
//! it never asks a person in a task. It keeps no [`TaskRecord::input`] (every record it returns
//! holds [`TaskInput::default`]), refuses a new task that carries any, and refuses the changes
//! only asking sends ([`TaskUpdate::InputRequested`], [`TaskUpdate::InputAnswered`],
//! [`TaskUpdate::Working`], [`TaskUpdate::HandlerStarted`]).

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_postgres::Transaction;
use umbel_store::StoreError;
use umbel_store::state::{
    DEFAULT_TASK_RETENTION_MS, StateError, StateResult, TaskAccessCheck, TaskClock,
    TaskCreateOutcome, TaskInput, TaskLease, TaskLimits, TaskRecord, TaskRenewal, TaskStatus,
    TaskStore, TaskUpdate, task_lost_result,
};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex, lookup_value};
use crate::tx::{
    AdvisoryNamespace, TxAccess, TxMode, advisory_lock_key, begin_read_tx, begin_write_tx,
};

use super::mirrors::{TaskCols, TaskMirror};
use super::{
    PgStateContext, StateClockMode, StateHeadRow, effective_now_tx, map_store_to_state,
    open_state_mirror, open_state_value, pk_hex, read_state_head, seal_state_row, share_state_head,
    state_key_candidates,
};

const STORE: &str = "tasks";
const TABLE: &str = "tasks";

/// PostgreSQL-backed durable MCP task store.
#[derive(Debug, Clone)]
pub struct PgTaskStore {
    ctx: PgStateContext,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredLease {
    process: String,
    until_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskBody {
    id: String,
    owner_digest: String,
    owner: Value,
    command: String,
    space: String,
    readers: Vec<String>,
    mutation: bool,
    status: String,
    status_message: Option<String>,
    created_ms: i64,
    updated_ms: i64,
    ttl_ms: u64,
    expires_ms: i64,
    poll_interval_ms: u64,
    cancel_requested: bool,
    lease: Option<StoredLease>,
    result: Option<Value>,
    error: Option<Value>,
}

impl From<&TaskRecord> for TaskBody {
    fn from(r: &TaskRecord) -> Self {
        Self {
            id: r.id.clone(),
            owner_digest: r.owner_digest.clone(),
            owner: r.owner.clone(),
            command: r.command.clone(),
            space: r.space.clone(),
            readers: r.readers.clone(),
            mutation: r.mutation,
            status: r.status.as_str().to_owned(),
            status_message: r.status_message.clone(),
            created_ms: r.created_ms,
            updated_ms: r.updated_ms,
            ttl_ms: r.ttl_ms,
            expires_ms: r.expires_ms,
            poll_interval_ms: r.poll_interval_ms,
            cancel_requested: r.cancel_requested,
            lease: r.lease.as_ref().map(|l| StoredLease {
                process: l.process.clone(),
                until_ms: l.until_ms,
            }),
            result: r.result.clone(),
            error: r.error.clone(),
        }
    }
}

impl TryFrom<TaskBody> for TaskRecord {
    type Error = StoreError;

    fn try_from(b: TaskBody) -> Result<Self, Self::Error> {
        let status = TaskStatus::parse(&b.status)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown task status `{}`", b.status)))?;
        Ok(Self {
            id: b.id,
            owner_digest: b.owner_digest,
            owner: b.owner,
            command: b.command,
            space: b.space,
            readers: b.readers,
            mutation: b.mutation,
            status,
            status_message: b.status_message,
            created_ms: b.created_ms,
            updated_ms: b.updated_ms,
            ttl_ms: b.ttl_ms.max(1),
            expires_ms: b.expires_ms,
            poll_interval_ms: b.poll_interval_ms.max(1),
            cancel_requested: b.cancel_requested,
            lease: b.lease.map(|l| TaskLease {
                process: l.process,
                until_ms: l.until_ms,
            }),
            result: b.result,
            error: b.error,
            input: TaskInput::default(),
        })
    }
}

fn to_i64(value: u64) -> i64 {
    i64::try_from(value).unwrap_or(i64::MAX)
}

fn gone(row: &TaskRecord, now_ms: i64) -> bool {
    now_ms >= row.expires_ms
}

async fn lock_tasks_op(tx: &Transaction<'_>, schema: &str, tag: &str) -> Result<(), StoreError> {
    let (k1, k2) = advisory_lock_key(AdvisoryNamespace::StateOp, &format!("{schema}:tasks:{tag}"));
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

/// Request/reply handle allowing a `'static` async future on [`crate::runtime::PgRuntime`] to
/// sample a borrowed [`TaskClock`] AFTER acquiring PostgreSQL locks (zero `unsafe`).
struct CallerClockHandle {
    request: Box<dyn Fn(tokio::sync::oneshot::Sender<i64>) -> Result<(), StoreError> + Send>,
}

impl CallerClockHandle {
    fn sample(
        &self,
    ) -> impl std::future::Future<Output = Result<i64, StoreError>> + Send + 'static {
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        let sent = (self.request)(reply_tx);
        async move {
            sent?;
            reply_rx
                .await
                .map_err(|_| StoreError::Unavailable { retryable: true })
        }
    }
}

fn block_on_with_clock<F, Fut, T>(
    rt: &crate::runtime::PgRuntime,
    clock: TaskClock<'_>,
    build: F,
) -> Result<T, StoreError>
where
    F: FnOnce(CallerClockHandle) -> Fut,
    Fut: std::future::Future<Output = Result<T, StoreError>> + Send + 'static,
    T: Send + 'static,
{
    enum Event<T> {
        Sample(tokio::sync::oneshot::Sender<i64>),
        Done(Result<T, StoreError>),
    }
    umbel_store::blocking::check()?;
    let (ev_tx, ev_rx) = std::sync::mpsc::channel::<Event<T>>();
    let sample_tx = ev_tx.clone();
    let handle = CallerClockHandle {
        request: Box::new(move |reply| {
            sample_tx
                .send(Event::Sample(reply))
                .map_err(|_| StoreError::Unavailable { retryable: true })
        }),
    };
    let future = build(handle);
    rt.spawn(async move {
        let outcome = future.await;
        let _ = ev_tx.send(Event::Done(outcome));
    })?;
    loop {
        match ev_rx.recv() {
            Ok(Event::Sample(reply)) => {
                let _ = reply.send(clock());
            }
            Ok(Event::Done(res)) => return res,
            Err(_) => return Err(StoreError::Unavailable { retryable: true }),
        }
    }
}

async fn purge_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    now_ms: i64,
) -> Result<u64, StoreError> {
    let s = ctx.schema().as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT id_lookup, owner_lookup, epoch, status_lookup, \
                        created_ms, updated_ms, expires_ms, lease_until_ms, \
                        wrapped_key, sealed_mirror \
                 FROM {s}.{TABLE} \
                 WHERE expires_ms OPERATOR(pg_catalog.<=) $1 \
                 ORDER BY expires_ms ASC, id_lookup ASC \
                 FOR UPDATE SKIP LOCKED"
            ),
            &[&now_ms],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if rows.is_empty() {
        return Ok(0);
    }
    let mut verified_lookups: Vec<Vec<u8>> = Vec::with_capacity(rows.len());
    for row in rows {
        let id_lookup: Vec<u8> = row.get(0);
        let owner_lookup: Vec<u8> = row.get(1);
        let epoch = u64::try_from(row.get::<_, i64>(2))
            .map_err(|_| StoreError::Corrupt("negative tasks epoch".to_owned()))?;
        let status_lookup: Vec<u8> = row.get(3);
        let created_ms: i64 = row.get(4);
        let updated_ms: i64 = row.get(5);
        let expires_ms: i64 = row.get(6);
        let lease_until_ms: Option<i64> = row.get(7);
        let wk: Vec<u8> = row.get(8);
        let sm: Vec<u8> = row.get(9);
        let (_, mirror) =
            open_state_mirror::<TaskMirror>(ctx, epoch, TABLE, &pk_hex(&id_lookup), &wk, &sm)?;
        mirror.verify(TaskCols {
            id_lookup: &id_lookup,
            owner_lookup: &owner_lookup,
            status_lookup: &status_lookup,
            created_ms,
            updated_ms,
            expires_ms,
            lease_until_ms,
        })?;
        verified_lookups.push(id_lookup);
    }
    let removed = tx
        .execute(
            &format!(
                "DELETE FROM {s}.{TABLE} \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&verified_lookups],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    Ok(removed)
}

struct OpenedTaskHeader {
    id_lookup: Vec<u8>,
    owner_lookup: Vec<u8>,
    epoch: u64,
    status_lookup: Vec<u8>,
    created_ms: i64,
    updated_ms: i64,
    expires_ms: i64,
    lease_until_ms: Option<i64>,
    dk: crate::seal::DataKey,
    mirror: TaskMirror,
    sealed_body: Vec<u8>,
}

impl OpenedTaskHeader {
    fn decode_body(
        self,
        ctx: &PgStateContext,
    ) -> Result<(Vec<u8>, Vec<u8>, TaskRecord), StoreError> {
        let raw = open_state_value(
            &self.dk,
            TABLE,
            &self.mirror.id,
            "sealed_body",
            &self.sealed_body,
        )?;
        let body: TaskBody = serde_json::from_slice(&raw)
            .map_err(|e| StoreError::Corrupt(format!("malformed task body: {e}")))?;
        let rec = TaskRecord::try_from(body)?;
        let expected_status_lookup = lookup_value(
            &ctx.epoch_lookup_key(self.epoch)?,
            LookupDomain::TaskStatus,
            rec.status.as_str().as_bytes(),
        );
        if rec.id != self.mirror.id
            || rec.owner_digest != self.mirror.owner_digest
            || rec.status.as_str() != self.mirror.status
            || expected_status_lookup != self.status_lookup
            || rec.created_ms != self.created_ms
            || rec.updated_ms != self.updated_ms
            || rec.expires_ms != self.expires_ms
            || rec.lease.as_ref().map(|l| l.until_ms) != self.lease_until_ms
            || rec.space != self.mirror.space
            || rec.readers != self.mirror.readers
        {
            return Err(StoreError::Corrupt(
                "task body disagrees with verified mirror".to_owned(),
            ));
        }
        Ok((self.id_lookup, self.owner_lookup, rec))
    }
}

fn open_task_header(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
) -> Result<OpenedTaskHeader, StoreError> {
    let id_lookup: Vec<u8> = row.get(0);
    let owner_lookup: Vec<u8> = row.get(1);
    let epoch = u64::try_from(row.get::<_, i64>(2))
        .map_err(|_| StoreError::Corrupt("negative tasks epoch".to_owned()))?;
    let status_lookup: Vec<u8> = row.get(3);
    let created_ms: i64 = row.get(4);
    let updated_ms: i64 = row.get(5);
    let expires_ms: i64 = row.get(6);
    let lease_until_ms: Option<i64> = row.get(7);
    let wk: Vec<u8> = row.get(8);
    let sm: Vec<u8> = row.get(9);
    let sealed_body: Vec<u8> = row.get(10);

    let row_pk = pk_hex(&id_lookup);
    let (dk, mirror) = open_state_mirror::<TaskMirror>(ctx, epoch, TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(TaskCols {
        id_lookup: &id_lookup,
        owner_lookup: &owner_lookup,
        status_lookup: &status_lookup,
        created_ms,
        updated_ms,
        expires_ms,
        lease_until_ms,
    })?;
    Ok(OpenedTaskHeader {
        id_lookup,
        owner_lookup,
        epoch,
        status_lookup,
        created_ms,
        updated_ms,
        expires_ms,
        lease_until_ms,
        dk,
        mirror,
        sealed_body,
    })
}

fn open_task_row(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
) -> Result<(Vec<u8>, Vec<u8>, TaskRecord), StoreError> {
    open_task_header(ctx, row)?.decode_body(ctx)
}

fn epoch_owner_lookups(
    ctx: &PgStateContext,
    live_epochs: &[u64],
    owner_digest: &str,
) -> Result<Vec<Vec<u8>>, StoreError> {
    let mut out = Vec::with_capacity(live_epochs.len());
    for &ep in live_epochs {
        let lk = ctx.epoch_lookup_key(ep)?;
        out.push(lookup_value(
            &lk,
            LookupDomain::TaskOwner,
            owner_digest.as_bytes(),
        ));
    }
    Ok(out)
}

fn epoch_status_lookups(
    ctx: &PgStateContext,
    live_epochs: &[u64],
    status: TaskStatus,
) -> Result<Vec<Vec<u8>>, StoreError> {
    let mut out = Vec::with_capacity(live_epochs.len());
    for &ep in live_epochs {
        let lk = ctx.epoch_lookup_key(ep)?;
        out.push(lookup_value(
            &lk,
            LookupDomain::TaskStatus,
            status.as_str().as_bytes(),
        ));
    }
    Ok(out)
}

async fn write_task_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    id_lookup: &[u8],
    record: &TaskRecord,
    insert_only: bool,
) -> Result<bool, StoreError> {
    let s = ctx.schema().as_str();
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let ek = ctx.epoch_key(epoch)?;
    let epoch_lk = ctx.epoch_lookup_key(epoch)?;
    let owner_lookup = lookup_value(
        &epoch_lk,
        LookupDomain::TaskOwner,
        record.owner_digest.as_bytes(),
    );
    let lease_until_ms = record.lease.as_ref().map(|l| l.until_ms);
    let status = record.status.as_str();
    let status_lookup = lookup_value(&epoch_lk, LookupDomain::TaskStatus, status.as_bytes());
    let row_pk = pk_hex(id_lookup);
    let mirror = TaskMirror {
        id: record.id.clone(),
        id_lookup: row_pk.clone(),
        owner_digest: record.owner_digest.clone(),
        owner_lookup: encode_hex(&owner_lookup),
        status: status.to_owned(),
        status_lookup: encode_hex(&status_lookup),
        created_ms: record.created_ms,
        updated_ms: record.updated_ms,
        expires_ms: record.expires_ms,
        lease_until_ms,
        space: record.space.clone(),
        readers: record.readers.clone(),
    };
    let payload = serde_json::to_vec(&TaskBody::from(record))
        .map_err(|e| StoreError::Corrupt(format!("serialize task body: {e}")))?;
    let (wk, sm, sb) = seal_state_row(
        &ek,
        epoch,
        TABLE,
        &row_pk,
        &record.id,
        "sealed_body",
        &mirror,
        &payload,
        PaddingBucket::Content,
    )?;

    if insert_only {
        let rows = tx
            .execute(
                &format!(
                    "INSERT INTO {s}.{TABLE} \
                     (id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                      expires_ms, lease_until_ms, wrapped_key, sealed_mirror, sealed_body) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
                     ON CONFLICT (id_lookup) DO NOTHING"
                ),
                &[
                    &id_lookup,
                    &owner_lookup,
                    &epoch_i64,
                    &status_lookup,
                    &record.created_ms,
                    &record.updated_ms,
                    &record.expires_ms,
                    &lease_until_ms,
                    &wk,
                    &sm,
                    &sb,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        Ok(rows == 1)
    } else {
        let rows = tx
            .execute(
                &format!(
                    "UPDATE {s}.{TABLE} SET \
                         owner_lookup = $2, \
                         epoch = $3, \
                         status_lookup = $4, \
                         created_ms = $5, \
                         updated_ms = $6, \
                         expires_ms = $7, \
                         lease_until_ms = $8, \
                         wrapped_key = $9, \
                         sealed_mirror = $10, \
                         sealed_body = $11 \
                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &id_lookup,
                    &owner_lookup,
                    &epoch_i64,
                    &status_lookup,
                    &record.created_ms,
                    &record.updated_ms,
                    &record.expires_ms,
                    &lease_until_ms,
                    &wk,
                    &sm,
                    &sb,
                ],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        Ok(rows == 1)
    }
}

async fn read_task_header_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    live_epochs: &[u64],
    id: &str,
    owner_digest: &str,
    for_update: bool,
) -> Result<Option<OpenedTaskHeader>, StoreError> {
    let s = ctx.schema().as_str();
    let (cur, prev) = ctx.state_lookup_keys_consistent()?;
    let (_id_p, id_cands) =
        state_key_candidates(&cur, prev.as_ref(), LookupDomain::TaskId, id.as_bytes());
    let ow_cands = epoch_owner_lookups(ctx, live_epochs, owner_digest)?;
    let suffix = if for_update { " FOR UPDATE" } else { "" };
    let row = tx
        .query_opt(
            &format!(
                "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                        expires_ms, lease_until_ms, wrapped_key, sealed_mirror, sealed_body \
                 FROM {s}.{TABLE} \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND owner_lookup OPERATOR(pg_catalog.=) ANY($2){suffix}"
            ),
            &[&id_cands, &ow_cands],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        Some(r) => {
            let header = open_task_header(ctx, &r)?;
            if header.mirror.id != id || header.mirror.owner_digest != owner_digest {
                return Err(StoreError::Corrupt("task id/owner mismatch".to_owned()));
            }
            Ok(Some(header))
        }
        None => Ok(None),
    }
}

async fn read_task_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    live_epochs: &[u64],
    id: &str,
    owner_digest: &str,
    for_update: bool,
) -> Result<Option<(Vec<u8>, TaskRecord)>, StoreError> {
    match read_task_header_tx(tx, ctx, live_epochs, id, owner_digest, for_update).await? {
        Some(header) => {
            let (id_lk, _ow_lk, rec) = header.decode_body(ctx)?;
            Ok(Some((id_lk, rec)))
        }
        None => Ok(None),
    }
}

fn apply_task_lost(row: &mut TaskRecord, now_ms: i64) {
    let row_ttl_ms = to_i64(row.ttl_ms);
    let elapsed = now_ms.saturating_sub(row.created_ms).max(0);
    let new_ttl_ms = elapsed
        .saturating_add(DEFAULT_TASK_RETENTION_MS)
        .min(row_ttl_ms)
        .max(1);
    let new_expires_ms = row.created_ms.saturating_add(new_ttl_ms);
    row.status = TaskStatus::Completed;
    row.result = Some(task_lost_result(row.mutation));
    row.lease = None;
    row.updated_ms = now_ms;
    row.ttl_ms = u64::try_from(new_ttl_ms).unwrap_or(1).max(1);
    row.expires_ms = new_expires_ms;
}

async fn finish_dead_leases_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    working_cands: &[Vec<u8>],
    now_ms: i64,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let rows = tx
        .query(
            &format!(
                "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                        expires_ms, lease_until_ms, wrapped_key, sealed_mirror, sealed_body \
                 FROM {s}.{TABLE} \
                 WHERE status_lookup OPERATOR(pg_catalog.=) ANY($1) \
                   AND lease_until_ms OPERATOR(pg_catalog.<=) $2 \
                 FOR UPDATE"
            ),
            &[&working_cands, &now_ms],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    for r in rows {
        let (id_lk, _ow_lk, mut rec) = open_task_row(ctx, &r)?;
        if rec.status == TaskStatus::Working
            && rec.lease.as_ref().is_some_and(|l| l.until_ms <= now_ms)
        {
            apply_task_lost(&mut rec, now_ms);
            write_task_tx(tx, ctx, epoch, &id_lk, &rec, false).await?;
        }
    }
    Ok(())
}

/// Open and verify an eviction candidate's mirror (columns as `make_room_tx` selects them), and
/// refuse a candidate whose mirror says it has not finished.
fn verified_finished_mirror(
    ctx: &PgStateContext,
    r: &tokio_postgres::Row,
    what: &str,
) -> Result<TaskMirror, StoreError> {
    let id_lk: Vec<u8> = r.get(0);
    let ow_lk: Vec<u8> = r.get(1);
    let ep = u64::try_from(r.get::<_, i64>(2))
        .map_err(|_| StoreError::Corrupt("negative tasks epoch".to_owned()))?;
    let status_lookup: Vec<u8> = r.get(3);
    let wk: Vec<u8> = r.get(8);
    let sm: Vec<u8> = r.get(9);
    let (_, mirror) = open_state_mirror::<TaskMirror>(ctx, ep, TABLE, &pk_hex(&id_lk), &wk, &sm)?;
    mirror.verify(TaskCols {
        id_lookup: &id_lk,
        owner_lookup: &ow_lk,
        status_lookup: &status_lookup,
        created_ms: r.get(4),
        updated_ms: r.get(5),
        expires_ms: r.get(6),
        lease_until_ms: r.get(7),
    })?;
    let finished = [
        TaskStatus::Completed,
        TaskStatus::Failed,
        TaskStatus::Cancelled,
    ];
    if !finished
        .iter()
        .any(|status| mirror.status == status.as_str())
    {
        return Err(StoreError::Corrupt(format!(
            "{what} has an unfinished mirror under a finished status_lookup"
        )));
    }
    Ok(mirror)
}

async fn make_room_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    head: &StateHeadRow,
    owner_digest: &str,
    owner_cands: &[Vec<u8>],
    limits: TaskLimits,
    now_ms: i64,
) -> Result<Option<TaskCreateOutcome>, StoreError> {
    let s = ctx.schema().as_str();
    let per_owner = to_i64(limits.max_per_owner);
    let total_limit = to_i64(limits.max_total);
    let working_cands = epoch_status_lookups(ctx, &head.live_epochs, TaskStatus::Working)?;
    // Only a finished task is evicted, as on the embedded backend: not one waiting for input.
    let mut finished_cands = Vec::new();
    for status in [
        TaskStatus::Completed,
        TaskStatus::Failed,
        TaskStatus::Cancelled,
    ] {
        finished_cands.extend(epoch_status_lookups(ctx, &head.live_epochs, status)?);
    }

    let owned: i64 = tx
        .query_one(
            &format!(
                "SELECT pg_catalog.count(*) FROM {s}.{TABLE} \
                 WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&owner_cands],
        )
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    let total: i64 = tx
        .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.{TABLE}"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);

    if owned >= per_owner || total >= total_limit {
        finish_dead_leases_tx(tx, ctx, head.current_epoch, &working_cands, now_ms).await?;
    }

    if owned >= per_owner {
        // The owner's finished tasks, oldest first, of which those tied at the oldest `updated_ms`
        // are compared by task id, as on the embedded backend (#4539 row 7), not by the keyed
        // `id_lookup`. Ordered and locked row by row, not filtered on a `min()` subquery: a row a
        // concurrent purge deletes after the subquery read it would leave that filter nothing.
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                            expires_ms, lease_until_ms, wrapped_key, sealed_mirror \
                     FROM {s}.{TABLE} \
                     WHERE owner_lookup OPERATOR(pg_catalog.=) ANY($1) \
                       AND status_lookup OPERATOR(pg_catalog.=) ANY($2) \
                     ORDER BY updated_ms ASC, id_lookup ASC \
                     FOR UPDATE"
                ),
                &[&owner_cands, &finished_cands],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let tied_at: Option<i64> = rows.first().map(|r| r.get(5));
        let mut oldest: Option<(String, Vec<u8>)> = None;
        for r in rows
            .iter()
            .take_while(|r| Some(r.get::<_, i64>(5)) == tied_at)
        {
            let id_lk: Vec<u8> = r.get(0);
            let mirror = verified_finished_mirror(ctx, r, "per-owner eviction candidate")?;
            if mirror.owner_digest != owner_digest {
                return Err(StoreError::Corrupt(
                    "per-owner eviction candidate disagrees with verified mirror".to_owned(),
                ));
            }
            if oldest.as_ref().is_none_or(|(id, _)| mirror.id < *id) {
                oldest = Some((mirror.id, id_lk));
            }
        }
        let Some((_, id_lk)) = oldest else {
            return Ok(Some(TaskCreateOutcome::OwnerLimitReached));
        };
        let removed = tx
            .execute(
                &format!("DELETE FROM {s}.{TABLE} WHERE id_lookup OPERATOR(pg_catalog.=) $1"),
                &[&id_lk],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        if removed != 1 {
            return Ok(Some(TaskCreateOutcome::OwnerLimitReached));
        }
    }

    let total_after: i64 = tx
        .query_one(&format!("SELECT pg_catalog.count(*) FROM {s}.{TABLE}"), &[])
        .await
        .map_err(|e| map_pg_error(&e))?
        .get(0);
    if total_after >= total_limit {
        // Group by logical `owner_digest` from verified mirrors so an owner whose tasks span two
        // live epochs during rotation is counted accurately as one owner.
        let rows = tx
            .query(
                &format!(
                    "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, updated_ms, \
                            expires_ms, lease_until_ms, wrapped_key, sealed_mirror \
                     FROM {s}.{TABLE} \
                     WHERE status_lookup OPERATOR(pg_catalog.=) ANY($1) \
                     ORDER BY id_lookup ASC \
                     FOR UPDATE"
                ),
                &[&finished_cands],
            )
            .await
            .map_err(|e| map_pg_error(&e))?;
        let mut by_owner = std::collections::BTreeMap::<String, Vec<(i64, String, Vec<u8>)>>::new();
        for r in &rows {
            let id_lk: Vec<u8> = r.get(0);
            let updated_ms: i64 = r.get(5);
            let mirror = verified_finished_mirror(ctx, r, "global eviction candidate")?;
            by_owner
                .entry(mirror.owner_digest)
                .or_default()
                .push((updated_ms, mirror.id, id_lk));
        }
        let victim = by_owner
            .into_iter()
            .max_by(|(a_ow, a_list), (b_ow, b_list)| {
                a_list.len().cmp(&b_list.len()).then_with(|| b_ow.cmp(a_ow))
            })
            .and_then(|(_, mut list)| {
                list.sort();
                list.into_iter().next().map(|(_, _, id_lk)| id_lk)
            });
        let made = match victim {
            Some(id_lk) => {
                let removed = tx
                    .execute(
                        &format!(
                            "DELETE FROM {s}.{TABLE} WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                        ),
                        &[&id_lk],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                removed == 1
            }
            None => false,
        };
        if !made {
            return Ok(Some(TaskCreateOutcome::TotalLimitReached));
        }
    }
    Ok(None)
}

impl PgTaskStore {
    /// Construct a [`PgTaskStore`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Read back and decrypt ALL stored tasks sorted by id (for complete destination-set
    /// verification during `store-move --state`).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn snapshot_all(&self) -> StateResult<Vec<TaskRecord>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<Vec<TaskRecord>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, \
                                    updated_ms, expires_ms, lease_until_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.{TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut tasks = Vec::with_capacity(rows.len());
                for r in &rows {
                    let (_id_lk, _ow_lk, rec) = open_task_row(&ctx_bg, r)?;
                    tasks.push(rec);
                }
                tasks.sort_by(|a, b| a.id.cmp(&b.id));
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(tasks)
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import an existing task row verbatim during `store-move --state` (section 6.4).
    /// Idempotent when an identical task record is already stored under `record.id`.
    ///
    /// # Errors
    /// [`StateError`] on conflicting id or database failure.
    pub fn import_task(&self, record: &TaskRecord) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if record.input != TaskInput::default() {
            return Err(StateError::invalid(
                "this store keeps no task input (tasks 1.0): settle or purge local tasks with task-1.1 input state before migrating to PostgreSQL",
            ));
        }
        let rec = record.clone();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            lock_tasks_op(&tx, &s, "create").await?;
            let (cur, prev) = ctx_bg.state_lookup_keys_consistent()?;
            let (id_primary, id_cands) =
                state_key_candidates(&cur, prev.as_ref(), LookupDomain::TaskId, rec.id.as_bytes());
            if let Some(ex_row) = tx
                .query_opt(
                    &format!(
                        "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, \
                                updated_ms, expires_ms, lease_until_ms, wrapped_key, \
                                sealed_mirror, sealed_body \
                         FROM {s}.{TABLE} \
                         WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
                    ),
                    &[&id_cands],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
            {
                let (_, _, existing) = open_task_row(&ctx_bg, &ex_row)?;
                if existing == rec {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(());
                }
                return Err(StoreError::Conflict {
                    current: Some(
                        "the task id is already in use with different content".to_owned(),
                    ),
                });
            }
            if !write_task_tx(&tx, &ctx_bg, head.current_epoch, &id_primary, &rec, true).await? {
                return Err(StoreError::Conflict {
                    current: Some("the task id is already in use".to_owned()),
                });
            }
            super::commit_move_fenced_tx(tx, &ctx_bg).await?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and decrypt one task row by id without expiry filtering (for `store-move --state`
    /// verification).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn read_task_record(&self, id: &str) -> StateResult<Option<TaskRecord>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<Option<TaskRecord>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let (cur, prev) = ctx_bg.state_lookup_keys_consistent()?;
                let (_, cands) = state_key_candidates(
                    &cur,
                    prev.as_ref(),
                    LookupDomain::TaskId,
                    id_owned.as_bytes(),
                );
                let row = tx
                    .query_opt(
                        &format!(
                            "SELECT id_lookup, owner_lookup, epoch, status_lookup, created_ms, \
                                    updated_ms, expires_ms, lease_until_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.{TABLE} WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
                        ),
                        &[&cands],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let out = match row {
                    Some(r) => Some(open_task_row(&ctx_bg, &r)?.2),
                    None => None,
                };
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(out)
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

impl TaskStore for PgTaskStore {
    fn create(
        &self,
        record: &TaskRecord,
        limits: TaskLimits,
        clock: TaskClock<'_>,
    ) -> StateResult<TaskCreateOutcome> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if record.lease.is_none() {
            return Err(StateError::invalid("a new task carries its runner's lease"));
        }
        if record.status != TaskStatus::Working {
            return Err(StateError::invalid("a new task is working"));
        }
        if record.input != TaskInput::default() {
            return Err(StateError::invalid(
                "this store keeps no task input (tasks 1.0): a host on it never asks in a task",
            ));
        }
        let mut rec = record.clone();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<TaskCreateOutcome, StoreError> = block_on_with_clock(
            self.ctx.pool().runtime(),
            clock,
            move |caller_clock| async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;
                lock_tasks_op(&tx, &s, "create").await?;

                let (purge_now, room_now) = match ctx_bg.clock_mode() {
                    // Use PostgreSQL `clock_timestamp()` after acquiring `lock_tasks_op` for purge
                    // and expired-lease room checks, while preserving `rec.created_ms`,
                    // `rec.expires_ms`, and `rec.lease` (sampled in the shared DB clock domain by
                    // `SharedDbClock`) so the stored row matches the `CreateTaskResult` response
                    // and runner deadlines and lock contention never widens retention
                    // (`spec/tasks.md`).
                    StateClockMode::Database => {
                        let db_now = effective_now_tx(&tx, StateClockMode::Database, 0).await?;
                        (db_now, db_now)
                    }
                    // Sample the caller clock AFTER acquiring `lock_tasks_op` so a creator that
                    // waited on lock contention observes leases that expired while it waited
                    // (`TaskStore` contract; Astra B4).
                    StateClockMode::Caller => (rec.created_ms, caller_clock.sample().await?),
                };

                purge_tx(&tx, &ctx_bg, purge_now).await?;
                let (cur, prev) = ctx_bg.state_lookup_keys_consistent()?;
                let (id_primary, id_cands) = state_key_candidates(
                    &cur,
                    prev.as_ref(),
                    LookupDomain::TaskId,
                    rec.id.as_bytes(),
                );
                let exists: bool = tx
                    .query_one(
                        &format!(
                            "SELECT EXISTS (SELECT 1 FROM {s}.{TABLE} \
                             WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1))"
                        ),
                        &[&id_cands],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?
                    .get(0);
                if exists {
                    return Err(StoreError::Conflict {
                        current: Some("the task id is already in use".to_owned()),
                    });
                }

                let owner_cands =
                    epoch_owner_lookups(&ctx_bg, &head.live_epochs, &rec.owner_digest)?;
                if let Some(refused) = make_room_tx(
                    &tx,
                    &ctx_bg,
                    &head,
                    &rec.owner_digest,
                    &owner_cands,
                    limits,
                    room_now,
                )
                .await?
                {
                    // A refusal commits nothing (#4539 row 6): its purge, the leases it settled
                    // as `TASK_LOST` and any finished task it evicted for the other limit roll
                    // back with the transaction, as on the embedded backend.
                    tx.rollback().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(refused);
                }

                rec.status = TaskStatus::Working;
                rec.status_message = None;
                rec.cancel_requested = false;
                rec.result = None;
                rec.error = None;
                if !write_task_tx(&tx, &ctx_bg, head.current_epoch, &id_primary, &rec, true).await?
                {
                    return Err(StoreError::Conflict {
                        current: Some("the task id is already in use".to_owned()),
                    });
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(TaskCreateOutcome::Created)
            },
        );

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn space_of(&self, id: &str, owner_digest: &str) -> StateResult<Option<String>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let owner_owned = owner_digest.to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Option<String>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = read_state_head(&tx, ctx_bg.schema()).await?;
                // Authenticate ONLY the mirror (`space`) without decrypting or deserializing
                // `sealed_body` (Astra B2).
                let found = read_task_header_tx(
                    &tx,
                    &ctx_bg,
                    &head.live_epochs,
                    &id_owned,
                    &owner_owned,
                    false,
                )
                .await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(found.map(|h| h.mirror.space))
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn get(
        &self,
        id: &str,
        owner_digest: &str,
        clock: TaskClock<'_>,
        access_allowed: Option<TaskAccessCheck<'_>>,
    ) -> StateResult<Option<TaskRecord>> {
        enum SettleOutcome {
            Gone,
            Replaced,
            Settled(Box<TaskRecord>),
        }

        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        for _attempt in 0..4 {
            let id_owned = id.to_owned();
            let owner_owned = owner_digest.to_owned();
            let ctx_bg = self.ctx.clone();

            // Read ONLY the authenticated mirror first without taking any write lock or decoding
            // `sealed_body`, so an unauthorized caller triggers no purge/settlement AND never sees
            // a body decode error where `Ok(None)` is required (Astra B2).
            let initial: Result<Option<OpenedTaskHeader>, StoreError> =
                self.ctx.pool().runtime().block_on(async move {
                    let mut client = ctx_bg.checkout_client().await?;
                    let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                    let head = read_state_head(&tx, ctx_bg.schema()).await?;
                    let found = read_task_header_tx(
                        &tx,
                        &ctx_bg,
                        &head.live_epochs,
                        &id_owned,
                        &owner_owned,
                        false,
                    )
                    .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(found)
                });

            let Some(header) = initial.map_err(|e| map_store_to_state(STORE, e))? else {
                return Ok(None);
            };
            if let Some(allowed) = access_allowed
                && !allowed(&header.mirror.space, &header.mirror.readers)
            {
                return Ok(None);
            }
            let admitted_space = header.mirror.space.clone();
            let admitted_readers = header.mirror.readers.clone();
            let admitted_created_ms = header.created_ms;

            // Decode `sealed_body` ONLY after the caller passed reader admission (Astra B2).
            let (_, _, row) = header
                .decode_body(&self.ctx)
                .map_err(|e| map_store_to_state(STORE, e))?;

            // Sample the clock AFTER `access_allowed` so an access check that crosses `expires_ms`
            // cannot return an expired task (Astra B3).
            let now = match self.ctx.clock_mode() {
                StateClockMode::Database => self
                    .ctx
                    .query_db_clock_ms()
                    .map_err(|e| map_store_to_state(STORE, e))?,
                StateClockMode::Caller => clock(),
            };

            if gone(&row, now) {
                let ctx_bg = self.ctx.clone();
                let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
                    let mut client = ctx_bg.checkout_client().await?;
                    let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                    let purge_at = effective_now_tx(&tx, ctx_bg.clock_mode(), now).await?;
                    purge_tx(&tx, &ctx_bg, purge_at).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(())
                });
                res.map_err(|e| map_store_to_state(STORE, e))?;
                return Ok(None);
            }

            let until = row.lease.as_ref().map_or(i64::MIN, |l| l.until_ms);
            if row.status != TaskStatus::Working || until > now {
                // Re-sample the clock immediately before returning (TaskStore contract; Astra B3).
                let final_now = match self.ctx.clock_mode() {
                    StateClockMode::Database => self
                        .ctx
                        .query_db_clock_ms()
                        .map_err(|e| map_store_to_state(STORE, e))?,
                    StateClockMode::Caller => clock(),
                };
                return Ok((!gone(&row, final_now)).then_some(row));
            }

            // Lease ran out: verify under `FOR UPDATE` that the locked row still matches the
            // admitted `(space, readers, created_ms)` BEFORE decoding `sealed_body` or writing
            // `TASK_LOST`, so ID reuse after purge cannot leak or mutate a replacement row
            // (Astra B5).
            let id_owned = id.to_owned();
            let owner_owned = owner_digest.to_owned();
            let ctx_bg = self.ctx.clone();
            let settled: Result<SettleOutcome, StoreError> =
                self.ctx.pool().runtime().block_on(async move {
                    let mut client = ctx_bg.checkout_client().await?;
                    let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                    let head = share_state_head(&tx, ctx_bg.schema()).await?;
                    let Some(locked_header) = read_task_header_tx(
                        &tx,
                        &ctx_bg,
                        &head.live_epochs,
                        &id_owned,
                        &owner_owned,
                        true,
                    )
                    .await?
                    else {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(SettleOutcome::Gone);
                    };
                    if locked_header.mirror.space != admitted_space
                        || locked_header.mirror.readers != admitted_readers
                        || locked_header.created_ms != admitted_created_ms
                    {
                        tx.commit().await.map_err(|e| map_pg_error(&e))?;
                        return Ok(SettleOutcome::Replaced);
                    }
                    let (id_lk, _, mut cur) = locked_header.decode_body(&ctx_bg)?;
                    let settle_now = effective_now_tx(&tx, ctx_bg.clock_mode(), now).await?;
                    if cur.status == TaskStatus::Working
                        && !gone(&cur, settle_now)
                        && cur.lease.as_ref().map_or(i64::MIN, |l| l.until_ms) <= settle_now
                    {
                        apply_task_lost(&mut cur, settle_now);
                        write_task_tx(&tx, &ctx_bg, head.current_epoch, &id_lk, &cur, false)
                            .await?;
                    }
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    Ok(SettleOutcome::Settled(Box::new(cur)))
                });

            match settled.map_err(|e| map_store_to_state(STORE, e))? {
                SettleOutcome::Gone => return Ok(None),
                SettleOutcome::Replaced => continue,
                SettleOutcome::Settled(row) => {
                    let row = *row;
                    let final_now = match self.ctx.clock_mode() {
                        StateClockMode::Database => self
                            .ctx
                            .query_db_clock_ms()
                            .map_err(|e| map_store_to_state(STORE, e))?,
                        StateClockMode::Caller => clock(),
                    };
                    return Ok((!gone(&row, final_now)).then_some(row));
                }
            }
        }
        Err(map_store_to_state(STORE, StoreError::Busy))
    }

    fn update(
        &self,
        id: &str,
        owner_digest: &str,
        change: &TaskUpdate,
        clock: TaskClock<'_>,
    ) -> StateResult<bool> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let owner_owned = owner_digest.to_owned();
        let change_owned = change.clone();
        let ctx_bg = self.ctx.clone();

        let res: Result<bool, StoreError> = block_on_with_clock(
            self.ctx.pool().runtime(),
            clock,
            move |caller_clock| async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;

                let Some((id_lk, mut row)) = read_task_tx(
                    &tx,
                    &ctx_bg,
                    &head.live_epochs,
                    &id_owned,
                    &owner_owned,
                    true,
                )
                .await?
                else {
                    return Ok(false);
                };
                let now_ms = match ctx_bg.clock_mode() {
                    StateClockMode::Database => {
                        effective_now_tx(&tx, StateClockMode::Database, 0).await?
                    }
                    StateClockMode::Caller => caller_clock.sample().await?,
                };
                if row.status != TaskStatus::Working {
                    // A finished task is never changed, but the update still purges what has
                    // gone by its clock, as the trait says and the embedded backend does (#4539
                    // row 8).
                    purge_tx(&tx, &ctx_bg, now_ms).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(false);
                }
                let row_ttl_ms = to_i64(row.ttl_ms);
                let db_mode = ctx_bg.clock_mode() == StateClockMode::Database;

                let mut finish = |status: TaskStatus,
                                  result: Option<Value>,
                                  error: Option<Value>,
                                  at: i64,
                                  ttl_ms: Option<u64>| {
                    let effective_at = if db_mode { now_ms } else { at };
                    let new_ttl_ms = ttl_ms.map_or(row_ttl_ms, |ms| {
                        to_i64(ms.clamp(1, i64::MAX as u64)).min(row_ttl_ms)
                    });
                    let new_expires_ms = row.created_ms.saturating_add(new_ttl_ms);
                    row.status = status;
                    row.result = result;
                    row.error = error;
                    row.updated_ms = effective_at;
                    row.ttl_ms = u64::try_from(new_ttl_ms).unwrap_or(1).max(1);
                    row.expires_ms = new_expires_ms;
                    row.lease = None;
                };

                let mut changed_row = true;
                let mut applied = true;
                match change_owned {
                    TaskUpdate::Progress { message: None, .. } => {
                        changed_row = false;
                    }
                    // A message that names a command is kept only when it names this task's.
                    TaskUpdate::Progress {
                        names: Some(named), ..
                    } if named != row.command => {
                        changed_row = false;
                    }
                    TaskUpdate::Progress {
                        message: Some(message),
                        updated_ms,
                        ..
                    } => {
                        row.status_message = Some(message);
                        row.updated_ms = if db_mode { now_ms } else { updated_ms };
                    }
                    // Only a host that asks sends these, and none asks on a 1.0 store: refused,
                    // the row left as it is.
                    TaskUpdate::InputRequested { .. }
                    | TaskUpdate::InputAnswered { .. }
                    | TaskUpdate::Working { .. }
                    | TaskUpdate::HandlerStarted { .. } => {
                        changed_row = false;
                        applied = false;
                    }
                    TaskUpdate::CancelRequested => {
                        row.cancel_requested = true;
                    }
                    // No record here says its handler had not started (a host that never asks
                    // tracks no barrier), so `unstarted_result` is never the one kept, and no
                    // approval refusal is set apart: AFD marks one only when the host asks.
                    TaskUpdate::Completed {
                        result,
                        mutation_result,
                        updated_ms,
                        ttl_ms,
                        ..
                    } => {
                        let kept = if row.mutation {
                            mutation_result
                        } else {
                            result
                        };
                        finish(TaskStatus::Completed, Some(kept), None, updated_ms, ttl_ms);
                    }
                    TaskUpdate::Failed {
                        error,
                        updated_ms,
                        ttl_ms,
                    } => finish(TaskStatus::Failed, None, Some(error), updated_ms, ttl_ms),
                    TaskUpdate::Cancelled { updated_ms, ttl_ms } => {
                        finish(TaskStatus::Cancelled, None, None, updated_ms, ttl_ms);
                    }
                }

                if changed_row {
                    write_task_tx(&tx, &ctx_bg, head.current_epoch, &id_lk, &row, false).await?;
                }
                purge_tx(&tx, &ctx_bg, now_ms).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(applied)
            },
        );

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn heartbeat(
        &self,
        id: &str,
        owner_digest: &str,
        process: &str,
        caller_now_ms: i64,
        renewal: TaskRenewal,
    ) -> StateResult<bool> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let owner_owned = owner_digest.to_owned();
        let process_owned = process.to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<bool, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            let Some((id_lk, mut row)) = read_task_tx(
                &tx,
                &ctx_bg,
                &head.live_epochs,
                &id_owned,
                &owner_owned,
                true,
            )
            .await?
            else {
                return Ok(false);
            };
            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
            if row.status != TaskStatus::Working {
                return Ok(false);
            }
            let Some(lease) = row.lease.as_mut() else {
                return Ok(false);
            };
            if lease.process != process_owned
                || lease.until_ms <= now_ms
                || lease.until_ms.saturating_sub(now_ms) >= renewal.below_ms
            {
                return Ok(false);
            }
            lease.until_ms = now_ms.saturating_add(renewal.lease_ms);
            write_task_tx(&tx, &ctx_bg, head.current_epoch, &id_lk, &row, false).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(true)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn purge_expired(&self, caller_now_ms: i64) -> StateResult<u64> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let ctx_bg = self.ctx.clone();

        let res: Result<u64, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
            let removed = purge_tx(&tx, &ctx_bg, now_ms).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(removed)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }
}
