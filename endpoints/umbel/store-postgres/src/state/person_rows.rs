//! Row sealing, mirror verification, and SQL helpers for [`super::PgPersonStore`].

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tokio_postgres::Transaction;
use umbel_store::state::{
    DECLARED_LEVEL, Decision, DecisionStatus, KEEP_AFTER_EXPIRY_MS, LoginStatus, MAX_EXCLUDED,
    PersonChainEntry, PersonDecisionFor, SeenPage,
};
use umbel_store::{Evidence, StoreError};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, PaddingBucket, encode_hex, lookup_value};

use super::mirrors::{
    PersonDecisionCols, PersonDecisionMirror, PersonLoginCols, PersonLoginMirror,
};
use super::{
    PgStateContext, open_state_mirror, open_state_value, pk_hex, seal_state_row,
    state_key_candidates,
};

pub(super) const DECISIONS_TABLE: &str = "person_decisions";
pub(super) const LOGINS_TABLE: &str = "person_logins";
const PURGE_BATCH: i64 = 64;

/// Sealed body for `<state>.person_decisions`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionBody {
    id: String,
    #[serde(rename = "for")]
    for_: PersonDecisionFor,
    command: String,
    input_digest: String,
    properties: Map<String, Value>,
    spaces: Vec<String>,
    chain: Vec<PersonChainEntry>,
    trace_id: Option<String>,
    created_ms: i64,
    expires_ms: i64,
    status: DecisionStatus,
    decided_ms: Option<i64>,
    auth_time_ms: Option<i64>,
    acr: Option<String>,
    preview_hash: Option<String>,
    pages_total: Option<u32>,
    pages: Vec<SeenPage>,
    excluded: Vec<String>,
    binding: Option<String>,
    /// Absent on rows written before step U3, and while unset, so those bodies stay unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    level: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    evidence: Option<Evidence>,
}

impl From<&Decision> for DecisionBody {
    fn from(d: &Decision) -> Self {
        Self {
            id: d.id.clone(),
            for_: d.for_.clone(),
            command: d.command.clone(),
            input_digest: d.input_digest.clone(),
            properties: d.properties.clone(),
            spaces: d.spaces.clone(),
            chain: d.chain.clone(),
            trace_id: d.trace_id.clone(),
            created_ms: d.created_ms,
            expires_ms: d.expires_ms,
            status: d.status,
            decided_ms: d.decided_ms,
            auth_time_ms: d.auth_time_ms,
            acr: d.acr.clone(),
            preview_hash: d.preview_hash.clone(),
            pages_total: d.pages_total,
            pages: d.pages.clone(),
            excluded: d.excluded.clone(),
            binding: d.binding.clone(),
            level: d.level.clone(),
            evidence: d.evidence.clone(),
        }
    }
}

impl From<DecisionBody> for Decision {
    fn from(b: DecisionBody) -> Self {
        Self {
            id: b.id,
            for_: b.for_,
            command: b.command,
            input_digest: b.input_digest,
            properties: b.properties,
            spaces: b.spaces,
            chain: b.chain,
            trace_id: b.trace_id,
            created_ms: b.created_ms,
            expires_ms: b.expires_ms,
            status: b.status,
            decided_ms: b.decided_ms,
            auth_time_ms: b.auth_time_ms,
            acr: b.acr,
            level: b.level,
            evidence: b.evidence,
            preview_hash: b.preview_hash,
            pages_total: b.pages_total,
            pages: b.pages,
            excluded: b.excluded,
            binding: b.binding,
        }
    }
}

pub(super) fn decisions_equal(a: &Decision, b: &Decision) -> bool {
    let Ok(va) = serde_json::to_value(DecisionBody::from(a)) else {
        return false;
    };
    let Ok(vb) = serde_json::to_value(DecisionBody::from(b)) else {
        return false;
    };
    va == vb
}

/// Sealed body for `<state>.person_logins`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredLoginRecord {
    /// Login id.
    pub id: String,
    /// Decision id (`""` for list logins).
    pub decision: String,
    /// Namespace for list logins.
    pub namespace: Option<String>,
    /// Server-side PKCE verifier.
    pub verifier: String,
    /// Server-side OIDC nonce.
    pub nonce: String,
    /// SHA-256 hex of the browser cookie.
    pub browser_hash: String,
    /// Creation timestamp (epoch ms).
    pub created_ms: i64,
    /// Expiry timestamp (epoch ms).
    pub expires_ms: i64,
    /// Current login status (`started`, `returning`, `verified`, `used`, `failed`).
    pub status: String,
    /// Identity provider `auth_time` (epoch ms), once verified.
    pub auth_time_ms: Option<i64>,
    /// Identity provider `acr`, once verified.
    pub acr: Option<String>,
    /// Rendered first-page preview hash, once verified.
    pub preview_hash: Option<String>,
    /// Whether the first page rendered cleanly.
    pub preview_ok: bool,
    /// Assurance level once verified (`"verified"` or `"declared"`); absent before step U3.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<String>,
    /// How a declared rule proved the person; `Some` only when `level` is `"declared"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<Evidence>,
}

/// Whether a login's `level` and `evidence` agree: `verified` (or a row from before step U3, with
/// no level) carries none, and `declared` carries valid evidence.
pub(super) fn level_agrees(level: Option<&str>, evidence: Option<&Evidence>) -> bool {
    match (level, evidence) {
        (None | Some("verified"), None) => true,
        (Some(DECLARED_LEVEL), Some(evidence)) => evidence.is_valid(),
        _ => false,
    }
}

/// A usable login's proof: `auth_time`, `acr`, first-page hash, level and evidence.
pub(super) type LoginProof = (i64, String, String, Option<String>, Option<Evidence>);

impl StoredLoginRecord {
    pub(super) fn status_enum(&self) -> Option<LoginStatus> {
        LoginStatus::parse(&self.status)
    }

    pub(super) fn is_list_login(&self) -> bool {
        self.decision.is_empty()
    }
}

/// Length-prefixed byte encoding of two strings for unambiguous HMAC lookup derivation.
pub(crate) fn pair_bytes(a: &str, b: &str) -> Vec<u8> {
    let a_len = u64::try_from(a.len()).unwrap_or(u64::MAX);
    let b_len = u64::try_from(b.len()).unwrap_or(u64::MAX);
    let mut out = Vec::with_capacity(16 + a.len() + b.len());
    out.extend_from_slice(&a_len.to_be_bytes());
    out.extend_from_slice(a.as_bytes());
    out.extend_from_slice(&b_len.to_be_bytes());
    out.extend_from_slice(b.as_bytes());
    out
}

pub(super) fn same_digest(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |diff, (x, y)| diff | (x ^ y))
            == 0
}

pub(super) fn excluded_after(
    decision: &Decision,
    number: u32,
    checked_pos: &[usize],
) -> Option<Vec<String>> {
    let seen = decision.seen(number)?;
    let mut kept = vec![false; seen.items.len()];
    for &position in checked_pos {
        let slot = kept.get_mut(position)?;
        if *slot {
            return None;
        }
        *slot = true;
    }
    let mut excluded: Vec<String> = decision
        .excluded
        .iter()
        .filter(|id| !seen.items.contains(id))
        .cloned()
        .collect();
    excluded.extend(
        seen.items
            .iter()
            .zip(kept)
            .filter(|(_, kept)| !kept)
            .map(|(id, _)| id.clone()),
    );
    (excluded.len() <= MAX_EXCLUDED).then_some(excluded)
}

pub(super) async fn lock_person_op(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    tag: &str,
) -> Result<(), StoreError> {
    let (k1, k2) = ctx.secret_advisory_lock_key("person", tag)?;
    tx.query_one(
        "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
        &[&k1, &k2],
    )
    .await
    .map_err(|e| map_pg_error(&e))?;
    Ok(())
}

pub(super) async fn purge_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    now_ms: i64,
) -> Result<(), StoreError> {
    let s = ctx.schema().as_str();
    let before = now_ms.saturating_sub(KEEP_AFTER_EXPIRY_MS);

    let dec_rows = tx
        .query(
            &format!(
                "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, \
                        created_ms, expires_ms, decided_ms, wrapped_key, sealed_mirror \
                 FROM {s}.{DECISIONS_TABLE} \
                 WHERE expires_ms OPERATOR(pg_catalog.<) $1 \
                 ORDER BY expires_ms ASC, id_lookup ASC \
                 LIMIT $2 \
                 FOR UPDATE SKIP LOCKED"
            ),
            &[&before, &PURGE_BATCH],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !dec_rows.is_empty() {
        let mut verified: Vec<Vec<u8>> = Vec::with_capacity(dec_rows.len());
        for row in dec_rows {
            let id_lookup: Vec<u8> = row.get(0);
            let call_lookup: Vec<u8> = row.get(1);
            let subject_lookup: Vec<u8> = row.get(2);
            let epoch = u64::try_from(row.get::<_, i64>(3))
                .map_err(|_| StoreError::Corrupt("negative person_decisions epoch".to_owned()))?;
            let status: String = row.get(4);
            let created_ms: i64 = row.get(5);
            let expires_ms: i64 = row.get(6);
            let decided_ms: Option<i64> = row.get(7);
            let wk: Vec<u8> = row.get(8);
            let sm: Vec<u8> = row.get(9);
            let (_, mirror) = open_state_mirror::<PersonDecisionMirror>(
                ctx,
                epoch,
                DECISIONS_TABLE,
                &pk_hex(&id_lookup),
                &wk,
                &sm,
            )?;
            mirror.verify(PersonDecisionCols {
                id_lookup: &id_lookup,
                call_lookup: &call_lookup,
                subject_lookup: &subject_lookup,
                status: &status,
                created_ms,
                expires_ms,
                decided_ms,
            })?;
            verified.push(id_lookup);
        }
        tx.execute(
            &format!(
                "DELETE FROM {s}.{DECISIONS_TABLE} \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&verified],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }

    let login_rows = tx
        .query(
            &format!(
                "SELECT id_lookup, decision_lookup, browser_lookup, kind_lookup, epoch, status, \
                        created_ms, expires_ms, wrapped_key, sealed_mirror \
                 FROM {s}.{LOGINS_TABLE} \
                 WHERE expires_ms OPERATOR(pg_catalog.<) $1 \
                 ORDER BY expires_ms ASC, id_lookup ASC \
                 LIMIT $2 \
                 FOR UPDATE SKIP LOCKED"
            ),
            &[&before, &PURGE_BATCH],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    if !login_rows.is_empty() {
        let mut verified: Vec<Vec<u8>> = Vec::with_capacity(login_rows.len());
        for row in login_rows {
            let id_lookup: Vec<u8> = row.get(0);
            let decision_lookup: Vec<u8> = row.get(1);
            let browser_lookup: Vec<u8> = row.get(2);
            let kind_lookup: Vec<u8> = row.get(3);
            let epoch = u64::try_from(row.get::<_, i64>(4))
                .map_err(|_| StoreError::Corrupt("negative person_logins epoch".to_owned()))?;
            let status: String = row.get(5);
            let created_ms: i64 = row.get(6);
            let expires_ms: i64 = row.get(7);
            let wk: Vec<u8> = row.get(8);
            let sm: Vec<u8> = row.get(9);
            let (_, mirror) = open_state_mirror::<PersonLoginMirror>(
                ctx,
                epoch,
                LOGINS_TABLE,
                &pk_hex(&id_lookup),
                &wk,
                &sm,
            )?;
            mirror.verify(PersonLoginCols {
                id_lookup: &id_lookup,
                decision_lookup: &decision_lookup,
                browser_lookup: &browser_lookup,
                kind_lookup: &kind_lookup,
                status: &status,
                created_ms,
                expires_ms,
            })?;
            verified.push(id_lookup);
        }
        tx.execute(
            &format!(
                "DELETE FROM {s}.{LOGINS_TABLE} \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1)"
            ),
            &[&verified],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    }
    Ok(())
}

pub(super) fn open_decision_row(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
) -> Result<(Vec<u8>, Decision), StoreError> {
    let id_lookup: Vec<u8> = row.get(0);
    let call_lookup: Vec<u8> = row.get(1);
    let subject_lookup: Vec<u8> = row.get(2);
    let epoch = u64::try_from(row.get::<_, i64>(3))
        .map_err(|_| StoreError::Corrupt("negative person_decisions epoch".to_owned()))?;
    let status: String = row.get(4);
    let created_ms: i64 = row.get(5);
    let expires_ms: i64 = row.get(6);
    let decided_ms: Option<i64> = row.get(7);
    let wk: Vec<u8> = row.get(8);
    let sm: Vec<u8> = row.get(9);
    let sb: Vec<u8> = row.get(10);

    let row_pk = pk_hex(&id_lookup);
    let (dk, mirror) =
        open_state_mirror::<PersonDecisionMirror>(ctx, epoch, DECISIONS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(PersonDecisionCols {
        id_lookup: &id_lookup,
        call_lookup: &call_lookup,
        subject_lookup: &subject_lookup,
        status: &status,
        created_ms,
        expires_ms,
        decided_ms,
    })?;
    let raw = open_state_value(&dk, DECISIONS_TABLE, &mirror.id, "sealed_body", &sb)?;
    let body: DecisionBody = serde_json::from_slice(&raw)
        .map_err(|e| StoreError::Corrupt(format!("malformed person decision body: {e}")))?;
    if !level_agrees(body.level.as_deref(), body.evidence.as_ref()) {
        return Err(StoreError::Corrupt(
            "a person decision's level and evidence disagree".to_owned(),
        ));
    }
    if body.id != mirror.id
        || body.status.as_str() != status
        || body.created_ms != created_ms
        || body.expires_ms != expires_ms
        || body.decided_ms != decided_ms
    {
        return Err(StoreError::Corrupt(
            "person decision body disagrees with verified mirror".to_owned(),
        ));
    }
    Ok((id_lookup, body.into()))
}

pub(super) fn login_kind_tag(is_list_login: bool) -> &'static [u8] {
    if is_list_login { b"list" } else { b"decision" }
}

pub(super) fn epoch_login_kind_lookups(
    ctx: &PgStateContext,
    live_epochs: &[u64],
    is_list_login: bool,
) -> Result<Vec<Vec<u8>>, StoreError> {
    let tag = login_kind_tag(is_list_login);
    let mut out = Vec::with_capacity(live_epochs.len());
    for &ep in live_epochs {
        let lk = ctx.epoch_lookup_key(ep)?;
        out.push(lookup_value(&lk, LookupDomain::PersonLoginKind, tag));
    }
    Ok(out)
}

pub(super) fn open_login_row(
    ctx: &PgStateContext,
    row: &tokio_postgres::Row,
) -> Result<(Vec<u8>, StoredLoginRecord), StoreError> {
    let id_lookup: Vec<u8> = row.get(0);
    let decision_lookup: Vec<u8> = row.get(1);
    let browser_lookup: Vec<u8> = row.get(2);
    let kind_lookup: Vec<u8> = row.get(3);
    let epoch = u64::try_from(row.get::<_, i64>(4))
        .map_err(|_| StoreError::Corrupt("negative person_logins epoch".to_owned()))?;
    let status: String = row.get(5);
    let created_ms: i64 = row.get(6);
    let expires_ms: i64 = row.get(7);
    let wk: Vec<u8> = row.get(8);
    let sm: Vec<u8> = row.get(9);
    let sb: Vec<u8> = row.get(10);

    let row_pk = pk_hex(&id_lookup);
    let (dk, mirror) =
        open_state_mirror::<PersonLoginMirror>(ctx, epoch, LOGINS_TABLE, &row_pk, &wk, &sm)?;
    mirror.verify(PersonLoginCols {
        id_lookup: &id_lookup,
        decision_lookup: &decision_lookup,
        browser_lookup: &browser_lookup,
        kind_lookup: &kind_lookup,
        status: &status,
        created_ms,
        expires_ms,
    })?;
    let raw = open_state_value(&dk, LOGINS_TABLE, &mirror.id, "sealed_body", &sb)?;
    let body: StoredLoginRecord = serde_json::from_slice(&raw)
        .map_err(|e| StoreError::Corrupt(format!("malformed person login body: {e}")))?;
    if !level_agrees(body.level.as_deref(), body.evidence.as_ref()) {
        return Err(StoreError::Corrupt(
            "a person login's level and evidence disagree".to_owned(),
        ));
    }
    let expected_kind = lookup_value(
        &ctx.epoch_lookup_key(epoch)?,
        LookupDomain::PersonLoginKind,
        login_kind_tag(body.is_list_login()),
    );
    if body.id != mirror.id
        || body.status != status
        || body.created_ms != created_ms
        || body.expires_ms != expires_ms
        || body.is_list_login() != mirror.is_list_login
        || expected_kind != kind_lookup
        || body.status_enum().is_none()
    {
        return Err(StoreError::Corrupt(
            "person login body disagrees with verified mirror".to_owned(),
        ));
    }
    Ok((id_lookup, body))
}

pub(super) async fn read_decision_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    id: &str,
    for_update: bool,
) -> Result<Option<(Vec<u8>, Decision)>, StoreError> {
    let s = ctx.schema().as_str();
    let (cur, prev) = ctx.state_lookup_keys_consistent()?;
    let (_primary, candidates) = state_key_candidates(
        &cur,
        prev.as_ref(),
        LookupDomain::PersonDecisionId,
        id.as_bytes(),
    );
    let suffix = if for_update { " FOR UPDATE" } else { "" };
    let row = tx
        .query_opt(
            &format!(
                "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, created_ms, \
                        expires_ms, decided_ms, wrapped_key, sealed_mirror, sealed_body \
                 FROM {s}.{DECISIONS_TABLE} \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1){suffix}"
            ),
            &[&candidates],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        Some(r) => {
            let (pk, d) = open_decision_row(ctx, &r)?;
            if d.id != id {
                return Err(StoreError::Corrupt(
                    "person decision id mismatch".to_owned(),
                ));
            }
            Ok(Some((pk, d)))
        }
        None => Ok(None),
    }
}

pub(super) async fn read_login_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    id: &str,
    for_update: bool,
) -> Result<Option<(Vec<u8>, StoredLoginRecord)>, StoreError> {
    let s = ctx.schema().as_str();
    let (cur, prev) = ctx.state_lookup_keys_consistent()?;
    let (_primary, candidates) = state_key_candidates(
        &cur,
        prev.as_ref(),
        LookupDomain::PersonLoginId,
        id.as_bytes(),
    );
    let suffix = if for_update { " FOR UPDATE" } else { "" };
    let row = tx
        .query_opt(
            &format!(
                "SELECT id_lookup, decision_lookup, browser_lookup, kind_lookup, epoch, status, \
                        created_ms, expires_ms, wrapped_key, sealed_mirror, sealed_body \
                 FROM {s}.{LOGINS_TABLE} \
                 WHERE id_lookup OPERATOR(pg_catalog.=) ANY($1){suffix}"
            ),
            &[&candidates],
        )
        .await
        .map_err(|e| map_pg_error(&e))?;
    match row {
        Some(r) => {
            let (pk, login) = open_login_row(ctx, &r)?;
            if login.id != id {
                return Err(StoreError::Corrupt("person login id mismatch".to_owned()));
            }
            Ok(Some((pk, login)))
        }
        None => Ok(None),
    }
}

pub(super) async fn write_decision_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    id_lookup: &[u8],
    decision: &Decision,
    insert_only: bool,
) -> Result<bool, StoreError> {
    let s = ctx.schema().as_str();
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let ek = ctx.epoch_key(epoch)?;
    let lk = ctx.epoch_lookup_key(epoch)?;
    let call_lookup = lookup_value(
        &lk,
        LookupDomain::PersonCall,
        &pair_bytes(&decision.command, &decision.input_digest),
    );
    let subject_lookup = lookup_value(
        &lk,
        LookupDomain::PersonSubject,
        &pair_bytes(&decision.for_.namespace, &decision.for_.subject),
    );
    let body = DecisionBody::from(decision);
    let payload = serde_json::to_vec(&body)
        .map_err(|e| StoreError::Corrupt(format!("serialize person decision: {e}")))?;
    let row_pk = pk_hex(id_lookup);
    let mirror = PersonDecisionMirror {
        id: decision.id.clone(),
        id_lookup: row_pk.clone(),
        call_lookup: encode_hex(&call_lookup),
        subject_lookup: encode_hex(&subject_lookup),
        status: decision.status.as_str().to_owned(),
        created_ms: decision.created_ms,
        expires_ms: decision.expires_ms,
        decided_ms: decision.decided_ms,
        command: decision.command.clone(),
        input_digest: decision.input_digest.clone(),
        namespace: decision.for_.namespace.clone(),
        subject: decision.for_.subject.clone(),
    };
    let (wk, sm, sb) = seal_state_row(
        &ek,
        epoch,
        DECISIONS_TABLE,
        &row_pk,
        &decision.id,
        "sealed_body",
        &mirror,
        &payload,
        PaddingBucket::Content,
    )?;
    let status = decision.status.as_str();
    if insert_only {
        let rows = tx
            .execute(
                &format!(
                    "INSERT INTO {s}.{DECISIONS_TABLE} \
                     (id_lookup, call_lookup, subject_lookup, epoch, status, created_ms, \
                      expires_ms, decided_ms, wrapped_key, sealed_mirror, sealed_body) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
                     ON CONFLICT (id_lookup) DO NOTHING"
                ),
                &[
                    &id_lookup,
                    &call_lookup,
                    &subject_lookup,
                    &epoch_i64,
                    &status,
                    &decision.created_ms,
                    &decision.expires_ms,
                    &decision.decided_ms,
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
                    "UPDATE {s}.{DECISIONS_TABLE} SET \
                         call_lookup = $2, \
                         subject_lookup = $3, \
                         epoch = $4, \
                         status = $5, \
                         created_ms = $6, \
                         expires_ms = $7, \
                         decided_ms = $8, \
                         wrapped_key = $9, \
                         sealed_mirror = $10, \
                         sealed_body = $11 \
                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &id_lookup,
                    &call_lookup,
                    &subject_lookup,
                    &epoch_i64,
                    &status,
                    &decision.created_ms,
                    &decision.expires_ms,
                    &decision.decided_ms,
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

pub(super) async fn write_login_tx(
    tx: &Transaction<'_>,
    ctx: &PgStateContext,
    epoch: u64,
    id_lookup: &[u8],
    login: &StoredLoginRecord,
    insert_only: bool,
) -> Result<bool, StoreError> {
    let s = ctx.schema().as_str();
    let epoch_i64 =
        i64::try_from(epoch).map_err(|_| StoreError::Corrupt("epoch exceeds i64".to_owned()))?;
    let ek = ctx.epoch_key(epoch)?;
    let epoch_lk = ctx.epoch_lookup_key(epoch)?;
    let (cur, _prev) = ctx.state_lookup_keys()?;
    let decision_lookup = lookup_value(
        &cur,
        LookupDomain::PersonDecisionId,
        login.decision.as_bytes(),
    );
    let browser_lookup = lookup_value(
        &cur,
        LookupDomain::PersonBrowser,
        login.browser_hash.as_bytes(),
    );
    let is_list_login = login.is_list_login();
    let kind_lookup = lookup_value(
        &epoch_lk,
        LookupDomain::PersonLoginKind,
        login_kind_tag(is_list_login),
    );
    let payload = serde_json::to_vec(login)
        .map_err(|e| StoreError::Corrupt(format!("serialize person login: {e}")))?;
    let row_pk = pk_hex(id_lookup);
    let mirror = PersonLoginMirror {
        id: login.id.clone(),
        id_lookup: row_pk.clone(),
        decision_lookup: encode_hex(&decision_lookup),
        browser_lookup: encode_hex(&browser_lookup),
        is_list_login,
        kind_lookup: encode_hex(&kind_lookup),
        status: login.status.clone(),
        created_ms: login.created_ms,
        expires_ms: login.expires_ms,
    };
    let (wk, sm, sb) = seal_state_row(
        &ek,
        epoch,
        LOGINS_TABLE,
        &row_pk,
        &login.id,
        "sealed_body",
        &mirror,
        &payload,
        PaddingBucket::Content,
    )?;
    if insert_only {
        let rows = tx
            .execute(
                &format!(
                    "INSERT INTO {s}.{LOGINS_TABLE} \
                     (id_lookup, decision_lookup, browser_lookup, kind_lookup, epoch, status, \
                      created_ms, expires_ms, wrapped_key, sealed_mirror, sealed_body) \
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) \
                     ON CONFLICT (id_lookup) DO NOTHING"
                ),
                &[
                    &id_lookup,
                    &decision_lookup,
                    &browser_lookup,
                    &kind_lookup,
                    &epoch_i64,
                    &login.status,
                    &login.created_ms,
                    &login.expires_ms,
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
                    "UPDATE {s}.{LOGINS_TABLE} SET \
                         decision_lookup = $2, \
                         browser_lookup = $3, \
                         kind_lookup = $4, \
                         epoch = $5, \
                         status = $6, \
                         created_ms = $7, \
                         expires_ms = $8, \
                         wrapped_key = $9, \
                         sealed_mirror = $10, \
                         sealed_body = $11 \
                     WHERE id_lookup OPERATOR(pg_catalog.=) $1"
                ),
                &[
                    &id_lookup,
                    &decision_lookup,
                    &browser_lookup,
                    &kind_lookup,
                    &epoch_i64,
                    &login.status,
                    &login.created_ms,
                    &login.expires_ms,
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

pub(super) fn usable_login_proof(
    login: &StoredLoginRecord,
    decision: &str,
    browser_hash: &str,
    now_ms: i64,
) -> Option<LoginProof> {
    let (Some(auth_time_ms), Some(acr), Some(preview_hash)) = (
        login.auth_time_ms,
        login.acr.as_ref(),
        login.preview_hash.as_ref(),
    ) else {
        return None;
    };
    let usable = !decision.is_empty()
        && login.decision == decision
        && same_digest(&login.browser_hash, browser_hash)
        && now_ms < login.expires_ms
        && login.status_enum() == Some(LoginStatus::Verified)
        && level_agrees(login.level.as_deref(), login.evidence.as_ref());
    usable.then(|| {
        (
            auth_time_ms,
            acr.clone(),
            preview_hash.clone(),
            login.level.clone(),
            login.evidence.clone(),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(rule: &str) -> Evidence {
        Evidence {
            rule: rule.to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned()],
        }
    }

    #[test]
    fn level_and_evidence_agree_only_as_the_embedded_store_reads_them() {
        let valid = evidence("entra-passkey");
        let empty = evidence("");
        // A row from before step U3, a verified row and a declared row with valid evidence.
        assert!(level_agrees(None, None));
        assert!(level_agrees(Some("verified"), None));
        assert!(level_agrees(Some(DECLARED_LEVEL), Some(&valid)));
        // Evidence without a declared level, a declared level without valid evidence, and
        // an unknown level are refused.
        assert!(!level_agrees(None, Some(&valid)));
        assert!(!level_agrees(Some("verified"), Some(&valid)));
        assert!(!level_agrees(Some(DECLARED_LEVEL), None));
        assert!(!level_agrees(Some(DECLARED_LEVEL), Some(&empty)));
        assert!(!level_agrees(Some("trusted"), None));
    }
}
