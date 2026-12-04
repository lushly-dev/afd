//! `invalidate` and `confirm` (phase 3 sections 4.1 and 8.7): each closes the current version and
//! inserts the next in one `BEGIN IMMEDIATE` transaction.

use rusqlite::{Connection, TransactionBehavior};
use umbel_store::memory::{
    Confirm, Invalidate, Invalidation, MemoryChangeKind, MemoryVersionMeta,
    content_hash_prefix_matches, format_instant, refuse_derivation,
};
use umbel_store::{Authority, Confirmation, ReaderFilter, StoreError};

use super::SqliteMemoryStore;
use super::keys;
use super::rows::{ChangeRow, RecordRow, insert_change, record_row};
use super::write::close;
use crate::error::Fail;

/// The record `id` if `reader` may read it, else `NotFound`, as for an absent one.
fn changeable(conn: &Connection, id: &str, reader: &ReaderFilter) -> Result<RecordRow, Fail> {
    match record_row(conn, id)? {
        Some(rec) if reader.admits(&rec.access) => Ok(rec),
        _ => Err(StoreError::NotFound.into()),
    }
}

fn agent_of(rec: &RecordRow) -> Option<&str> {
    rec.agent.as_ref().and_then(|a| a.id.as_deref())
}

impl SqliteMemoryStore {
    pub(super) fn do_invalidate(
        &self,
        req: Invalidate,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        umbel_store::blocking::check()?;
        self.pool.check_writable_side_effect_free()?;
        refuse_derivation(reader)?;
        req.check()?;
        self.pool.read(|_| Ok(()))?;
        self.roll_forward()?;
        self.pool.write(|conn| {
            self.pool.keys(|kc| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let rec = changeable(&tx, &req.id, reader)?;
                let keys = keys::lookup(kc, &[&rec.id])?;
                let key = keys.require(&rec.id)?;
                let current = rec.current(&tx, &self.space, key)?;
                if req.expect_version.is_some_and(|v| v != current.number) {
                    return Err(StoreError::Conflict {
                        current: Some(current.number.to_string()),
                    }
                    .into());
                }
                if req.valid_until <= current.valid_from || req.valid_until > req.at {
                    return Err(StoreError::invalid(
                        "an invalidation's validUntil must follow validFrom and not pass now",
                    )
                    .into());
                }
                let recorded = req.at.max(current.recorded_at);
                let invalidation = Invalidation {
                    at: recorded,
                    by: req.by.clone(),
                    reason: req.reason,
                    note: req.note.clone(),
                };
                let number = close(
                    &tx,
                    &self.space,
                    &rec.owner,
                    &rec.id,
                    key,
                    &current,
                    recorded,
                    req.trace_id.clone(),
                    |v| {
                        v.valid_until = Some(req.valid_until);
                        v.invalidation = Some(invalidation);
                    },
                )?;
                let rev = insert_change(
                    &tx,
                    &ChangeRow {
                        kind: MemoryChangeKind::Invalidated,
                        id: &rec.id,
                        record_version: number,
                        trace_id: req.trace_id.as_deref(),
                        actor: Some(&req.by),
                        at: recorded,
                        owner: &rec.owner,
                        agent: agent_of(&rec),
                        bytes: 0,
                        access: &rec.access,
                    },
                )?;
                tx.commit()?;
                Ok(MemoryVersionMeta {
                    id: rec.id.clone(),
                    record_version: number,
                    valid_until: Some(req.valid_until),
                    recorded_at: recorded,
                    rev,
                })
            })
        })
    }

    pub(super) fn do_confirm(
        &self,
        req: Confirm,
        reader: &ReaderFilter,
    ) -> Result<MemoryVersionMeta, StoreError> {
        umbel_store::blocking::check()?;
        self.pool.check_writable_side_effect_free()?;
        refuse_derivation(reader)?;
        self.pool.read(|_| Ok(()))?;
        self.roll_forward()?;
        self.pool.write(|conn| {
            self.pool.keys(|kc| {
                let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
                let rec = changeable(&tx, &req.id, reader)?;
                let keys = keys::lookup(kc, &[&rec.id])?;
                let key = keys.require(&rec.id)?;
                let current = rec.current(&tx, &self.space, key)?;
                let prior = current.authority()?;
                if rec.owner != req.by && !req.equivalents.contains(&rec.owner) {
                    return Err(StoreError::invalid(
                        "memory-confirm: a person confirms only their own records",
                    )
                    .into());
                }
                if !rec.flags.is_empty()
                    || matches!(prior, Authority::Transcript | Authority::Person)
                {
                    return Err(StoreError::invalid(
                        "memory-confirm: flagged, transcript and person records are not confirmed",
                    )
                    .into());
                }
                let Some(assurance) = req.assurance.clone().filter(|assurance| {
                    // A memory confirmation records terminal, verified or embedder at envelope
                    // version 3, or declared (with its evidence) at version 4 (D237); never
                    // local (H3).
                    assurance.is_valid(umbel_store::MEMORY_ENVELOPE_VERSION)
                        || (assurance.level == "declared"
                            && assurance.is_valid(umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION))
                }) else {
                    return Err(StoreError::invalid(
                        "memory-confirm: the host records how the person was proven (assurance)",
                    )
                    .into());
                };
                let body = rec.body(&self.space, key)?;
                if !content_hash_prefix_matches(&body.content_hash, &req.content_hash) {
                    return Err(StoreError::Conflict { current: None }.into());
                }
                let recorded = req.at.max(current.recorded_at);
                let number = close(
                    &tx,
                    &self.space,
                    &rec.owner,
                    &rec.id,
                    key,
                    &current,
                    recorded,
                    req.trace_id.clone(),
                    |v| {
                        // A confirmation records how its person was proven: envelope version 3
                        // for terminal, verified or embedder, or version 4 for declared with its
                        // evidence (D237), keeping memory record version 2. The version keeps its
                        // writer's principal, agent and chain; a version written before version 3
                        // recorded no chain, so its confirmed version carries an empty one.
                        v.envelope.authority = Some(Authority::Person.as_str().to_owned());
                        v.envelope.version = if assurance.level == "declared" {
                            umbel_store::DECLARED_ASSURANCE_ENVELOPE_VERSION
                        } else {
                            umbel_store::MEMORY_ENVELOPE_VERSION
                        };
                        if v.envelope.delegation_chain.is_none() {
                            v.envelope.delegation_chain = Some(Vec::new());
                        }
                        v.envelope.confirmation = Some(Confirmation {
                            by: req.by.clone(),
                            at: format_instant(recorded),
                            prior_authority: prior,
                            assurance: Some(assurance.clone()),
                        });
                    },
                )?;
                let rev = insert_change(
                    &tx,
                    &ChangeRow {
                        kind: MemoryChangeKind::Confirmed,
                        id: &rec.id,
                        record_version: number,
                        trace_id: req.trace_id.as_deref(),
                        actor: Some(&req.by),
                        at: recorded,
                        owner: &rec.owner,
                        agent: agent_of(&rec),
                        bytes: 0,
                        access: &rec.access,
                    },
                )?;
                tx.commit()?;
                Ok(MemoryVersionMeta {
                    id: rec.id.clone(),
                    record_version: number,
                    valid_until: current.valid_until,
                    recorded_at: recorded,
                    rev,
                })
            })
        })
    }
}
