//! PostgreSQL sealed [`PersonStore`] (phase 6 specification, sections 3.1, 5.3 and 5.4).
//!
//! Stores person decisions in `<state>.person_decisions` and browser OIDC/PKCE logins in
//! `<state>.person_logins`. PKCE verifiers, OIDC nonces, browser hashes, preview properties,
//! delegation chains, and bindings live strictly inside `sealed_body` under a per-row data key
//! wrapped by the active `@state` epoch key; only lookup digests, status, and millisecond
//! timestamps appear as plain columns (each verified against `sealed_mirror` on read).

use umbel_store::StoreError;
use umbel_store::state::{
    DecidedPage, Decision, DecisionStatus, Login, LoginStart, LoginStatus, MAX_LIVE_LIST_LOGINS,
    MAX_LOGINS_PER_DECISION, NewDecision, NewListLogin, NewLogin, PageAction, PageChoice,
    PersonStore, RenderPage, RenderedPage, SeenPage, StateResult, VerifiedLogin,
};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, lookup_value};
use crate::tx::{TxAccess, TxMode, begin_read_tx, begin_write_tx};

pub use super::person_rows::StoredLoginRecord;
pub(crate) use super::person_rows::pair_bytes;
use super::person_rows::{
    DECISIONS_TABLE, LOGINS_TABLE, decisions_equal, epoch_login_kind_lookups, excluded_after,
    level_agrees, lock_person_op, open_decision_row, open_login_row, purge_tx, read_decision_tx,
    read_login_tx, same_digest, usable_login_proof, write_decision_tx, write_login_tx,
};
use super::{
    PgStateContext, effective_now_tx, map_store_to_state, read_state_head, share_state_head,
    state_key_candidates,
};

const STORE: &str = "person";
const MAX_DECISION_LIFE_MS: i64 = 86_400_000;

/// PostgreSQL-backed sealed person-decision and browser-login store.
#[derive(Debug, Clone)]
pub struct PgPersonStore {
    ctx: PgStateContext,
}

impl PgPersonStore {
    /// Construct a [`PgPersonStore`] over `ctx`.
    #[must_use]
    pub fn new(ctx: PgStateContext) -> Self {
        Self { ctx }
    }

    /// Import an existing decision row verbatim during `store-move --state` (section 6.4).
    ///
    /// # Errors
    /// [`StateError`] on duplicate id or database failure.
    pub fn import_decision(&self, decision: &Decision) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if !level_agrees(decision.level.as_deref(), decision.evidence.as_ref()) {
            return Err(umbel_store::state::StateError::Invalid(
                "an imported person decision's level and evidence disagree".to_owned(),
            ));
        }
        let d = decision.clone();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            lock_person_op(&tx, &ctx_bg, &format!("dec:{}", d.id)).await?;
            if let Some((_, existing)) = read_decision_tx(&tx, &ctx_bg, &d.id, false).await? {
                if decisions_equal(&existing, &d) {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(());
                }
                return Err(StoreError::Conflict {
                    current: Some(
                        "a person decision id was already taken with different content".to_owned(),
                    ),
                });
            }
            let (cur, _prev) = ctx_bg.state_lookup_keys()?;
            let id_lookup = lookup_value(&cur, LookupDomain::PersonDecisionId, d.id.as_bytes());
            if !write_decision_tx(&tx, &ctx_bg, head.current_epoch, &id_lookup, &d, true).await? {
                return Err(StoreError::Conflict {
                    current: Some("a person decision id was already taken".to_owned()),
                });
            }
            super::commit_move_fenced_tx(tx, &ctx_bg).await?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Import an existing login row verbatim during `store-move --state` (section 6.4).
    ///
    /// # Errors
    /// [`StateError`] on duplicate id or database failure.
    pub fn import_login(&self, login: &StoredLoginRecord) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        if !level_agrees(login.level.as_deref(), login.evidence.as_ref()) {
            return Err(umbel_store::state::StateError::Invalid(
                "an imported person login's level and evidence disagree".to_owned(),
            ));
        }
        let l = login.clone();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            super::assert_active_move_tx(&tx, &ctx_bg).await?;
            lock_person_op(&tx, &ctx_bg, &format!("log:{}", l.id)).await?;
            if let Some((_, existing)) = read_login_tx(&tx, &ctx_bg, &l.id, false).await? {
                if existing == l {
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(());
                }
                return Err(StoreError::Conflict {
                    current: Some("a login id was already taken with different content".to_owned()),
                });
            }
            let (cur, _prev) = ctx_bg.state_lookup_keys()?;
            let id_lookup = lookup_value(&cur, LookupDomain::PersonLoginId, l.id.as_bytes());
            if !write_login_tx(&tx, &ctx_bg, head.current_epoch, &id_lookup, &l, true).await? {
                return Err(StoreError::Conflict {
                    current: Some("a login id was already taken".to_owned()),
                });
            }
            super::commit_move_fenced_tx(tx, &ctx_bg).await?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and decrypt ALL stored decisions and logins sorted by id (for complete
    /// destination-set verification during `store-move --state`).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn snapshot_all(&self) -> StateResult<(Vec<Decision>, Vec<StoredLoginRecord>)> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<(Vec<Decision>, Vec<StoredLoginRecord>), StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;

                let dec_rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, \
                                    created_ms, expires_ms, decided_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.{DECISIONS_TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut decisions = Vec::with_capacity(dec_rows.len());
                for r in &dec_rows {
                    let (_pk, d) = open_decision_row(&ctx_bg, r)?;
                    decisions.push(d);
                }
                decisions.sort_by(|a, b| a.id.cmp(&b.id));

                let login_rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, decision_lookup, browser_lookup, kind_lookup, \
                                    epoch, status, created_ms, expires_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.{LOGINS_TABLE}"
                        ),
                        &[],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut logins = Vec::with_capacity(login_rows.len());
                for r in &login_rows {
                    let (_pk, l) = open_login_row(&ctx_bg, r)?;
                    logins.push(l);
                }
                logins.sort_by(|a, b| a.id.cmp(&b.id));

                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok((decisions, logins))
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    /// Read back and decrypt one stored login row by id (for `store-move --state` verification).
    ///
    /// # Errors
    /// [`StateError`] on database, keyring, or mirror failure.
    pub fn read_login_record(&self, id: &str) -> StateResult<Option<StoredLoginRecord>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let ctx_bg = self.ctx.clone();
        let res: Result<Option<StoredLoginRecord>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let row = read_login_tx(&tx, &ctx_bg, &id_owned, false).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(row.map(|(_, l)| l))
            });
        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn decide_as(
        &self,
        decision_id: &str,
        login: Option<(&str, &str)>,
        choice: &PageChoice,
        caller_now_ms: i64,
    ) -> StateResult<DecidedPage> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let decision_id = decision_id.to_owned();
        let login_owned = login.map(|(l, b)| (l.to_owned(), b.to_owned()));
        let choice_owned = choice.clone();
        let ctx_bg = self.ctx.clone();

        let res: Result<DecidedPage, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            // Canonical lock order across all person transactions: lock `person_decisions` BEFORE
            // `person_logins`, then sample `clock_timestamp()` after every row lock is held so
            // concurrent render/approve calls cannot deadlock and expiry is always checked against
            // the post-lock instant.
            let Some((d_pk, mut row)) = read_decision_tx(&tx, &ctx_bg, &decision_id, true).await?
            else {
                return Ok(DecidedPage::Refused);
            };
            let locked_login = match &login_owned {
                Some((login_id, browser_hash)) => {
                    let Some((l_pk, l_rec)) = read_login_tx(&tx, &ctx_bg, login_id, true).await?
                    else {
                        return Ok(DecidedPage::Refused);
                    };
                    Some((l_pk, l_rec, browser_hash.as_str()))
                }
                None => None,
            };

            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;

            let login_row = match locked_login {
                Some((l_pk, l_rec, browser_hash)) => {
                    let Some(proof) =
                        usable_login_proof(&l_rec, &decision_id, browser_hash, now_ms)
                    else {
                        return Ok(DecidedPage::Refused);
                    };
                    Some((l_pk, l_rec, proof))
                }
                None => None,
            };

            if row.status != DecisionStatus::Pending || !row.live(now_ms) {
                return Ok(DecidedPage::Refused);
            }
            if row.is_local() != login_row.is_none() {
                return Ok(DecidedPage::Refused);
            }

            let total = row.pages_total.unwrap_or(0);
            let current = row
                .seen(choice_owned.page)
                .is_some_and(|seen| same_digest(&seen.hash, &choice_owned.hash));
            if choice_owned.action != PageAction::Decline && !current {
                return Ok(DecidedPage::Changed);
            }

            let (status, excluded, preview_hash) = match choice_owned.action {
                PageAction::Next | PageAction::Previous => {
                    let target = if choice_owned.action == PageAction::Next {
                        choice_owned.page.checked_add(1)
                    } else {
                        choice_owned.page.checked_sub(1)
                    };
                    let Some(target) = target.filter(|t| (1..=total).contains(t)) else {
                        return Ok(DecidedPage::Changed);
                    };
                    let Some(excluded) =
                        excluded_after(&row, choice_owned.page, &choice_owned.checked)
                    else {
                        return Ok(DecidedPage::Changed);
                    };
                    row.excluded = excluded;
                    write_decision_tx(&tx, &ctx_bg, head.current_epoch, &d_pk, &row, false).await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(DecidedPage::Moved(target));
                }
                PageAction::Approve => {
                    if let Some((_, _, (auth_time_ms, _, _, _, _))) = &login_row
                        && now_ms.saturating_sub(*auth_time_ms) > choice_owned.max_age_ms
                    {
                        return Ok(DecidedPage::Stale);
                    }
                    if !row.every_page_seen() {
                        return Ok(DecidedPage::Changed);
                    }
                    let Some(excluded) =
                        excluded_after(&row, choice_owned.page, &choice_owned.checked)
                    else {
                        return Ok(DecidedPage::Changed);
                    };
                    let Some(seen) = row.seen(choice_owned.page) else {
                        return Ok(DecidedPage::Changed);
                    };
                    (DecisionStatus::Approved, excluded, seen.hash.clone())
                }
                PageAction::Decline => {
                    let first = login_row.as_ref().map_or_else(
                        || choice_owned.hash.clone(),
                        |(_, _, (_, _, f, _, _))| f.clone(),
                    );
                    let hash = row
                        .seen(choice_owned.page)
                        .map_or(first, |seen| seen.hash.clone());
                    (DecisionStatus::Declined, row.excluded.clone(), hash)
                }
            };

            let (auth_time_ms, acr, level, evidence) = match login_row {
                Some((l_pk, mut l_rec, (at, acr, _, level, evidence))) => {
                    if l_rec.status_enum() != Some(LoginStatus::Verified) {
                        return Ok(DecidedPage::Refused);
                    }
                    l_rec.status = LoginStatus::Used.as_str().to_owned();
                    write_login_tx(&tx, &ctx_bg, head.current_epoch, &l_pk, &l_rec, false).await?;
                    // A login from before step U3 records no level: it proved `verified`.
                    (
                        Some(at),
                        Some(acr),
                        Some(level.unwrap_or_else(|| "verified".to_owned())),
                        evidence,
                    )
                }
                None => (None, None, None, None),
            };

            row.status = status;
            row.decided_ms = Some(now_ms);
            row.auth_time_ms = auth_time_ms;
            row.acr = acr;
            row.level = level;
            row.evidence = evidence;
            row.preview_hash = Some(preview_hash);
            row.excluded = excluded;
            write_decision_tx(&tx, &ctx_bg, head.current_epoch, &d_pk, &row, false).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(DecidedPage::Recorded(Box::new(row)))
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }
}

impl PersonStore for PgPersonStore {
    fn create(&self, decision: &NewDecision, caller_now_ms: i64) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let new = decision.clone();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            lock_person_op(&tx, &ctx_bg, &format!("dec:{}", new.id)).await?;
            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
            if read_decision_tx(&tx, &ctx_bg, &new.id, false)
                .await?
                .is_some()
            {
                return Err(StoreError::Conflict {
                    current: Some("a person decision id was already taken".to_owned()),
                });
            }

            // Preserve the caller's authoritative `(created_ms, expires_ms)` (sampled in the
            // shared DB clock domain by `PersonService`) so the stored deadline matches what the
            // operator was shown even under lock contention, while post-lock `now_ms` governs
            // expiry checks and purges.
            let (created_ms, expires_ms) = (new.created_ms, new.expires_ms);
            let full = Decision {
                id: new.id,
                for_: new.for_,
                command: new.command,
                input_digest: new.input_digest,
                properties: new.properties,
                spaces: new.spaces,
                chain: new.chain,
                trace_id: new.trace_id,
                created_ms,
                expires_ms,
                status: DecisionStatus::Pending,
                decided_ms: None,
                auth_time_ms: None,
                acr: None,
                level: None,
                evidence: None,
                preview_hash: None,
                pages_total: None,
                pages: Vec::new(),
                excluded: Vec::new(),
                binding: new.binding,
            };
            let (cur, _prev) = ctx_bg.state_lookup_keys()?;
            let id_lookup = lookup_value(&cur, LookupDomain::PersonDecisionId, full.id.as_bytes());
            if !write_decision_tx(&tx, &ctx_bg, head.current_epoch, &id_lookup, &full, true).await?
            {
                return Err(StoreError::Conflict {
                    current: Some("a person decision id was already taken".to_owned()),
                });
            }
            purge_tx(&tx, &ctx_bg, now_ms).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn decision(&self, id: &str) -> StateResult<Option<Decision>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Option<Decision>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let found = read_decision_tx(&tx, &ctx_bg, &id_owned, false).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(found.map(|(_, d)| d))
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn start_login(&self, login: &NewLogin, caller_now_ms: i64) -> StateResult<LoginStart> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let new = login.clone();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<LoginStart, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            lock_person_op(&tx, &ctx_bg, &format!("dec:{}", new.decision)).await?;
            // Canonical lock order (`dec:<decision>` -> `log:<id>`): also serialize on the
            // rotation-stable login id so concurrent callers using the same login id on different
            // decisions (or across `start_list_login`) cannot duplicate a logical login id across
            // `state_lookup` key rotation.
            lock_person_op(&tx, &ctx_bg, &format!("log:{}", new.id)).await?;
            let Some((_, decision)) = read_decision_tx(&tx, &ctx_bg, &new.decision, true).await?
            else {
                return Ok(LoginStart::NoDecision);
            };
            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
            if decision.status != DecisionStatus::Pending || !decision.live(now_ms) {
                return Ok(LoginStart::NoDecision);
            }

            let (cur, prev) = ctx_bg.state_lookup_keys_consistent()?;
            let (_dec_primary, dec_candidates) = state_key_candidates(
                &cur,
                prev.as_ref(),
                LookupDomain::PersonDecisionId,
                new.decision.as_bytes(),
            );
            let decision_kind_cands = epoch_login_kind_lookups(&ctx_bg, &head.live_epochs, false)?;
            let count: i64 = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*) FROM {s}.{LOGINS_TABLE} \
                         WHERE decision_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND kind_lookup OPERATOR(pg_catalog.=) ANY($2)"
                    ),
                    &[&dec_candidates, &decision_kind_cands],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if count >= MAX_LOGINS_PER_DECISION {
                return Ok(LoginStart::TooMany);
            }

            if read_login_tx(&tx, &ctx_bg, &new.id, false).await?.is_some() {
                return Err(StoreError::Conflict {
                    current: Some("a login id was already taken".to_owned()),
                });
            }

            let (created_ms, expires_ms) =
                (new.created_ms, new.expires_ms.min(decision.expires_ms));
            let rec = StoredLoginRecord {
                id: new.id,
                decision: new.decision,
                namespace: None,
                verifier: new.verifier,
                nonce: new.nonce,
                browser_hash: new.browser_hash,
                created_ms,
                expires_ms,
                status: LoginStatus::Started.as_str().to_owned(),
                auth_time_ms: None,
                acr: None,
                level: None,
                evidence: None,
                preview_hash: None,
                preview_ok: false,
            };
            let id_lookup = lookup_value(&cur, LookupDomain::PersonLoginId, rec.id.as_bytes());
            if !write_login_tx(&tx, &ctx_bg, head.current_epoch, &id_lookup, &rec, true).await? {
                return Err(StoreError::Conflict {
                    current: Some("a login id was already taken".to_owned()),
                });
            }
            purge_tx(&tx, &ctx_bg, now_ms).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(LoginStart::Started)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn take_login(
        &self,
        id: &str,
        browser_hash: &str,
        caller_now_ms: i64,
    ) -> StateResult<Option<Login>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        let browser_owned = browser_hash.to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Option<Login>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;

                let Some((l_pk, mut rec)) = read_login_tx(&tx, &ctx_bg, &id_owned, true).await?
                else {
                    return Ok(None);
                };
                let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
                if !same_digest(&rec.browser_hash, &browser_owned)
                    || rec.status_enum() != Some(LoginStatus::Started)
                    || now_ms >= rec.expires_ms
                {
                    return Ok(None);
                }
                rec.status = LoginStatus::Returning.as_str().to_owned();
                write_login_tx(&tx, &ctx_bg, head.current_epoch, &l_pk, &rec, false).await?;
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(Some(Login {
                    id: rec.id,
                    decision: rec.decision,
                    namespace: rec.namespace,
                    verifier: rec.verifier,
                    nonce: rec.nonce,
                    created_ms: rec.created_ms,
                    status: LoginStatus::Returning,
                }))
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn finish_login(&self, id: &str, verified: Option<&VerifiedLogin>) -> StateResult<bool> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let id_owned = id.to_owned();
        if let Some(v) = verified
            && !level_agrees(Some(&v.level), v.evidence.as_ref())
        {
            return Err(umbel_store::state::StateError::Failed {
                store: STORE,
                message: "a verified login's level and evidence disagree".to_owned(),
            });
        }
        let verified_owned = verified.cloned();
        let ctx_bg = self.ctx.clone();

        let res: Result<bool, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            let Some((l_pk, mut rec)) = read_login_tx(&tx, &ctx_bg, &id_owned, true).await? else {
                return Ok(false);
            };
            if rec.status_enum() != Some(LoginStatus::Returning) {
                return Ok(false);
            }
            match verified_owned {
                Some(v) => {
                    rec.status = LoginStatus::Verified.as_str().to_owned();
                    rec.auth_time_ms = Some(v.auth_time_ms);
                    rec.acr = Some(v.acr);
                    rec.level = Some(v.level);
                    rec.evidence = v.evidence;
                    rec.preview_hash = Some(v.preview_hash);
                    rec.preview_ok = v.preview_ok;
                    if !rec.decision.is_empty()
                        && let Some((_, d)) =
                            read_decision_tx(&tx, &ctx_bg, &rec.decision, false).await?
                    {
                        rec.expires_ms = d.expires_ms;
                    }
                }
                None => {
                    rec.status = LoginStatus::Failed.as_str().to_owned();
                }
            }
            write_login_tx(&tx, &ctx_bg, head.current_epoch, &l_pk, &rec, false).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(true)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn start_list_login(
        &self,
        login: &NewListLogin,
        caller_now_ms: i64,
    ) -> StateResult<LoginStart> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let new = login.clone();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<LoginStart, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;

            lock_person_op(&tx, &ctx_bg, "list-login").await?;
            // Canonical lock order (`"list-login"` -> `log:<id>`): serialize on the rotation-stable
            // login id across all login creation paths (`start_login`, `start_list_login`,
            // `import_login`) so `state_lookup` rotation cannot produce duplicate logical login ids.
            lock_person_op(&tx, &ctx_bg, &format!("log:{}", new.id)).await?;
            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
            let list_kind_cands = epoch_login_kind_lookups(&ctx_bg, &head.live_epochs, true)?;
            let live: i64 = tx
                .query_one(
                    &format!(
                        "SELECT pg_catalog.count(*) FROM {s}.{LOGINS_TABLE} \
                         WHERE kind_lookup OPERATOR(pg_catalog.=) ANY($1) \
                           AND status OPERATOR(pg_catalog.=) 'started' \
                           AND expires_ms OPERATOR(pg_catalog.>) $2"
                    ),
                    &[&list_kind_cands, &now_ms],
                )
                .await
                .map_err(|e| map_pg_error(&e))?
                .get(0);
            if live >= MAX_LIVE_LIST_LOGINS {
                return Ok(LoginStart::TooMany);
            }

            if read_login_tx(&tx, &ctx_bg, &new.id, false).await?.is_some() {
                return Err(StoreError::Conflict {
                    current: Some("a login id was already taken".to_owned()),
                });
            }

            // Preserve the caller's authoritative `(created_ms, expires_ms)` (sampled in the
            // shared DB clock domain by `PersonService`) so the stored deadline matches what the
            // operator was shown even under lock contention, while post-lock `now_ms` governs
            // expiry checks and purges.
            let (created_ms, expires_ms) = (new.created_ms, new.expires_ms);
            let rec = StoredLoginRecord {
                id: new.id,
                decision: String::new(),
                namespace: Some(new.namespace),
                verifier: new.verifier,
                nonce: new.nonce,
                browser_hash: new.browser_hash,
                created_ms,
                expires_ms,
                status: LoginStatus::Started.as_str().to_owned(),
                auth_time_ms: None,
                acr: None,
                level: None,
                evidence: None,
                preview_hash: None,
                preview_ok: false,
            };
            let (cur, _prev) = ctx_bg.state_lookup_keys_consistent()?;
            let id_lookup = lookup_value(&cur, LookupDomain::PersonLoginId, rec.id.as_bytes());
            if !write_login_tx(&tx, &ctx_bg, head.current_epoch, &id_lookup, &rec, true).await? {
                return Err(StoreError::Conflict {
                    current: Some("a login id was already taken".to_owned()),
                });
            }
            purge_tx(&tx, &ctx_bg, now_ms).await?;
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(LoginStart::Started)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn clear_pages(&self, decision: &str) -> StateResult<()> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let dec_id = decision.to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<(), StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
            let head = share_state_head(&tx, ctx_bg.schema()).await?;
            if let Some((d_pk, mut row)) = read_decision_tx(&tx, &ctx_bg, &dec_id, true).await?
                && row.status == DecisionStatus::Pending
            {
                row.pages_total = None;
                row.pages.clear();
                row.excluded.clear();
                write_decision_tx(&tx, &ctx_bg, head.current_epoch, &d_pk, &row, false).await?;
            }
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(())
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn verified_login(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        caller_now_ms: i64,
    ) -> StateResult<bool> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let dec_id = decision.to_owned();
        let log_id = login.to_owned();
        let browser = browser_hash.to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<bool, StoreError> = self.ctx.pool().runtime().block_on(async move {
            let mut client = ctx_bg.checkout_client().await?;
            let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
            let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
            let Some((_, l_rec)) = read_login_tx(&tx, &ctx_bg, &log_id, false).await? else {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(false);
            };
            if usable_login_proof(&l_rec, &dec_id, &browser, now_ms).is_none() {
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                return Ok(false);
            }
            let live = read_decision_tx(&tx, &ctx_bg, &dec_id, false)
                .await?
                .is_some_and(|(_, d)| d.status == DecisionStatus::Pending && d.live(now_ms));
            tx.commit().await.map_err(|e| map_pg_error(&e))?;
            Ok(live)
        });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn render(&self, render: &RenderPage, caller_now_ms: i64) -> StateResult<RenderedPage> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let req = render.clone();
        let ctx_bg = self.ctx.clone();

        let res: Result<RenderedPage, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_write_tx(&mut client, TxMode::Admin).await?;
                let head = share_state_head(&tx, ctx_bg.schema()).await?;

                // Canonical lock order: lock `person_decisions` BEFORE `person_logins`, then
                // sample `clock_timestamp()` after every row lock is held.
                let Some((d_pk, mut decision)) =
                    read_decision_tx(&tx, &ctx_bg, &req.decision, true).await?
                else {
                    return Ok(RenderedPage::Gone);
                };
                let locked_login = read_login_tx(&tx, &ctx_bg, &req.login, true).await?;
                let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;

                if decision.status != DecisionStatus::Pending || !decision.live(now_ms) {
                    return Ok(RenderedPage::Gone);
                }
                let changed = decision.pages_total.is_some_and(|total| total != req.pages)
                    || decision
                        .seen(req.page)
                        .is_some_and(|seen| !same_digest(&seen.hash, &req.hash));
                if changed {
                    decision.pages_total = None;
                    decision.pages.clear();
                    decision.excluded.clear();
                    write_decision_tx(&tx, &ctx_bg, head.current_epoch, &d_pk, &decision, false)
                        .await?;
                    tx.commit().await.map_err(|e| map_pg_error(&e))?;
                    return Ok(RenderedPage::Changed);
                }
                let elsewhere = decision
                    .pages
                    .iter()
                    .filter(|seen| seen.page != req.page)
                    .any(|seen| seen.items.iter().any(|id| req.items.contains(id)));
                if elsewhere {
                    return Ok(RenderedPage::Duplicate);
                }
                decision.pages.retain(|seen| seen.page != req.page);
                decision.pages.push(SeenPage {
                    page: req.page,
                    hash: req.hash,
                    items: req.items,
                });
                decision.pages.sort_by_key(|seen| seen.page);
                decision.pages_total = Some(req.pages);
                let cap = decision.created_ms.saturating_add(MAX_DECISION_LIFE_MS);
                decision.expires_ms = decision
                    .expires_ms
                    .max(now_ms.saturating_add(req.ttl_ms).min(cap));
                write_decision_tx(&tx, &ctx_bg, head.current_epoch, &d_pk, &decision, false)
                    .await?;

                if let Some((l_pk, mut l_rec)) = locked_login
                    && l_rec.decision == req.decision
                {
                    l_rec.expires_ms = l_rec.expires_ms.max(decision.expires_ms);
                    write_login_tx(&tx, &ctx_bg, head.current_epoch, &l_pk, &l_rec, false).await?;
                }
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(RenderedPage::Recorded(Box::new(decision)))
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn decide(
        &self,
        decision: &str,
        login: &str,
        browser_hash: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        self.decide_as(decision, Some((login, browser_hash)), choice, now_ms)
    }

    fn decide_local(
        &self,
        decision: &str,
        choice: &PageChoice,
        now_ms: i64,
    ) -> StateResult<DecidedPage> {
        self.decide_as(decision, None, choice, now_ms)
    }

    fn for_call(&self, command: &str, input_digest: &str) -> StateResult<Vec<Decision>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let cmd = command.to_owned();
        let dig = input_digest.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Vec<Decision>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = read_state_head(&tx, ctx_bg.schema()).await?;
                let pair = pair_bytes(&cmd, &dig);
                let mut call_lookups = Vec::with_capacity(head.live_epochs.len());
                for &ep in &head.live_epochs {
                    let lk = ctx_bg.epoch_lookup_key(ep)?;
                    call_lookups.push(lookup_value(&lk, LookupDomain::PersonCall, &pair));
                }
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, \
                                    created_ms, expires_ms, decided_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.{DECISIONS_TABLE} \
                             WHERE call_lookup OPERATOR(pg_catalog.=) ANY($1) \
                             ORDER BY created_ms DESC"
                        ),
                        &[&call_lookups],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut found = Vec::new();
                for r in rows {
                    let (_, d) = open_decision_row(&ctx_bg, &r)?;
                    if d.command == cmd && d.input_digest == dig {
                        found.push(d);
                    }
                }
                found.sort_by(|a, b| {
                    b.created_ms
                        .cmp(&a.created_ms)
                        .then_with(|| a.id.cmp(&b.id))
                });
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(found)
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }

    fn pending_for(
        &self,
        namespace: &str,
        subject: &str,
        caller_now_ms: i64,
    ) -> StateResult<Vec<Decision>> {
        umbel_store::blocking::check().map_err(|e| map_store_to_state(STORE, e))?;
        let ns = namespace.to_owned();
        let sub = subject.to_owned();
        let s = self.ctx.schema().as_str().to_owned();
        let ctx_bg = self.ctx.clone();

        let res: Result<Vec<Decision>, StoreError> =
            self.ctx.pool().runtime().block_on(async move {
                let mut client = ctx_bg.checkout_client().await?;
                let tx = begin_read_tx(&mut client, &TxAccess::Admin, true).await?;
                let head = read_state_head(&tx, ctx_bg.schema()).await?;
                let now_ms = effective_now_tx(&tx, ctx_bg.clock_mode(), caller_now_ms).await?;
                let pair = pair_bytes(&ns, &sub);
                let mut subj_lookups = Vec::with_capacity(head.live_epochs.len());
                for &ep in &head.live_epochs {
                    let lk = ctx_bg.epoch_lookup_key(ep)?;
                    subj_lookups.push(lookup_value(&lk, LookupDomain::PersonSubject, &pair));
                }
                let rows = tx
                    .query(
                        &format!(
                            "SELECT id_lookup, call_lookup, subject_lookup, epoch, status, \
                                    created_ms, expires_ms, decided_ms, wrapped_key, \
                                    sealed_mirror, sealed_body \
                             FROM {s}.{DECISIONS_TABLE} \
                             WHERE subject_lookup OPERATOR(pg_catalog.=) ANY($1) \
                               AND status OPERATOR(pg_catalog.=) 'pending' \
                               AND expires_ms OPERATOR(pg_catalog.>) $2 \
                             ORDER BY created_ms ASC"
                        ),
                        &[&subj_lookups, &now_ms],
                    )
                    .await
                    .map_err(|e| map_pg_error(&e))?;
                let mut found = Vec::new();
                for r in rows {
                    let (_, d) = open_decision_row(&ctx_bg, &r)?;
                    if d.for_.namespace == ns && d.for_.subject == sub && d.live(now_ms) {
                        found.push(d);
                    }
                }
                found.sort_by(|a, b| {
                    a.created_ms
                        .cmp(&b.created_ms)
                        .then_with(|| a.id.cmp(&b.id))
                });
                tx.commit().await.map_err(|e| map_pg_error(&e))?;
                Ok(found)
            });

        res.map_err(|e| map_store_to_state(STORE, e))
    }
}
