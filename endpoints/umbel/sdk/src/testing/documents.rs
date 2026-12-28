//! Document and record grant families for [`TestServices`].

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;
use umbel_store::lane::{
    Affirmation, AffirmationSeen, Decision, Evidence, FindOrder, FindPage, KeyFilter, LabelSource,
    LaneRecord, MAX_FIND_LIMIT, MatchHit, MatchPage, MatchResult, MeaningState, OwnBasis, OwnInfo,
    RecordFind, RecordMatch, RecordRef, SourceSeen, Standing, StandingLabel, check_access_refs,
    normalise,
};
use umbel_store::{
    AccessSet, Change, ChangeKind, ContentHash, DocMeta, Document, DocumentWrite, Envelope, Expect,
    ListQuery, MAX_CHANGES_LIMIT, MAX_DOC_EXISTS_LOOKUP, MAX_DOC_META_LOOKUP, MAX_LIST_LIMIT, Page,
    ReaderFilter, Record, RecordMeta, Rev, canonical_json, meet_access, record_target,
};

use super::{
    SpaceState, StoredChange, StoredOwnMark, StoredRecord, TestServices, lock_state,
    store_error_to_host,
};
use crate::{
    CollectionMeta, DocumentServices, DocumentWriteServices, HostError, RecordPut,
    RecordPutOptions, RecordServices, RecordWriteServices,
};

const MAX_RECORD_PUT_MANY: usize = 256;

fn check_expect(existing: Option<(&ContentHash, Rev)>, expect: Expect) -> Result<(), HostError> {
    match expect {
        Expect::Any => Ok(()),
        Expect::Absent => match existing {
            Some((hash, _)) => Err(HostError::Conflict {
                current: Some(hash.as_str().to_owned()),
            }),
            None => Ok(()),
        },
        Expect::Hash(expected) => match existing {
            Some((hash, _)) if *hash == expected => Ok(()),
            other => Err(HostError::Conflict {
                current: other.map(|(h, _)| h.as_str().to_owned()),
            }),
        },
        Expect::Rev(expected) => match existing {
            Some((_, rev)) if rev == expected => Ok(()),
            other => Err(HostError::Conflict {
                current: other.map(|(_, r)| r.to_string()),
            }),
        },
    }
}

fn value_matches_key_filter(body: &Value, filter: &KeyFilter) -> bool {
    let Some(value) = filter.key.get(body) else {
        return false;
    };
    match value {
        Value::String(s) => filter.any.iter().any(|wanted| wanted == s),
        Value::Array(items) => items.iter().any(|item| {
            item.as_str()
                .is_some_and(|s| filter.any.iter().any(|wanted| wanted == s))
        }),
        _ => false,
    }
}

fn body_text_for_match(body: &Value) -> String {
    if let Some(obj) = body.as_object() {
        for key in ["statement", "text", "title", "body", "summary"] {
            if let Some(s) = obj.get(key).and_then(Value::as_str) {
                return s.to_owned();
            }
        }
    }
    body.to_string()
}

fn record_readable(record: &Record, reader: &ReaderFilter) -> bool {
    if record.envelope.access.is_empty() {
        return true;
    }
    AccessSet::new(record.envelope.access.iter().cloned())
        .is_ok_and(|access| reader.admits(&access))
}

/// The envelope's access set; `None` when it names none.
fn access_of(envelope: &Envelope) -> Result<Option<AccessSet>, HostError> {
    if envelope.access.is_empty() {
        return Ok(None);
    }
    AccessSet::new(envelope.access.iter().cloned())
        .map(Some)
        .map_err(store_error_to_host)
}

fn access_target_invalid(why: impl std::fmt::Display) -> HostError {
    HostError::Invalid(format!("RECORD_ACCESS_TARGET_INVALID: {why}"))
}

/// The access set a new record inherits from `targets`: the meet of theirs, or the writer's own
/// when that is empty or the writer cannot read it. The embedded store's
/// `resolve_inherited_access`.
fn inherited_access(
    space_state: &SpaceState,
    targets: &[RecordRef],
    reader: &ReaderFilter,
    principal: Option<&str>,
) -> Result<Vec<String>, HostError> {
    let mut combined: Option<Vec<String>> = None;
    for target in targets {
        let stored = space_state
            .records
            .get(&(target.kind.clone(), target.id.clone()))
            .filter(|stored| record_readable(&stored.record, reader))
            .ok_or_else(|| {
                access_target_invalid(format!(
                    "target `{}/{}` does not exist",
                    target.kind, target.id
                ))
            })?;
        // A record put here with no access set is readable by everyone.
        let mut tokens = stored.record.envelope.access.clone();
        if tokens.is_empty() {
            tokens.push("space".to_owned());
        }
        combined = Some(match combined {
            None => tokens,
            Some(current) => meet_access(&current, &tokens),
        });
    }
    if let Ok(set) = AccessSet::new(combined.unwrap_or_default())
        && set.readable_by(reader)
    {
        return Ok(set.tokens().to_vec());
    }
    let principal = principal.ok_or_else(|| {
        access_target_invalid("targets have no common access set readable by the writer")
    })?;
    let own = AccessSet::new([format!("principal:{principal}")]).map_err(access_target_invalid)?;
    Ok(own.tokens().to_vec())
}

fn compute_label(
    stored: &StoredRecord,
    space_state: &SpaceState,
    reader: &ReaderFilter,
) -> Option<StandingLabel> {
    let source = stored.evidence.as_ref().and_then(|ev| {
        let doc = space_state.documents.get(&ev.doc)?;
        if doc.content_hash != ev.doc_hash {
            return None;
        }
        let basis = if space_state
            .own_collections
            .iter()
            .any(|c| c.id == doc.collection)
        {
            Some(OwnBasis::Collection)
        } else if space_state
            .own_marks
            .get(&doc.id)
            .is_some_and(|mark| mark.content_hash == doc.content_hash)
        {
            Some(OwnBasis::Marked)
        } else {
            None
        }?;
        let seen = reader.admits(&doc.access).then(|| SourceSeen {
            doc: doc.id.clone(),
            content_hash: doc.content_hash.clone(),
            speaker: ev.speaker.clone(),
            units: ev.units.clone(),
            rule: ev.rule.clone(),
            stored_at: doc.envelope.observed_at.clone(),
            generated_at: doc.envelope.generated.as_ref().map(|g| g.at.clone()),
        });
        Some(LabelSource { basis, seen })
    });

    let standing = if stored.affirmed.is_some() {
        Standing::Affirmed
    } else if stored.evidence.as_ref().is_some_and(|ev| ev.verbatim) && source.is_some() {
        Standing::Attested
    } else {
        Standing::Unverified
    };

    Some(StandingLabel {
        standing,
        affirmed: stored.affirmed.clone(),
        source,
    })
}

fn stored_to_lane(
    stored: &StoredRecord,
    space_state: &SpaceState,
    reader: &ReaderFilter,
) -> LaneRecord {
    LaneRecord {
        record: stored.record.clone(),
        created_at: stored.created_at.clone(),
        flags: Vec::new(),
        label: compute_label(stored, space_state, reader),
    }
}

fn effective_admitted(standings: &[Standing], verified_only: bool) -> Vec<Standing> {
    let mut out = if standings.is_empty() {
        vec![Standing::Affirmed, Standing::Attested, Standing::Unverified]
    } else {
        standings.to_vec()
    };
    if verified_only {
        out.retain(|s| *s != Standing::Unverified);
    }
    out
}

fn admits_standing(
    label: Option<&StandingLabel>,
    standings: &[Standing],
    verified_only: bool,
) -> bool {
    let Some(label) = label else {
        return true;
    };
    let admitted = effective_admitted(standings, verified_only);
    admitted.contains(&label.standing)
}

fn word_overlap_score(needle: &str, haystack: &str) -> f64 {
    let norm_a = normalise(needle);
    let norm_b = normalise(haystack);
    let words_a: std::collections::BTreeSet<&str> = norm_a.split_whitespace().collect();
    let words_b: std::collections::BTreeSet<&str> = norm_b.split_whitespace().collect();
    if words_a.is_empty() || words_b.is_empty() {
        return 0.0;
    }
    let inter = words_a.intersection(&words_b).count() as f64;
    let union = words_a.union(&words_b).count() as f64;
    ((inter / union) * 10_000.0).round() / 10_000.0
}

impl DocumentServices for TestServices {
    fn doc_get(&self, space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        Ok(space_state
            .documents
            .get(id)
            .filter(|doc| reader.admits(&doc.access))
            .cloned())
    }

    fn doc_exists(&self, space: &str, ids: &[String]) -> Result<BTreeSet<String>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        if ids.len() > MAX_DOC_EXISTS_LOOKUP {
            return Err(HostError::Invalid(format!(
                "documents_exist takes at most {MAX_DOC_EXISTS_LOOKUP} ids"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut found = BTreeSet::new();
        for id in ids {
            if space_state
                .documents
                .get(id)
                .is_some_and(|doc| reader.admits(&doc.access))
            {
                found.insert(id.clone());
            }
        }
        Ok(found)
    }

    fn doc_metas(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeMap<String, DocMeta>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        if ids.len() > MAX_DOC_META_LOOKUP {
            return Err(HostError::Invalid(format!(
                "documents_meta takes at most {MAX_DOC_META_LOOKUP} ids"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut found = BTreeMap::new();
        for id in ids {
            if let Some(doc) = space_state
                .documents
                .get(id)
                .filter(|doc| reader.admits(&doc.access))
            {
                found.insert(id.clone(), doc.write.meta(doc.rev));
            }
        }
        Ok(found)
    }

    fn doc_list(&self, space: &str, query: &ListQuery) -> Result<Page<DocMeta>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        if query.limit == 0 || query.limit > MAX_LIST_LIMIT {
            return Err(HostError::Invalid(format!(
                "limit must be 1 to {MAX_LIST_LIMIT}"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
        let mut items = Vec::new();
        let mut has_more = false;
        for doc in space_state.documents.values() {
            if !reader.admits(&doc.access) {
                continue;
            }
            if let Some(after) = &query.after
                && doc.id <= *after
            {
                continue;
            }
            if let Some(collection) = &query.collection
                && doc.collection != *collection
            {
                continue;
            }
            if let Some(prefix) = &query.prefix
                && !doc.id.starts_with(prefix)
            {
                continue;
            }
            if let Some(doc_type) = &query.doc_type
                && doc.doc_type != *doc_type
            {
                continue;
            }
            if items.len() == limit {
                has_more = true;
                break;
            }
            items.push(doc.write.meta(doc.rev));
        }
        let next = if has_more {
            items.last().map(|m| m.id.clone())
        } else {
            None
        };
        Ok(Page { items, next })
    }

    fn doc_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        if limit == 0 || limit > MAX_CHANGES_LIMIT {
            return Err(HostError::Invalid(format!(
                "limit must be 1 to {MAX_CHANGES_LIMIT}"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        Ok(space_state
            .changes
            .iter()
            .filter(|c| c.change.rev > after)
            .filter(|c| c.access.as_ref().is_none_or(|a| reader.admits(a)))
            .filter(|c| trace.is_none_or(|t| c.change.trace_id.as_deref() == Some(t)))
            .take(limit)
            .map(|c| c.change.clone())
            .collect())
    }

    fn doc_position(&self, space: &str, rev: Rev) -> Result<Value, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("documents")?;
        let space_state = state.space_mut(space)?;
        if !self.sealed_positions {
            return Ok(Value::from(rev));
        }
        let reader = self.reader_filter(space_state);
        let readable_rev = space_state
            .changes
            .iter()
            .filter(|c| {
                c.change.rev <= rev && matches!(c.change.kind, ChangeKind::Put | ChangeKind::Delete)
            })
            .filter(|c| c.access.as_ref().is_none_or(|a| reader.admits(a)))
            .map(|c| c.change.rev)
            .max()
            .unwrap_or(0);
        let principal = self.effective_principal();
        if let Some(existing) = space_state
            .sealed_by_rev
            .get(&(principal.clone(), readable_rev))
        {
            return Ok(Value::String(existing.clone()));
        }
        space_state.sealed_counter = space_state.sealed_counter.saturating_add(1);
        let token = format!("r1.tok{}", space_state.sealed_counter);
        space_state
            .sealed_by_rev
            .insert((principal.clone(), readable_rev), token.clone());
        space_state
            .sealed_tokens
            .insert((principal, token.clone()), readable_rev);
        Ok(Value::String(token))
    }

    fn doc_position_of(&self, space: &str, value: &Value) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        let space_state = state.space(space)?;
        if !self.sealed_positions {
            return value
                .as_u64()
                .ok_or_else(|| HostError::Invalid("invalid position".to_owned()));
        }
        let token = value
            .as_str()
            .ok_or_else(|| HostError::Invalid("invalid position".to_owned()))?;
        let principal = self.effective_principal();
        space_state
            .sealed_tokens
            .get(&(principal, token.to_owned()))
            .copied()
            .ok_or_else(|| HostError::Invalid("invalid position".to_owned()))
    }

    fn reader_tokens(&self, space: &str) -> Result<Vec<String>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        let space_state = state.space(space)?;
        Ok(self.effective_tokens(space_state))
    }

    fn readable_collections(&self, space: &str) -> Result<Vec<CollectionMeta>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        Ok(space_state
            .collections
            .iter()
            .filter(|c| {
                AccessSet::new(c.access.iter().cloned()).is_ok_and(|access| reader.admits(&access))
            })
            .map(|c| CollectionMeta {
                id: c.id.clone(),
                kind: c.kind.clone(),
                access: c.access.clone(),
                sensitivity: c.sensitivity.clone(),
            })
            .collect())
    }

    fn doc_own(&self, space: &str, doc: &str) -> Result<Option<OwnInfo>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("documents")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let Some(stored) = space_state
            .documents
            .get(doc)
            .filter(|d| reader.admits(&d.access))
        else {
            return Ok(None);
        };
        if let Some(own_col) = space_state
            .own_collections
            .iter()
            .find(|c| c.id == stored.collection)
        {
            return Ok(Some(OwnInfo {
                basis: OwnBasis::Collection,
                speaker: own_col.speaker.clone(),
                content_hash: stored.content_hash.clone(),
                stored_at: stored.envelope.observed_at.clone(),
                generated_at: stored.envelope.generated.as_ref().map(|g| g.at.clone()),
            }));
        }
        if let Some(mark) = space_state.own_marks.get(doc)
            && mark.content_hash == stored.content_hash
        {
            return Ok(Some(OwnInfo {
                basis: OwnBasis::Marked,
                speaker: mark.speaker.clone(),
                content_hash: stored.content_hash.clone(),
                stored_at: mark.marked_at.clone(),
                generated_at: stored.envelope.generated.as_ref().map(|g| g.at.clone()),
            }));
        }
        Ok(None)
    }
}

impl DocumentWriteServices for TestServices {
    fn doc_put(
        &self,
        space: &str,
        doc: DocumentWrite,
        expect: Expect,
    ) -> Result<DocMeta, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("documents_write")?;
        doc.check(space).map_err(store_error_to_host)?;
        let at = if doc.envelope.observed_at.is_empty() {
            state.now_instant()
        } else {
            doc.envelope.observed_at.clone()
        };
        let trace_id = doc
            .envelope
            .trace_id
            .clone()
            .or_else(|| self.trace_id.clone());
        let space_state = state.space_mut(space)?;
        let existing = space_state
            .documents
            .get(&doc.id)
            .map(|d| (&d.content_hash, d.rev));
        check_expect(existing, expect)?;
        space_state.rev = space_state.rev.saturating_add(1);
        let rev = space_state.rev;
        let meta = doc.meta(rev);
        let id = doc.id.clone();
        let hash = doc.content_hash.as_str().to_owned();
        let access = doc.access.clone();
        space_state
            .documents
            .insert(id.clone(), Document { rev, write: doc });
        space_state.changes.push(StoredChange {
            change: Change {
                rev,
                kind: ChangeKind::Put,
                target: id,
                content_hash: Some(hash),
                trace_id,
                principal: self.principal.clone(),
                at,
            },
            access: Some(access),
        });
        Ok(meta)
    }

    fn doc_delete(
        &self,
        space: &str,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("documents_write")?;
        let at = if envelope.observed_at.is_empty() {
            state.now_instant()
        } else {
            envelope.observed_at
        };
        let trace_id = envelope.trace_id.or_else(|| self.trace_id.clone());
        let space_state = state.space_mut(space)?;
        let existing = space_state
            .documents
            .get(id)
            .ok_or_else(|| HostError::NotFound(format!("no document `{id}`")))?;
        let existing_hash = existing.content_hash.clone();
        let existing_rev = existing.rev;
        let existing_access = existing.access.clone();
        check_expect(Some((&existing_hash, existing_rev)), expect)?;
        space_state.documents.remove(id);
        space_state.own_marks.remove(id);
        space_state.rev = space_state.rev.saturating_add(1);
        let rev = space_state.rev;
        space_state.changes.push(StoredChange {
            change: Change {
                rev,
                kind: ChangeKind::Delete,
                target: id.to_owned(),
                content_hash: Some(existing_hash.as_str().to_owned()),
                trace_id,
                principal: self.principal.clone(),
                at,
            },
            access: Some(existing_access),
        });
        Ok(rev)
    }
}

impl RecordServices for TestServices {
    fn record_get(&self, space: &str, kind: &str, id: &str) -> Result<Option<Record>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("records")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        Ok(space_state
            .records
            .get(&(kind.to_owned(), id.to_owned()))
            .filter(|stored| record_readable(&stored.record, &reader))
            .map(|stored| stored.record.clone()))
    }

    fn record_list(
        &self,
        space: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<Record>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("records")?;
        if limit == 0 || limit > MAX_LIST_LIMIT {
            return Err(HostError::Invalid(format!(
                "limit must be 1 to {MAX_LIST_LIMIT}"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        let mut items = Vec::new();
        let mut has_more = false;
        for ((k, id), stored) in &space_state.records {
            if k != kind || !record_readable(&stored.record, &reader) {
                continue;
            }
            if after.is_some_and(|cursor| id.as_str() <= cursor) {
                continue;
            }
            if items.len() == limit {
                has_more = true;
                break;
            }
            items.push(stored.record.clone());
        }
        let next = if has_more {
            items.last().map(|r| r.id.clone())
        } else {
            None
        };
        Ok(Page { items, next })
    }

    fn record_read(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        standings: &[Standing],
        verified_only: bool,
    ) -> Result<Option<LaneRecord>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("records")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let Some(stored) = space_state
            .records
            .get(&(kind.to_owned(), id.to_owned()))
            .filter(|s| record_readable(&s.record, &reader))
        else {
            return Ok(None);
        };
        let lane = stored_to_lane(stored, space_state, &reader);
        if admits_standing(lane.label.as_ref(), standings, verified_only) {
            Ok(Some(lane))
        } else {
            Ok(None)
        }
    }

    fn record_find(&self, space: &str, query: &RecordFind) -> Result<FindPage, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("records")?;
        if query.limit == 0 || query.limit > MAX_FIND_LIMIT {
            return Err(HostError::Invalid(format!(
                "RECORD_QUERY_INVALID: limit must be 1 to {MAX_FIND_LIMIT}"
            )));
        }
        if query.order == FindOrder::Rank && query.text.is_none() {
            return Err(HostError::Invalid(
                "RECORD_QUERY_INVALID: order `rank` requires a text query".to_owned(),
            ));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let admitted = effective_admitted(&query.standings, query.verified_only);
        let mut matched: Vec<(f64, LaneRecord)> = Vec::new();
        for ((k, _), stored) in &space_state.records {
            if k != &query.kind || !record_readable(&stored.record, &reader) {
                continue;
            }
            if !query
                .keys
                .iter()
                .all(|filter| value_matches_key_filter(&stored.record.body, filter))
            {
                continue;
            }
            let lane = stored_to_lane(stored, space_state, &reader);
            if !admits_standing(lane.label.as_ref(), &query.standings, query.verified_only) {
                continue;
            }
            let score = if let Some(text_query) = &query.text {
                let haystack = if text_query.fields.is_empty() {
                    body_text_for_match(&stored.record.body)
                } else {
                    text_query
                        .fields
                        .iter()
                        .filter_map(|p| p.get(&stored.record.body).and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join(" ")
                };
                let needle = text_query.query.to_lowercase();
                let hay_lower = haystack.to_lowercase();
                let s = word_overlap_score(&text_query.query, &haystack);
                if s == 0.0 && !hay_lower.contains(&needle) {
                    continue;
                }
                if s > 0.0 { s } else { 0.0001 }
            } else {
                0.0
            };
            matched.push((score, lane));
        }
        match query.order {
            FindOrder::Id => matched.sort_by(|a, b| a.1.record.id.cmp(&b.1.record.id)),
            FindOrder::Recent => matched.sort_by(|a, b| {
                b.1.created_at
                    .cmp(&a.1.created_at)
                    .then_with(|| a.1.record.id.cmp(&b.1.record.id))
            }),
            FindOrder::Rank => matched.sort_by(|a, b| {
                b.0.total_cmp(&a.0)
                    .then_with(|| a.1.record.id.cmp(&b.1.record.id))
            }),
        }
        let total = query.total.then_some(matched.len() as u64);
        let start = match &query.after {
            None => 0_usize,
            Some(cursor) => match query.order {
                FindOrder::Id => matched
                    .iter()
                    .position(|(_, item)| item.record.id.as_str() > cursor.as_str())
                    .unwrap_or(matched.len()),
                FindOrder::Recent | FindOrder::Rank => matched
                    .iter()
                    .position(|(_, item)| item.record.id == *cursor)
                    .map(|pos| pos + 1)
                    .ok_or_else(|| {
                        HostError::Invalid(format!(
                            "RECORD_QUERY_INVALID: unknown cursor `{cursor}`"
                        ))
                    })?,
            },
        };
        let limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
        let remaining = matched.get(start..).unwrap_or(&[]);
        let items: Vec<LaneRecord> = remaining
            .iter()
            .take(limit)
            .map(|(_, item)| item.clone())
            .collect();
        let next = if start.saturating_add(items.len()) < matched.len() {
            items.last().map(|item| item.record.id.clone())
        } else {
            None
        };
        Ok(FindPage {
            items,
            next,
            total,
            admitted,
            cut: false,
        })
    }

    fn record_match(&self, space: &str, query: &RecordMatch) -> Result<MatchPage, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("records")?;
        if query.texts.is_empty() || query.k == 0 {
            return Err(HostError::Invalid(
                "RECORD_QUERY_INVALID: match requires at least one text and k >= 1".to_owned(),
            ));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let admitted = effective_admitted(&query.standings, query.verified_only);
        let candidates: Vec<(LaneRecord, String)> = space_state
            .records
            .iter()
            .filter(|((k, id), stored)| {
                k == &query.kind
                    && !query.exclude.contains(id)
                    && record_readable(&stored.record, &reader)
            })
            .filter(|(_, stored)| {
                query
                    .keys
                    .iter()
                    .all(|filter| value_matches_key_filter(&stored.record.body, filter))
            })
            .filter_map(|(_, stored)| {
                let lane = stored_to_lane(stored, space_state, &reader);
                if admits_standing(lane.label.as_ref(), &query.standings, query.verified_only) {
                    let text = body_text_for_match(&stored.record.body);
                    Some((lane, text))
                } else {
                    None
                }
            })
            .collect();

        let k = usize::try_from(query.k).unwrap_or(usize::MAX);
        let mut results = Vec::with_capacity(query.texts.len());
        for text in &query.texts {
            let norm_query = normalise(text);
            let mut identical = Vec::new();
            let mut nearest = Vec::new();
            for (lane, candidate_text) in &candidates {
                if normalise(candidate_text) == norm_query {
                    identical.push(MatchHit {
                        id: lane.record.id.clone(),
                        rev: lane.record.rev,
                        text: candidate_text.clone(),
                        flags: lane.flags.clone(),
                        label: lane.label.clone(),
                        words: None,
                        meaning: None,
                        fused: None,
                    });
                } else {
                    let score = word_overlap_score(text, candidate_text);
                    if score > 0.0 {
                        nearest.push(MatchHit {
                            id: lane.record.id.clone(),
                            rev: lane.record.rev,
                            text: candidate_text.clone(),
                            flags: lane.flags.clone(),
                            label: lane.label.clone(),
                            words: Some(score),
                            meaning: None,
                            fused: Some(score),
                        });
                    }
                }
            }
            identical.sort_by(|a, b| a.id.cmp(&b.id));
            nearest.sort_by(|a, b| {
                b.fused
                    .unwrap_or(0.0)
                    .total_cmp(&a.fused.unwrap_or(0.0))
                    .then_with(|| a.id.cmp(&b.id))
            });
            nearest.truncate(k);
            results.push(MatchResult {
                identical,
                nearest,
                cut: false,
            });
        }
        Ok(MatchPage {
            results,
            admitted,
            meaning: MeaningState::Off,
        })
    }
}

impl TestServices {
    /// A put of a record; `declared` for the calls that only a declared kind takes.
    #[allow(clippy::too_many_arguments)]
    fn put_record(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        mut envelope: Envelope,
        expect: Expect,
        options: RecordPutOptions,
        declared: bool,
    ) -> Result<RecordMeta, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("records_write")?;
        let mut targets: Vec<RecordRef> = Vec::with_capacity(options.inherit_access_from.len());
        for target in options.inherit_access_from {
            if !targets.contains(&target) {
                targets.push(target);
            }
        }
        check_access_refs(&targets).map_err(access_target_invalid)?;
        let ns = state.namespace.clone();
        let now = state.now_instant();
        let at = if envelope.observed_at.is_empty() {
            now
        } else {
            envelope.observed_at.clone()
        };
        let trace_id = envelope.trace_id.clone().or_else(|| self.trace_id.clone());
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        let key = (kind.to_owned(), id.to_owned());
        if let Some(existing_stored) = space_state.records.get(&key)
            && !record_readable(&existing_stored.record, &reader)
        {
            return Err(HostError::Conflict { current: None });
        }
        let existing = space_state
            .records
            .get(&key)
            .map(|stored| (&stored.record.content_hash, stored.record.rev));
        check_expect(existing, expect)?;
        let inherited = if targets.is_empty() {
            None
        } else {
            let principal = self.principal.as_deref();
            Some(inherited_access(space_state, &targets, &reader, principal)?)
        };
        // The set the plugin sent is checked even when another takes its place.
        let sent = access_of(&envelope)?;
        let previous = space_state.records.get(&key);
        let declared = declared || previous.is_some_and(|p| p.declared);
        let access = match (previous, inherited) {
            // A record of a declared kind that exists keeps its access set.
            (Some(previous), _) if declared => {
                envelope.access.clone_from(&previous.record.envelope.access);
                access_of(&envelope)?
            }
            (None, Some(inherited)) => {
                envelope.access = inherited;
                access_of(&envelope)?
            }
            _ => sent,
        };
        let canonical = canonical_json(&body);
        let content_hash = ContentHash::of(canonical.as_bytes());
        space_state.rev = space_state.rev.saturating_add(1);
        let rev = space_state.rev;
        let created_at = previous.map_or_else(|| at.clone(), |p| p.created_at.clone());
        let evidence = options
            .evidence
            .or_else(|| previous.and_then(|p| p.evidence.clone()));
        let affirmed = previous.and_then(|p| p.affirmed.clone());
        space_state.records.insert(
            key,
            StoredRecord {
                record: Record {
                    ns: ns.clone(),
                    kind: kind.to_owned(),
                    id: id.to_owned(),
                    rev,
                    content_hash: content_hash.clone(),
                    body,
                    envelope,
                },
                created_at,
                evidence,
                affirmed,
                declared,
            },
        );
        space_state.changes.push(StoredChange {
            change: Change {
                rev,
                kind: ChangeKind::Record,
                target: record_target(&ns, kind, id),
                content_hash: Some(content_hash.as_str().to_owned()),
                trace_id,
                principal: self.principal.clone(),
                at,
            },
            access,
        });
        Ok(RecordMeta {
            ns,
            kind: kind.to_owned(),
            id: id.to_owned(),
            rev,
            content_hash,
        })
    }
}

impl RecordWriteServices for TestServices {
    fn record_put(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, HostError> {
        self.put_record(
            space,
            kind,
            id,
            body,
            envelope,
            expect,
            RecordPutOptions::default(),
            false,
        )
    }

    fn record_put_cited(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
        evidence: Evidence,
    ) -> Result<RecordMeta, HostError> {
        self.record_put_with(
            space,
            kind,
            id,
            body,
            envelope,
            expect,
            RecordPutOptions::default().with_evidence(evidence),
        )
    }

    fn record_put_with(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        body: Value,
        envelope: Envelope,
        expect: Expect,
        options: RecordPutOptions,
    ) -> Result<RecordMeta, HostError> {
        self.put_record(space, kind, id, body, envelope, expect, options, true)
    }

    fn record_put_many(
        &self,
        space: &str,
        puts: Vec<RecordPut>,
    ) -> Result<Vec<Result<RecordMeta, HostError>>, HostError> {
        self.check_space_access(space)?;
        {
            let state = lock_state(&self.state);
            state.check_grant("records_write")?;
            let _ = state.space(space)?;
        }
        if puts.len() > MAX_RECORD_PUT_MANY {
            return Err(HostError::Invalid(format!(
                "RECORD_PUTS_TOO_MANY: at most {MAX_RECORD_PUT_MANY} puts per call"
            )));
        }
        Ok(puts
            .into_iter()
            .map(|put| {
                self.record_put_with(
                    space,
                    &put.kind,
                    &put.id,
                    put.body,
                    put.envelope,
                    put.expect,
                    put.options,
                )
            })
            .collect())
    }

    fn record_decide(
        &self,
        space: &str,
        kind: &str,
        id: &str,
        decision: Decision,
    ) -> Result<StandingLabel, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("records_write")?;
        let (by, level, assurance) = self.require_person_decision()?;
        let ns = state.namespace.clone();
        let at = state.now_instant();
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        let key = (kind.to_owned(), id.to_owned());
        let Some(stored) = space_state
            .records
            .get(&key)
            .filter(|s| record_readable(&s.record, &reader))
        else {
            return Err(HostError::NotFound(format!("no record `{kind}/{id}`")));
        };
        let access = if stored.record.envelope.access.is_empty() {
            None
        } else {
            Some(
                AccessSet::new(stored.record.envelope.access.iter().cloned())
                    .map_err(store_error_to_host)?,
            )
        };
        let new_affirmed = match decision {
            Decision::Affirm => Some(Affirmation {
                at: at.clone(),
                level,
                seen: Some(AffirmationSeen { by, assurance }),
            }),
            Decision::Withdraw => None,
        };
        if let Some(stored_mut) = space_state.records.get_mut(&key) {
            stored_mut.affirmed = new_affirmed;
        }
        let label = space_state
            .records
            .get(&key)
            .and_then(|s| compute_label(s, space_state, &reader))
            .unwrap_or(StandingLabel {
                standing: Standing::Unverified,
                affirmed: None,
                source: None,
            });
        space_state.rev = space_state.rev.saturating_add(1);
        let rev = space_state.rev;
        space_state.changes.push(StoredChange {
            change: Change {
                rev,
                kind: ChangeKind::Standing,
                target: record_target(&ns, kind, id),
                content_hash: None,
                trace_id: self.trace_id.clone(),
                principal: self.principal.clone(),
                at,
            },
            access,
        });
        Ok(label)
    }

    fn doc_own_mark(
        &self,
        space: &str,
        doc: &str,
        content_hash: &ContentHash,
        speaker: Option<&str>,
    ) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("records_write")?;
        state.check_grant("documents")?;
        let _ = self.require_person_decision()?;
        let at = state.now_instant();
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        let stored = space_state
            .documents
            .get(doc)
            .filter(|d| reader.admits(&d.access))
            .ok_or_else(|| HostError::NotFound(format!("no document `{doc}`")))?;
        if stored.content_hash != *content_hash {
            return Err(HostError::Conflict {
                current: Some(stored.content_hash.as_str().to_owned()),
            });
        }
        let access = stored.access.clone();
        space_state.own_marks.insert(
            doc.to_owned(),
            StoredOwnMark {
                content_hash: content_hash.clone(),
                speaker: speaker.map(str::to_owned),
                marked_at: at.clone(),
            },
        );
        space_state.rev = space_state.rev.saturating_add(1);
        let rev = space_state.rev;
        space_state.changes.push(StoredChange {
            change: Change {
                rev,
                kind: ChangeKind::Standing,
                target: doc.to_owned(),
                content_hash: None,
                trace_id: self.trace_id.clone(),
                principal: self.principal.clone(),
                at,
            },
            access: Some(access),
        });
        Ok(rev)
    }

    fn doc_own_unmark(&self, space: &str, doc: &str) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("records_write")?;
        state.check_grant("documents")?;
        let _ = self.require_person_decision()?;
        let at = state.now_instant();
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        let access = space_state
            .documents
            .get(doc)
            .filter(|d| reader.admits(&d.access))
            .map(|d| d.access.clone());
        if access.is_none() || space_state.own_marks.remove(doc).is_none() {
            return Err(HostError::NotFound(format!(
                "document `{doc}` is not marked"
            )));
        }
        space_state.rev = space_state.rev.saturating_add(1);
        let rev = space_state.rev;
        space_state.changes.push(StoredChange {
            change: Change {
                rev,
                kind: ChangeKind::Standing,
                target: doc.to_owned(),
                content_hash: None,
                trace_id: self.trace_id.clone(),
                principal: self.principal.clone(),
                at,
            },
            access,
        });
        Ok(rev)
    }

    fn record_forget_history(&self, space: &str, kind: &str, id: &str) -> Result<u64, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("records_write")?;
        let ns = state.namespace.clone();
        let space_state = state.space_mut(space)?;
        let Some(stored) = space_state.records.get(&(kind.to_owned(), id.to_owned())) else {
            return Err(HostError::NotFound(format!("no record `{kind}/{id}`")));
        };
        let current_rev = stored.record.rev;
        let target = record_target(&ns, kind, id);
        let mut cleared = 0_u64;
        for entry in &mut space_state.changes {
            if entry.change.kind == ChangeKind::Record
                && entry.change.target == target
                && entry.change.rev < current_rev
                && entry.change.content_hash.take().is_some()
            {
                cleared = cleared.saturating_add(1);
            }
        }
        Ok(cleared)
    }
}
