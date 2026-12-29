//! Memory grant families for [`TestServices`].

use std::collections::BTreeMap;

use umbel_store::memory::{
    ClassCounts, Confirm, EntryReceipt, EntryState, EraseTarget, ForgetReceipt, Invalidate,
    Invalidation, InvalidationReason, KeyFileState, LeftOut, LeftOutCounts, MAX_MEMORY_LIST_LIMIT,
    MAX_RECALL_LIMIT, MemoryChange, MemoryChangeKind, MemoryCounts, MemoryCursor, MemoryList,
    MemoryMeta, MemoryPage, MemoryReceipt, MemoryUsage, MemoryVersionMeta, Observations, Occur,
    QueryTerm, RecallHit, RecallPage, RecallQuery, ReindexReceipt, Retention, SweepReceipt,
    TermField, WalState, content_hash_prefix_matches, erase_plan,
};
use umbel_store::{
    AccessSet, AsOf, Authority, ForgetSelector, MemoryClass, MemoryRecord, Millis, ReadFlags,
    ReaderFilter, Rev,
};

use super::{SpaceState, StoredMemoryChange, TestServices, lock_state, store_error_to_host};
use crate::{
    EraseAnswer, EraseCall, ErasePreview, HostError, LeftOutQuery, MemoryPath, MemoryServices,
    MemoryWriteRequest, MemoryWriteServices,
};

fn version_at(versions: &[MemoryRecord], as_of: AsOf) -> Option<&MemoryRecord> {
    versions.iter().rev().find(|record| {
        as_of.matches(
            (record.recorded_at, record.recorded_until),
            (record.valid_from, record.valid_until),
        )
    })
}

fn admits_flags(record: &MemoryRecord, flags: ReadFlags) -> bool {
    if !flags.include_flagged && !record.flags.is_empty() {
        return false;
    }
    if !flags.include_expired && record.expires_at <= flags.now {
        return false;
    }
    true
}

fn record_meta(record: &MemoryRecord) -> MemoryMeta {
    MemoryMeta {
        id: record.id.clone(),
        record_version: record.record_version,
        class: record.class,
        scope: record.scope.clone(),
        subject: record.subject.clone(),
        tags: record.tags.clone(),
        access: record.access.clone(),
        sensitivity: record.sensitivity,
        flags: record.flags.clone(),
        authority: record.authority().unwrap_or(Authority::Agent),
        origin: record.provenance.origin,
        valid_from: record.valid_from,
        valid_until: record.valid_until,
        recorded_at: record.recorded_at,
        expires_at: record.expires_at,
    }
}

fn term_matches(record: &MemoryRecord, term: &QueryTerm) -> bool {
    let needle = term.text.to_lowercase();
    let check_text = |text: &str| {
        let lower = text.to_lowercase();
        if term.prefix {
            lower
                .split(|c: char| !c.is_alphanumeric())
                .any(|word| word.starts_with(&needle))
        } else {
            lower.contains(&needle)
        }
    };
    match term.field {
        Some(TermField::Subject) => check_text(&record.subject),
        Some(TermField::Tags) => record.tags.iter().any(|t| check_text(t)),
        Some(TermField::Body) => check_text(&record.text),
        None => {
            check_text(&record.subject)
                || check_text(&record.text)
                || record.tags.iter().any(|t| check_text(t))
        }
    }
}

fn query_matches(record: &MemoryRecord, query: &umbel_store::MemoryQuery) -> bool {
    let terms = query.terms();
    for term in terms {
        if term.occur == Occur::Must && !term_matches(record, term) {
            return false;
        }
        if term.occur == Occur::MustNot && term_matches(record, term) {
            return false;
        }
    }
    let has_must = terms.iter().any(|t| t.occur == Occur::Must);
    if has_must {
        true
    } else {
        terms
            .iter()
            .filter(|t| t.occur == Occur::Should)
            .any(|t| term_matches(record, t))
    }
}

fn select_erase_targets(space_state: &SpaceState, call: &EraseCall) -> Vec<EraseTarget> {
    let mut targets: Vec<EraseTarget> = space_state
        .memory_records
        .iter()
        .filter_map(|(id, versions)| {
            let latest = versions.last()?;
            let owned = latest.scope.principal == call.principal;
            let listed = call
                .ids
                .as_ref()
                .is_none_or(|wanted| wanted.iter().any(|w| w == id));
            (owned && listed).then(|| EraseTarget {
                id: id.clone(),
                record_version: latest.record_version,
            })
        })
        .collect();
    targets.sort();
    targets
}

fn derive_memory_access(
    path: MemoryPath,
    share: Option<&str>,
    principal: &str,
    reader: &ReaderFilter,
    sharing_writer: bool,
) -> Result<AccessSet, HostError> {
    let owner_token = format!("principal:{principal}");
    if path == MemoryPath::Capture {
        return AccessSet::new([owner_token]).map_err(store_error_to_host);
    }
    match share {
        None | Some("private") => AccessSet::new([owner_token]).map_err(store_error_to_host),
        Some("space") if !sharing_writer => Err(HostError::NotGranted(
            "MEMORY_SHARE_NOT_ALLOWED: sharing with the space needs a sharing writer".into(),
        )),
        Some("space") => AccessSet::new(["space"]).map_err(store_error_to_host),
        Some(group) if group.starts_with("group:") => {
            let held = reader.token_list().unwrap_or_default();
            if !sharing_writer || !held.iter().any(|token| token == group) {
                return Err(HostError::NotGranted(format!(
                    "MEMORY_SHARE_NOT_ALLOWED: sharing with `{group}` needs a writer who holds it"
                )));
            }
            AccessSet::new([group]).map_err(store_error_to_host)
        }
        Some(other) => Err(HostError::Invalid(format!(
            "unsupported share `{other}`; use private, space, or group:<id>"
        ))),
    }
}

fn derive_memory_authority(path: MemoryPath, person: bool) -> &'static str {
    match path {
        MemoryPath::Remember => {
            if person {
                "person"
            } else {
                "agent"
            }
        }
        MemoryPath::Capture if person => "transcript",
        MemoryPath::Capture => "agent",
        MemoryPath::Import => "import",
    }
}

/// The terminal check, or a hosted person-page decision: `verified` with no evidence, or
/// `declared` with valid evidence, as the host's `verified_decision` admits.
fn has_memory_person_authority(services: &TestServices) -> bool {
    services.person
        || services.person_decision.as_ref().is_some_and(|d| {
            match (d.level.as_str(), &d.evidence) {
                ("verified", None) => true,
                ("declared", Some(evidence)) => evidence.is_valid(),
                _ => false,
            }
        })
}

fn check_memory_authority(services: &TestServices, record: &MemoryRecord) -> Result<(), HostError> {
    if record.authority() == Some(Authority::Person) && !has_memory_person_authority(services) {
        return Err(HostError::NotGranted(format!(
            "MEMORY_AUTHORITY_TOO_LOW: mutating person-authority record `{}` requires person authority",
            record.id
        )));
    }
    Ok(())
}

fn memory_not_found(id: &str) -> HostError {
    HostError::NotFound(format!(
        "MEMORY_NOT_FOUND: no record `{id}` the caller can read"
    ))
}

/// The current version of `id`, when `reader` can read it.
fn readable_current<'a>(
    space_state: &'a SpaceState,
    id: &str,
    reader: &ReaderFilter,
) -> Option<&'a MemoryRecord> {
    space_state
        .memory_records
        .get(id)
        .and_then(|versions| versions.last())
        .filter(|record| reader.admits(&record.access))
}

/// The record a call may invalidate or supersede, checked in the host's order (`may_change`):
/// readable, then authority, then ownership.
fn replaceable<'a>(
    services: &TestServices,
    space_state: &'a SpaceState,
    id: &str,
    reader: &ReaderFilter,
    caller: &str,
) -> Result<&'a MemoryRecord, HostError> {
    let current = readable_current(space_state, id, reader).ok_or_else(|| memory_not_found(id))?;
    check_memory_authority(services, current)?;
    if current.scope.principal != caller {
        return Err(HostError::NotGranted(format!(
            "MEMORY_NOT_OWNED: `{caller}` does not own `{id}`"
        )));
    }
    Ok(current)
}

impl MemoryServices for TestServices {
    fn memory_get(
        &self,
        space: &str,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
    ) -> Result<Option<MemoryRecord>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let Some(versions) = space_state.memory_records.get(id) else {
            return Ok(None);
        };
        Ok(version_at(versions, as_of)
            .filter(|record| reader.admits(&record.access) && admits_flags(record, flags))
            .cloned())
    }

    fn memory_history(&self, space: &str, id: &str) -> Result<Vec<MemoryRecord>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        Ok(space_state
            .memory_records
            .get(id)
            .into_iter()
            .flatten()
            .filter(|record| reader.admits(&record.access))
            .cloned()
            .collect())
    }

    fn memory_list(&self, space: &str, query: &MemoryList) -> Result<MemoryPage, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        if query.limit == 0 || query.limit > MAX_MEMORY_LIST_LIMIT {
            return Err(HostError::Invalid(format!(
                "limit must be 1 to {MAX_MEMORY_LIST_LIMIT}"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut items: Vec<MemoryMeta> = space_state
            .memory_records
            .values()
            .filter_map(|versions| version_at(versions, query.as_of))
            .filter(|record| reader.admits(&record.access) && admits_flags(record, query.flags))
            .filter(|record| query.scope.admits(&record.scope))
            .filter(|record| query.classes.is_empty() || query.classes.contains(&record.class))
            .filter(|record| query.tags.iter().all(|t| record.tags.contains(t)))
            .filter(|record| {
                let auth = record.authority().unwrap_or(Authority::Agent);
                query.authorities.is_empty() || query.authorities.contains(&auth)
            })
            .filter(|record| {
                query.push.as_ref().is_none_or(|push| {
                    push.admits(
                        &record.scope.principal,
                        record.authority().unwrap_or(Authority::Agent),
                        record.scope.project.as_deref(),
                        &query.scope.project,
                        !record.flags.is_empty(),
                    )
                })
            })
            .map(record_meta)
            .collect();
        items.sort_by(|a, b| {
            b.recorded_at
                .cmp(&a.recorded_at)
                .then_with(|| a.id.cmp(&b.id))
        });
        if let Some(after) = &query.after {
            items.retain(|item| after.precedes(item.recorded_at, &item.id));
        }
        let limit = usize::try_from(query.limit).unwrap_or(usize::MAX);
        let has_more = items.len() > limit;
        items.truncate(limit);
        let next = if has_more {
            items.last().map(|item| MemoryCursor {
                recorded_at: item.recorded_at,
                id: item.id.clone(),
            })
        } else {
            None
        };
        Ok(MemoryPage {
            items,
            next,
            unreadable: 0,
        })
    }

    fn memory_recall(&self, space: &str, query: &RecallQuery) -> Result<RecallPage, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        if query.limit == 0 || query.limit > MAX_RECALL_LIMIT {
            return Err(HostError::Invalid(format!(
                "limit must be 1 to {MAX_RECALL_LIMIT}"
            )));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut records: Vec<MemoryRecord> = space_state
            .memory_records
            .values()
            .filter_map(|versions| version_at(versions, query.as_of))
            .filter(|record| reader.admits(&record.access) && admits_flags(record, query.flags))
            .filter(|record| query.scope.admits(&record.scope))
            .filter(|record| query.classes.is_empty() || query.classes.contains(&record.class))
            .filter(|record| query.tags.iter().all(|t| record.tags.contains(t)))
            .filter(|record| {
                let auth = record.authority().unwrap_or(Authority::Agent);
                query.authorities.is_empty() || query.authorities.contains(&auth)
            })
            .filter(|record| {
                query.push.as_ref().is_none_or(|push| {
                    push.admits(
                        &record.scope.principal,
                        record.authority().unwrap_or(Authority::Agent),
                        record.scope.project.as_deref(),
                        &query.scope.project,
                        !record.flags.is_empty(),
                    )
                })
            })
            .filter(|record| query_matches(record, &query.query))
            .cloned()
            .collect();
        records.sort_by(|a, b| {
            b.authority()
                .map_or(0, Authority::tier)
                .cmp(&a.authority().map_or(0, Authority::tier))
                .then_with(|| b.recorded_at.cmp(&a.recorded_at))
                .then_with(|| a.id.cmp(&b.id))
        });
        records.truncate(usize::try_from(query.limit).unwrap_or(usize::MAX));
        let hits = records
            .into_iter()
            .enumerate()
            .map(|(idx, record)| {
                let snippet = record.text.clone();
                RecallHit {
                    rank: u32::try_from(idx + 1).unwrap_or(u32::MAX),
                    record,
                    snippet,
                }
            })
            .collect();
        Ok(RecallPage {
            hits,
            unreadable: 0,
        })
    }

    fn memory_left_out(&self, space: &str, query: &LeftOutQuery) -> Result<LeftOut, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut by_class: BTreeMap<MemoryClass, LeftOutCounts> = BTreeMap::new();
        for versions in space_state.memory_records.values() {
            let Some(record) = version_at(versions, query.as_of) else {
                continue;
            };
            if !reader.admits(&record.access) || record.expires_at <= query.now {
                continue;
            }
            if !query.scope.admits(&record.scope) {
                continue;
            }
            if !query.classes.is_empty() && !query.classes.contains(&record.class) {
                continue;
            }
            let counts = by_class.entry(record.class).or_default();
            if !record.flags.is_empty() {
                counts.flagged += 1;
            } else if !query.push.admits(
                &record.scope.principal,
                record.authority().unwrap_or(Authority::Agent),
                record.scope.project.as_deref(),
                &query.scope.project,
                false,
            ) {
                counts.authority += 1;
            }
        }
        Ok(LeftOut { by_class })
    }

    fn memory_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        Ok(space_state
            .memory_changes
            .iter()
            .filter(|c| c.change.rev > after && reader.admits(&c.access))
            .filter(|c| trace.is_none_or(|t| c.change.trace_id.as_deref() == Some(t)))
            .take(limit)
            .map(|c| c.change.clone())
            .collect())
    }

    fn memory_counts(
        &self,
        space: &str,
        now: Millis,
        expiring_within_ms: Millis,
    ) -> Result<MemoryCounts, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        let mut by_class: BTreeMap<MemoryClass, ClassCounts> = BTreeMap::new();
        let soon_cutoff = now.saturating_add(expiring_within_ms);
        for versions in space_state.memory_records.values() {
            let Some(record) = versions.last().filter(|r| reader.admits(&r.access)) else {
                continue;
            };
            let counts = by_class.entry(record.class).or_default();
            if record.expires_at <= now {
                counts.expired += 1;
            } else if record.valid_until.is_some_and(|end| end <= now) {
                counts.invalidated += 1;
            } else if record.valid_from > now {
                counts.not_yet_valid += 1;
            } else {
                if record.flags.is_empty() {
                    counts.live += 1;
                } else {
                    counts.flagged += 1;
                }
                if record.expires_at <= soon_cutoff {
                    counts.expiring_soon += 1;
                }
            }
        }
        Ok(MemoryCounts {
            by_class,
            unreadable: 0,
        })
    }

    fn memory_usage(&self, space: &str, since: Millis) -> Result<MemoryUsage, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let space_state = state.space(space)?;
        let caller = self.effective_principal();
        let mut usage = MemoryUsage::default();
        for versions in space_state.memory_records.values() {
            let Some(latest) = versions.last() else {
                continue;
            };
            if latest.scope.principal != caller {
                continue;
            }
            let bytes = (latest.subject.len() + latest.text.len()) as u64;
            usage.stored_records += 1;
            usage.stored_bytes += bytes;
            if latest.recorded_at >= since {
                usage.writes += 1;
                usage.bytes += bytes;
            }
        }
        Ok(usage)
    }

    fn memory_head(&self, space: &str) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let space_state = state.space(space)?;
        let reader = self.reader_filter(space_state);
        Ok(space_state
            .memory_changes
            .iter()
            .filter(|c| reader.admits(&c.access))
            .map(|c| c.change.rev)
            .max()
            .unwrap_or(0))
    }

    fn memory_key_file(&self, space: &str) -> Result<KeyFileState, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory")?;
        let _ = state.space(space)?;
        Ok(KeyFileState::Present)
    }
}

impl MemoryWriteServices for TestServices {
    fn memory_write(
        &self,
        space: &str,
        mut request: MemoryWriteRequest,
    ) -> Result<MemoryReceipt, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        let caller_principal = self.effective_principal();
        let derived_authority = derive_memory_authority(request.path, self.person);
        let at = if request.batch.at == 0 {
            state.clock_ms
        } else {
            request.batch.at
        };
        let reader = self.reader_filter(state.space(space)?);
        let sharing_writer = self.person
            || ((self.actor_kind == "human" || state.agents_may_share)
                && reader
                    .token_list()
                    .unwrap_or_default()
                    .iter()
                    .any(|token| state.memory_writers.contains(token)));
        let derived_access = derive_memory_access(
            request.path,
            request.share.as_deref(),
            &caller_principal,
            &reader,
            sharing_writer,
        )?;
        let space_state = state.space_mut(space)?;
        // Check targets before batch validation, then replay before checking stored ids.
        for entry in &request.batch.entries {
            for old_id in &entry.supersedes {
                let current = replaceable(self, space_state, old_id, &reader, &caller_principal)?;
                if current.scope.project != entry.scope.project || current.access != derived_access
                {
                    return Err(HostError::Invalid(format!(
                        "MEMORY_SCOPE_MISMATCH: `{old_id}` is in another project or has another access set than the record replacing it"
                    )));
                }
            }
        }
        // Validate the host-derived fields, never the identity or authority sent by a plugin.
        for entry in &mut request.batch.entries {
            entry.scope.space = space.to_owned();
            entry.scope.principal = caller_principal.clone();
            entry.scope.agent = self.agent.clone();
            entry.envelope.agent = self.agent.clone();
            entry.access = derived_access.clone();
            entry.envelope.space = space.to_owned();
            entry.envelope.principal = Some(caller_principal.clone());
            entry.envelope.authority = Some(derived_authority.to_owned());
            entry.envelope.access = derived_access.tokens().to_vec();

            entry.envelope.version = umbel_store::ENVELOPE_VERSION;
            entry.envelope.delegation_chain = Some(self.delegation_chain.clone());
            entry.envelope.confirmation = None;
            entry.envelope.observed_at = umbel_store::memory::format_instant(at);
            if entry.envelope.origin == umbel_store::Origin::Unspecified {
                entry.envelope.origin = if derived_authority == "person" {
                    umbel_store::Origin::UserStated
                } else {
                    umbel_store::Origin::AgentInferred
                };
            }
        }
        let (_, _, hashes) = request.batch.check(space).map_err(store_error_to_host)?;
        let idempotency = request
            .batch
            .idempotency
            .map(|key| (caller_principal.clone(), derived_authority.to_owned(), key));
        if let Some(cached) = idempotency
            .as_ref()
            .and_then(|key| space_state.memory_idempotency.get(key))
        {
            let mut replayed = cached.clone();
            replayed.replayed = true;
            return Ok(replayed);
        }

        // Pre-validate every entry before mutating state so a failed batch writes nothing.
        for entry in &request.batch.entries {
            if space_state.memory_records.contains_key(&entry.id) {
                return Err(HostError::Conflict {
                    current: Some(entry.id.clone()),
                });
            }
        }

        let mut receipts = Vec::with_capacity(request.batch.entries.len());
        let mut superseded = Vec::new();
        let mut from_rev = None;
        let mut to_rev = None;
        for (entry, content_hash) in request.batch.entries.into_iter().zip(hashes) {
            let sessions = u64::from(entry.scope.session.is_some());
            let record = MemoryRecord {
                id: entry.id.clone(),
                record_version: 1,
                class: entry.class,
                scope: entry.scope,
                subject: entry.subject,
                text: entry.text,
                tags: entry.tags,
                access: entry.access,
                sensitivity: entry.sensitivity,
                flags: entry.flags,
                valid_from: entry.valid_from,
                valid_until: entry.valid_until,
                recorded_at: at,
                recorded_until: None,
                expires_at: entry.expires_at,
                observations: Observations {
                    first: at,
                    last: at,
                    count: 1,
                    sessions,
                },
                supersedes: entry.supersedes,
                superseded_by: None,
                invalidation: None,
                content_hash,
                provenance: entry.envelope,
                trace_principal: Some(caller_principal.clone()),
            };
            space_state.memory_rev = space_state.memory_rev.saturating_add(1);
            let rev = space_state.memory_rev;
            from_rev.get_or_insert(rev);

            space_state.memory_changes.push(StoredMemoryChange {
                change: MemoryChange {
                    rev,
                    kind: MemoryChangeKind::Created,
                    id: record.id.clone(),
                    record_version: 1,
                    trace_id: self.trace_id.clone(),
                    principal: Some(caller_principal.clone()),
                    at,
                },
                access: record.access.clone(),
            });
            receipts.push(EntryReceipt {
                id: record.id.clone(),
                record_version: 1,
                state: EntryState::Created,
                expires_at: record.expires_at,
            });
            for old_id in &record.supersedes {
                if let Some(versions) = space_state.memory_records.get_mut(old_id)
                    && let Some(last) = versions.last_mut()
                {
                    let old_access = last.access.clone();
                    let recorded = at.max(last.recorded_at);
                    last.recorded_until = Some(recorded);
                    let mut closed = last.clone();
                    closed.record_version = closed.record_version.saturating_add(1);
                    closed.recorded_at = recorded;
                    closed.recorded_until = None;
                    closed.valid_until =
                        Some(record.valid_from.max(last.valid_from.saturating_add(1)));
                    // The mark by which `memory_sweep` finds it.
                    closed.invalidation = Some(Invalidation {
                        at: recorded,
                        by: caller_principal.clone(),
                        reason: InvalidationReason::Other,
                        note: None,
                    });
                    closed.superseded_by = Some(record.id.clone());
                    let closed_version = closed.record_version;
                    versions.push(closed);
                    space_state.memory_rev = space_state.memory_rev.saturating_add(1);
                    let rev = space_state.memory_rev;

                    space_state.memory_changes.push(StoredMemoryChange {
                        change: MemoryChange {
                            rev,
                            kind: MemoryChangeKind::Invalidated,
                            id: old_id.clone(),
                            record_version: closed_version,
                            trace_id: self.trace_id.clone(),
                            principal: Some(caller_principal.clone()),
                            at: recorded,
                        },
                        access: old_access,
                    });
                    superseded.push(old_id.clone());
                }
            }
            space_state
                .memory_records
                .insert(record.id.clone(), vec![record]);
            to_rev = Some(space_state.memory_rev);
        }
        let receipt = MemoryReceipt {
            entries: receipts,
            superseded,
            from_rev,
            to_rev,
            replayed: false,
            refused: None,
        };
        if let Some(key) = idempotency {
            space_state.memory_idempotency.insert(key, receipt.clone());
        }
        Ok(receipt)
    }

    fn memory_invalidate(
        &self,
        space: &str,
        request: Invalidate,
    ) -> Result<MemoryVersionMeta, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        let caller = self.effective_principal();
        let at = if request.at == 0 {
            state.clock_ms
        } else {
            request.at
        };
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        replaceable(self, space_state, &request.id, &reader, &caller)?;
        let versions = space_state
            .memory_records
            .get_mut(&request.id)
            .ok_or_else(|| memory_not_found(&request.id))?;
        let latest = versions
            .last_mut()
            .ok_or_else(|| memory_not_found(&request.id))?;
        if let Some(expected) = request.expect_version
            && latest.record_version != expected
        {
            return Err(HostError::Conflict {
                current: Some(latest.record_version.to_string()),
            });
        }
        let access = latest.access.clone();
        latest.recorded_until = Some(at);
        let mut next = latest.clone();
        next.record_version = latest.record_version.saturating_add(1);
        next.recorded_at = at;
        next.recorded_until = None;
        next.valid_until = Some(request.valid_until);
        next.invalidation = Some(Invalidation {
            at,
            by: caller.clone(),
            reason: request.reason,
            note: request.note,
        });
        let version = next.record_version;
        versions.push(next);
        space_state.memory_rev = space_state.memory_rev.saturating_add(1);
        let rev = space_state.memory_rev;
        space_state.memory_changes.push(StoredMemoryChange {
            change: MemoryChange {
                rev,
                kind: MemoryChangeKind::Invalidated,
                id: request.id.clone(),
                record_version: version,
                trace_id: request.trace_id.or_else(|| self.trace_id.clone()),
                principal: Some(caller),
                at,
            },
            access,
        });
        Ok(MemoryVersionMeta {
            id: request.id,
            record_version: version,
            valid_until: Some(request.valid_until),
            recorded_at: at,
            rev,
        })
    }

    fn memory_confirm(
        &self,
        space: &str,
        request: Confirm,
    ) -> Result<MemoryVersionMeta, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        // A decision on the local person page confirms nothing, even at a terminal.
        let local = self
            .person_decision
            .as_ref()
            .is_some_and(|decision| decision.level == "local");
        if local || !has_memory_person_authority(self) {
            return Err(HostError::NotGranted(
                "MEMORY_CONFIRM_NOT_ALLOWED: confirming a memory record requires person authority"
                    .to_owned(),
            ));
        }
        let caller = self.effective_principal();
        let at = if request.at == 0 {
            state.clock_ms
        } else {
            request.at
        };
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        if readable_current(space_state, &request.id, &reader).is_none() {
            return Err(memory_not_found(&request.id));
        }
        let versions = space_state
            .memory_records
            .get_mut(&request.id)
            .ok_or_else(|| memory_not_found(&request.id))?;
        let latest = versions
            .last_mut()
            .ok_or_else(|| memory_not_found(&request.id))?;
        if latest.scope.principal != caller {
            return Err(HostError::Invalid(
                "memory-confirm: a person confirms only their own records".into(),
            ));
        }
        if !latest.flags.is_empty()
            || matches!(
                latest.authority(),
                Some(Authority::Person | Authority::Transcript)
            )
        {
            return Err(HostError::Invalid(
                "memory-confirm: flagged, transcript and person records are not confirmed".into(),
            ));
        }
        if !content_hash_prefix_matches(&latest.content_hash, &request.content_hash) {
            return Err(HostError::Conflict {
                current: Some(latest.content_hash.as_str().to_owned()),
            });
        }
        let access = latest.access.clone();
        latest.recorded_until = Some(at);
        let mut next = latest.clone();
        next.record_version = latest.record_version.saturating_add(1);
        next.recorded_at = at;
        next.recorded_until = None;
        next.provenance.authority = Some("person".to_owned());
        let version = next.record_version;
        let valid_until = next.valid_until;
        versions.push(next);
        space_state.memory_rev = space_state.memory_rev.saturating_add(1);
        let rev = space_state.memory_rev;
        space_state.memory_changes.push(StoredMemoryChange {
            change: MemoryChange {
                rev,
                kind: MemoryChangeKind::Confirmed,
                id: request.id.clone(),
                record_version: version,
                trace_id: request.trace_id.or_else(|| self.trace_id.clone()),
                principal: Some(caller),
                at,
            },
            access,
        });
        Ok(MemoryVersionMeta {
            id: request.id,
            record_version: version,
            valid_until,
            recorded_at: at,
            rev,
        })
    }

    fn memory_forget(
        &self,
        space: &str,
        selector: ForgetSelector,
    ) -> Result<ForgetReceipt, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        if !matches!(selector, ForgetSelector::Ids(_)) && !self.person {
            return Err(HostError::NotGranted(
                "MEMORY_FORGET_HUMAN_REQUIRED: bulk forget selectors require person authority"
                    .to_owned(),
            ));
        }
        let caller = self.effective_principal();
        let at = state.clock_ms;
        let space_state = state.space_mut(space)?;
        let reader = self.reader_filter(space_state);
        let mut to_remove = Vec::new();
        let mut not_found = Vec::new();
        match selector {
            ForgetSelector::Ids(ids) => {
                for id in ids {
                    // As in the host: the authority of any record the caller can read, whoever
                    // owns it, then the owner's records alone.
                    if let Some(record) = readable_current(space_state, &id, &reader) {
                        check_memory_authority(self, record)?;
                    }
                    let owned = space_state
                        .memory_records
                        .get(&id)
                        .and_then(|versions| versions.last())
                        .is_some_and(|record| record.scope.principal == caller);
                    if owned {
                        to_remove.push(id);
                    } else {
                        not_found.push(id);
                    }
                }
            }
            ForgetSelector::Session(session) => {
                for (id, versions) in &space_state.memory_records {
                    if versions.last().is_some_and(|r| {
                        r.scope.principal == caller
                            && r.scope.session.as_deref() == Some(session.as_str())
                    }) {
                        to_remove.push(id.clone());
                    }
                }
            }
            ForgetSelector::Project(project) => {
                for (id, versions) in &space_state.memory_records {
                    if versions.last().is_some_and(|r| {
                        r.scope.principal == caller
                            && r.scope.project.as_deref() == Some(project.as_str())
                    }) {
                        to_remove.push(id.clone());
                    }
                }
            }
            ForgetSelector::Before(cutoff) => {
                for (id, versions) in &space_state.memory_records {
                    if versions.last().is_some_and(|r| r.scope.principal == caller)
                        && versions.first().is_some_and(|r| r.recorded_at < cutoff)
                    {
                        to_remove.push(id.clone());
                    }
                }
            }
        }
        to_remove.sort();
        to_remove.dedup();
        for id in &to_remove {
            if let Some(versions) = space_state.memory_records.remove(id) {
                let last_ver = versions.last().map_or(1, |r| r.record_version);
                let access = versions
                    .last()
                    .map(|r| r.access.clone())
                    .unwrap_or_else(|| {
                        AccessSet::new(["space"]).unwrap_or_else(|_| unreachable!())
                    });
                space_state.memory_rev = space_state.memory_rev.saturating_add(1);
                let rev = space_state.memory_rev;
                space_state.memory_changes.push(StoredMemoryChange {
                    change: MemoryChange {
                        rev,
                        kind: MemoryChangeKind::Erased,
                        id: id.clone(),
                        record_version: last_ver,
                        trace_id: self.trace_id.clone(),
                        principal: Some(caller.clone()),
                        at,
                    },
                    access,
                });
            }
        }
        Ok(ForgetReceipt {
            erased: to_remove.len() as u64,
            ids: to_remove,
            not_found,
            wal: WalState::Clean,
        })
    }

    fn memory_erase(&self, space: &str, call: EraseCall) -> Result<EraseAnswer, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        let at = state.clock_ms;
        let eraser = self.effective_principal();
        let space_state = state.space_mut(space)?;
        let targets = select_erase_targets(space_state, &call);
        let plan = erase_plan(&targets);
        if call.dry_run {
            return Ok(EraseAnswer::Planned {
                count: targets.len() as u64,
                plan,
            });
        }
        if call.plan.as_deref() != Some(plan.as_str()) {
            return Err(HostError::Invalid(
                "MEMORY_ERASE_PLAN_STALE: plan does not match the current target records"
                    .to_owned(),
            ));
        }
        for target in &targets {
            if let Some(versions) = space_state.memory_records.remove(&target.id) {
                let last_ver = versions.last().map_or(1, |r| r.record_version);
                let access = versions
                    .last()
                    .map(|r| r.access.clone())
                    .unwrap_or_else(|| {
                        AccessSet::new(["space"]).unwrap_or_else(|_| unreachable!())
                    });
                space_state.memory_rev = space_state.memory_rev.saturating_add(1);
                let rev = space_state.memory_rev;
                space_state.memory_changes.push(StoredMemoryChange {
                    change: MemoryChange {
                        rev,
                        kind: MemoryChangeKind::Erased,
                        id: target.id.clone(),
                        record_version: last_ver,
                        trace_id: self.trace_id.clone(),
                        principal: Some(eraser.clone()),
                        at,
                    },
                    access,
                });
            }
        }
        Ok(EraseAnswer::Erased {
            erased: targets.len() as u64,
            wal: WalState::Clean,
            erasers: vec![eraser],
            request: call.request,
        })
    }

    fn memory_erase_preview(
        &self,
        space: &str,
        call: EraseCall,
    ) -> Result<ErasePreview, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        let space_state = state.space(space)?;
        let targets = select_erase_targets(space_state, &call);
        let plan = erase_plan(&targets);
        let count = if call.dry_run {
            None
        } else if call.plan.as_deref() == Some(plan.as_str()) {
            Some(targets.len() as u64)
        } else {
            return Err(HostError::Invalid(
                "MEMORY_ERASE_PLAN_STALE: plan does not match the current target records"
                    .to_owned(),
            ));
        };
        Ok(ErasePreview {
            count,
            request: None,
            approvals: 1,
        })
    }

    fn memory_sweep(
        &self,
        space: &str,
        limit: u32,
        retention: Retention,
    ) -> Result<SweepReceipt, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let now = state.clock_ms;
        let space_state = state.space_mut(space)?;
        let mut eligible: Vec<String> = space_state
            .memory_records
            .iter()
            .filter_map(|(id, versions)| {
                let latest = versions.last()?;
                let invalidated_at = latest.invalidation.as_ref().map(|_| latest.recorded_at);
                retention
                    .past_purge(latest.class, latest.expires_at, invalidated_at, now)
                    .then(|| id.clone())
            })
            .collect();
        eligible.sort();
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        let purge_count = eligible.len().min(limit);
        let remaining = eligible.len().saturating_sub(purge_count) as u64;
        for id in eligible.into_iter().take(purge_count) {
            if let Some(versions) = space_state.memory_records.remove(&id) {
                let last_ver = versions.last().map_or(1, |r| r.record_version);
                let access = versions
                    .last()
                    .map(|r| r.access.clone())
                    .unwrap_or_else(|| {
                        AccessSet::new(["space"]).unwrap_or_else(|_| unreachable!())
                    });
                space_state.memory_rev = space_state.memory_rev.saturating_add(1);
                let rev = space_state.memory_rev;
                space_state.memory_changes.push(StoredMemoryChange {
                    change: MemoryChange {
                        rev,
                        kind: MemoryChangeKind::Purged,
                        id,
                        record_version: last_ver,
                        trace_id: self.trace_id.clone(),
                        principal: self.principal.clone(),
                        at: now,
                    },
                    access,
                });
            }
        }
        Ok(SweepReceipt {
            purged: purge_count as u64,
            remaining,
        })
    }

    fn memory_reindex(
        &self,
        space: &str,
        _remove_orphans: bool,
    ) -> Result<ReindexReceipt, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("memory_write")?;
        let space_state = state.space(space)?;
        Ok(ReindexReceipt {
            reindexed: space_state.memory_records.len() as u64,
            unreadable: 0,
            orphans: 0,
            orphans_removed: 0,
        })
    }
}
