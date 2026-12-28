//! The memory store's reads (phase 3 section 5.2). Each filters by the reader inside its own
//! statement, before ordering and limits, and never writes or waits on a write lock. Recall
//! ranks by BM25 over what the reader may read (phase 5 section 9.2, [`super::rank`]).

use std::collections::{BTreeMap, HashSet};

use rusqlite::{Connection, params_from_iter};
use umbel_store::memory::rank::{self, Columns, Corpus, Phrase, RecallRankKey};
use umbel_store::memory::{
    AsOf, ClassCounts, LeftOut, MAX_MEMORY_CHANGES_LIMIT, MAX_MEMORY_LIST_LIMIT, MAX_RECALL_LIMIT,
    MAX_RECALL_MATCHES, MemoryChange, MemoryCounts, MemoryCursor, MemoryList, MemoryPage,
    MemoryUsage, QueryTerm, RecallHit, RecallPage, RecallQuery, check_limit, refuse_derivation,
};
use umbel_store::{
    MemoryClass, MemoryRecord, Millis, PushFilter, ReadFlags, ReaderFilter, Rev, ScopeQuery,
    StoreError,
};

use super::SqliteMemoryStore;
use super::keys::{self, Keys};
use super::rows::{
    RECORD_COLS, RECORD_WIDTH, RecordRow, VERSION_COLS, VersionRow, parse_change_kind,
};
use crate::error::{Fail, to_i64, to_u64};
use crate::sql::Sql;

/// The `SELECT ... FROM records r JOIN versions v` every record read starts from.
fn select_records() -> Sql {
    Sql::new(&format!(
        "SELECT {RECORD_COLS}, {VERSION_COLS} FROM records r JOIN versions v ON v.id = r.id WHERE 1"
    ))
}

fn rows(conn: &Connection, sql: &Sql) -> Result<Vec<(RecordRow, VersionRow)>, Fail> {
    let mut stmt = conn.prepare(&sql.text)?;
    let mut out = Vec::new();
    let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
    while let Some(row) = found.next()? {
        out.push((
            RecordRow::from_row(row, 0)?,
            VersionRow::from_row(row, RECORD_WIDTH)?,
        ));
    }
    Ok(out)
}

/// The key entries of the rows' records, in one `SELECT` on the key file.
fn keys_of<'a>(kc: &Connection, rows: impl Iterator<Item = &'a RecordRow>) -> Result<Keys, Fail> {
    let mut ids: Vec<&str> = rows.map(|r| r.id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    keys::lookup(kc, &ids)
}

/// Maximum candidate rows fetched per SQLite round-trip in [`SqliteMemoryStore::read_list`].
const MAX_LIST_FETCH: i64 = 1024;

/// Whether a failure is a body that does not open, which a list or recall counts and skips.
fn unopenable(fail: &Fail) -> bool {
    matches!(
        fail,
        Fail::Store(StoreError::SealInvalid { .. } | StoreError::KeyAbsent { .. })
    )
}

impl SqliteMemoryStore {
    pub(super) fn read_get(
        &self,
        id: &str,
        as_of: AsOf,
        flags: ReadFlags,
        reader: &ReaderFilter,
    ) -> Result<Option<MemoryRecord>, StoreError> {
        refuse_derivation(reader)?;
        self.pool.read(|conn| {
            self.pool.keys(|kc| {
                let tx = conn.transaction()?;
                let mut sql = select_records();
                sql.push(" AND r.id = ").bind(id);
                sql.and_memory_readable(reader)
                    .and_as_of(as_of)
                    .and_flags(flags);
                let Some((rec, v)) = rows(&tx, &sql)?.into_iter().next() else {
                    return Ok(None);
                };
                let keys = keys_of(kc, std::iter::once(&rec))?;
                // A destroyed marker: forgotten, whether or not its rows are gone yet.
                if keys.destroyed(&rec.id).is_some() {
                    return Ok(None);
                }
                let key = keys.require(&rec.id)?;
                let version = rec.version(&self.space, key, v)?;
                Ok(Some(rec.record(&tx, &self.space, key, version)?))
            })
        })
    }

    pub(super) fn read_history(
        &self,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Vec<MemoryRecord>, StoreError> {
        refuse_derivation(reader)?;
        self.pool.read(|conn| {
            self.pool.keys(|kc| {
                let tx = conn.transaction()?;
                let mut sql = select_records();
                sql.push(" AND r.id = ").bind(id);
                sql.and_memory_readable(reader)
                    .push(" ORDER BY v.record_version");
                let found = rows(&tx, &sql)?;
                let keys = keys_of(kc, found.iter().map(|(r, _)| r))?;
                let mut out = Vec::new();
                for (rec, v) in found {
                    if keys.destroyed(&rec.id).is_some() {
                        return Ok(Vec::new());
                    }
                    let key = keys.require(&rec.id)?;
                    let version = rec.version(&self.space, key, v)?;
                    out.push(rec.record(&tx, &self.space, key, version)?);
                }
                Ok(out)
            })
        })
    }

    pub(super) fn read_list(
        &self,
        query: &MemoryList,
        reader: &ReaderFilter,
    ) -> Result<MemoryPage, StoreError> {
        refuse_derivation(reader)?;
        check_limit("list", query.limit, MAX_MEMORY_LIST_LIMIT)?;
        let limit = query.limit as usize;
        self.pool.read(|conn| {
            self.pool.keys(|kc| {
                // One read snapshot across bounded fetches so concurrent writes cannot shift rows
                // across the continuation cursor between batches.
                let tx = conn.transaction()?;
                let mut items = Vec::with_capacity(limit);
                let mut unreadable: u64 = 0;
                let mut trailing_unreadable: u64 = 0;
                let mut more = false;
                let mut cursor = query.after.clone();
                let mut fetch_limit = i64::from(query.limit) + 1;

                'scan: loop {
                    let mut sql = select_records();
                    sql.and_memory_readable(reader)
                        .and_as_of(query.as_of)
                        .and_flags(query.flags)
                        .and_scope(&query.scope)
                        .and_classes(&query.classes)
                        .and_tags(&query.tags)
                        .and_authorities(&query.authorities);
                    if let Some(push) = &query.push {
                        sql.and_push(push, &query.scope.project);
                    }
                    if let Some(after) = &cursor {
                        sql.push(" AND (v.recorded_at < ")
                            .bind(after.recorded_at)
                            .push(" OR (v.recorded_at = ")
                            .bind(after.recorded_at)
                            .push(" AND r.id > ")
                            .bind(&after.id)
                            .push("))");
                    }
                    sql.push(" ORDER BY v.recorded_at DESC, r.id LIMIT ")
                        .bind(fetch_limit);

                    let found = rows(&tx, &sql)?;
                    let Some((last_rec, last_ver)) = found.last() else {
                        break;
                    };
                    let exhausted =
                        found.len() < usize::try_from(fetch_limit).unwrap_or(usize::MAX);
                    let batch_last = MemoryCursor {
                        recorded_at: last_ver.recorded_at,
                        id: last_rec.id.clone(),
                    };
                    let keys = keys_of(kc, found.iter().map(|(r, _)| r))?;
                    for (rec, v) in found {
                        // A destroyed marker: forgotten, so neither listed nor counted.
                        if keys.destroyed(&rec.id).is_some() {
                            continue;
                        }
                        match keys
                            .require(&rec.id)
                            .and_then(|key| rec.meta(&self.space, key, &v))
                        {
                            Ok(meta) => {
                                // Guard against drift in the SQL predicates after LIMIT.
                                // Dropping a mismatch here would
                                // silently shorten it and could lose the continuation cursor.
                                if !query.as_of.matches(
                                    (meta.recorded_at, v.recorded_until),
                                    (meta.valid_from, meta.valid_until),
                                ) || !query.scope.admits(&meta.scope)
                                    || cursor.as_ref().is_some_and(|after| {
                                        !after.precedes(meta.recorded_at, &meta.id)
                                    })
                                {
                                    return Err(StoreError::Corrupt(
                                        "memory list selection disagrees with metadata".into(),
                                    )
                                    .into());
                                }
                                if items.len() == limit {
                                    more = true;
                                    break 'scan;
                                }
                                items.push(meta);
                            }
                            Err(fail) if unopenable(&fail) => {
                                // Count unreadable rows passed while filling this page; rows seen
                                // only while probing past `limit` belong to the next page when
                                // `more` is true, and to this final page when rows run out.
                                if items.len() < limit {
                                    unreadable += 1;
                                } else {
                                    trailing_unreadable += 1;
                                }
                            }
                            Err(fail) => return Err(fail),
                        }
                    }
                    if exhausted {
                        break;
                    }
                    cursor = Some(batch_last);
                    fetch_limit = fetch_limit.saturating_mul(2).min(MAX_LIST_FETCH);
                }

                if !more {
                    unreadable += trailing_unreadable;
                }
                let next = if more {
                    items.last().map(|m| MemoryCursor {
                        recorded_at: m.recorded_at,
                        id: m.id.clone(),
                    })
                } else {
                    None
                };
                Ok(MemoryPage {
                    items,
                    next,
                    unreadable,
                })
            })
        })
    }

    pub(super) fn read_recall(
        &self,
        query: &RecallQuery,
        reader: &ReaderFilter,
    ) -> Result<RecallPage, StoreError> {
        self.recall_with_steps(query, reader, || {}, || {})
    }

    /// [`Self::read_recall`], running `pending_read` between counting the unsettled markers and
    /// taking the snapshot, and `matches_read` between reading the matches with their keys and
    /// reading the statistics, where a test commits a forget.
    fn recall_with_steps(
        &self,
        query: &RecallQuery,
        reader: &ReaderFilter,
        pending_read: impl FnOnce(),
        matches_read: impl FnOnce(),
    ) -> Result<RecallPage, StoreError> {
        refuse_derivation(reader)?;
        check_limit("recall", query.limit, MAX_RECALL_LIMIT)?;
        self.pool.read(|conn| {
            self.pool.keys(|kc| {
                let tx = conn.transaction()?;
                // 1. Every readable match, in one statement: the match, the reader, the
                // intervals, expiry, flags, scope and every filter, unranked (section 9.2). The
                // query text was parsed by `MemoryQuery::parse`; `fts5()` double-quotes every
                // term. Past the ceiling the query is refused, never truncated.
                let mut sql = Sql::new(&format!(
                    "SELECT {RECORD_COLS}, {VERSION_COLS} \
                     FROM records_fts JOIN records r ON r.rowid = records_fts.rowid \
                     JOIN versions v ON v.id = r.id \
                     WHERE records_fts MATCH "
                ));
                sql.bind(query.query.fts5()).push(" AND r.indexed = 1");
                sql.and_memory_readable(reader)
                    .and_as_of(query.as_of)
                    .and_flags(query.flags)
                    .and_scope(&query.scope)
                    .and_classes(&query.classes)
                    .and_tags(&query.tags)
                    .and_authorities(&query.authorities);
                if let Some(push) = &query.push {
                    sql.and_push(push, &query.scope.project);
                }
                // A forgotten record's rows may match until the roll-forward removes them; it is
                // not a match, so the ceiling reads past as many as are pending.
                let ceiling = self.recall_ceiling.min(MAX_RECALL_MATCHES);
                let pending = keys::unsettled(kc)?.len() as u64;
                pending_read();
                let fetch = ceiling.saturating_add(1).saturating_add(pending);
                sql.push(" LIMIT ")
                    .bind(i64::try_from(fetch).unwrap_or(i64::MAX));
                let found = rows(&tx, &sql)?;
                // `pending` does not allow for a forget since it was read, nor for settled markers
                // whose rows an older database file brought back. So a query that filled its limit
                // may have left matches unread, however few would be left: refuse it here.
                if found.len() as u64 >= fetch {
                    return Err(StoreError::QueryTooBroad { limit: ceiling }.into());
                }
                let keys = keys_of(kc, found.iter().map(|(r, _)| r))?;
                let matches = found
                    .iter()
                    .filter(|(rec, _)| keys.destroyed(&rec.id).is_none())
                    .count() as u64;
                if matches > ceiling {
                    return Err(StoreError::QueryTooBroad { limit: ceiling }.into());
                }
                matches_read();

                // 2. The reader's statistics, in the matches' snapshot. The key file is read again
                // here, and a forget may have committed since step 1, so this read decides which
                // records are forgotten for the results too: a marker is never removed, and every
                // match is one of the records it covers. No transaction spans the two reads,
                // because it would hold the key file's shared lock through the scan, which a
                // write or a forget would wait for.
                let terms = query.query.phrases();
                let phrases: Vec<Phrase> = terms.iter().map(|t| Phrase::of(t)).collect();
                let (corpus, forgotten) = corpus(&tx, kc, reader, &terms, &phrases)?;

                // 3. Open each match's body: a forgotten one is left out, one that does not
                // open is counted.
                let mut unreadable = 0;
                let mut matched = Vec::with_capacity(found.len());
                for (rec, v) in found {
                    if forgotten.contains(&rec.id) {
                        continue;
                    }
                    match keys
                        .require(&rec.id)
                        .and_then(|key| rec.body(&self.space, key))
                    {
                        Ok(body) => {
                            let columns = Columns::of(&body.subject, &body.tags, &body.text);
                            matched.push((rec, v, columns));
                        }
                        Err(fail) if unopenable(&fail) => unreadable += 1,
                        Err(fail) => return Err(fail),
                    }
                }

                // 4. BM25 over the reader's records; then the tier, recency and id.
                let mut ranked: Vec<(i64, _, _)> = matched
                    .into_iter()
                    .map(|(rec, v, columns)| {
                        (
                            rank::rounded(rank::score(&phrases, &corpus, &columns)),
                            rec,
                            v,
                        )
                    })
                    .collect();
                ranked.sort_by(|a, b| {
                    rank::cmp_recall_rank(
                        RecallRankKey {
                            score: a.0,
                            authority: a.2.authority,
                            recorded_at: a.2.recorded_at,
                            id: &a.1.id,
                        },
                        RecallRankKey {
                            score: b.0,
                            authority: b.2.authority,
                            recorded_at: b.2.recorded_at,
                            id: &b.1.id,
                        },
                    )
                });

                // 5. The hits: each record at its version, with FTS5's snippet of its text.
                let mut hits = Vec::new();
                let mut kept = Vec::new();
                for (_, rec, v) in ranked {
                    if kept.len() == query.limit as usize {
                        break;
                    }
                    let opened = keys.require(&rec.id).and_then(|key| {
                        rec.version(&self.space, key, v)
                            .and_then(|version| rec.record(&tx, &self.space, key, version))
                    });
                    match opened {
                        Ok(record) => kept.push((rec.rowid, record)),
                        Err(fail) if unopenable(&fail) => unreadable += 1,
                        Err(fail) => return Err(fail),
                    }
                }
                let snippets = snippets(&tx, &query.query.fts5(), kept.iter().map(|k| k.0))?;
                for (rowid, record) in kept {
                    hits.push(RecallHit {
                        rank: u32::try_from(hits.len() + 1).unwrap_or(u32::MAX),
                        record,
                        snippet: snippets.get(&rowid).cloned().unwrap_or_default(),
                    });
                }
                // Readable records in scope that are not indexed can never match: count them too.
                let mut missing = Sql::new(
                    "SELECT COUNT(*) FROM records r JOIN versions v ON v.id = r.id \
                 WHERE r.indexed = 0",
                );
                missing
                    .and_memory_readable(reader)
                    .and_as_of(query.as_of)
                    .and_flags(query.flags)
                    .and_scope(&query.scope)
                    .and_classes(&query.classes);
                let missing: i64 = tx.query_row(
                    &missing.text,
                    params_from_iter(missing.params.iter()),
                    |r| r.get(0),
                )?;
                Ok(RecallPage {
                    hits,
                    unreadable: unreadable + to_u64(missing)?,
                })
            })
        })
    }

    pub(super) fn read_left_out(
        &self,
        scope: &ScopeQuery,
        classes: &[MemoryClass],
        push: &PushFilter,
        as_of: AsOf,
        now: Millis,
        reader: &ReaderFilter,
    ) -> Result<LeftOut, StoreError> {
        refuse_derivation(reader)?;
        let classes = if classes.is_empty() {
            &MemoryClass::ALL[..]
        } else {
            classes
        };
        self.pool.read(|conn| {
            let mut sql = Sql::new(
                "SELECT r.class, r.flagged, r.owner, v.authority, r.project \
                 FROM records r JOIN versions v ON v.id = r.id WHERE r.expires > ",
            );
            sql.bind(now);
            sql.and_memory_readable(reader)
                .and_as_of(as_of)
                .and_scope(scope)
                .and_classes(classes);
            let mut out = LeftOut::default();
            for class in classes {
                out.by_class.insert(*class, Default::default());
            }
            let mut stmt = conn.prepare(&sql.text)?;
            let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
            while let Some(row) = found.next()? {
                let class = MemoryClass::parse(&row.get::<_, String>(0)?)
                    .ok_or_else(|| StoreError::Corrupt("a stored class".to_owned()))?;
                let flagged = row.get::<_, i64>(1)? != 0;
                let owner: String = row.get(2)?;
                let authority = umbel_store::Authority::parse(&row.get::<_, String>(3)?)
                    .ok_or_else(|| StoreError::Corrupt("a stored authority".to_owned()))?;
                let project: Option<String> = row.get(4)?;
                let counts = out.by_class.entry(class).or_default();
                if flagged {
                    counts.flagged += 1;
                } else if !push.admits(&owner, authority, project.as_deref(), &scope.project, false)
                {
                    counts.authority += 1;
                }
            }
            Ok(out)
        })
    }

    pub(super) fn read_changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<MemoryChange>, StoreError> {
        refuse_derivation(reader)?;
        check_limit("changes", limit, MAX_MEMORY_CHANGES_LIMIT)?;
        let after = to_i64(after)?;
        self.pool.read(|conn| {
            let mut sql = Sql::new(
                "SELECT c.rev, c.kind, c.id, c.record_version, c.trace_id, c.at, ca.actor \
                 FROM changes c \
                 LEFT JOIN change_actor ca ON ca.rev = c.rev \
                 WHERE c.rev > ",
            );
            sql.bind(after);
            sql.and_readable("change_access", &[("rev", "c.rev")], reader);
            if let Some(trace) = trace {
                sql.push(" AND c.trace_id = ").bind(trace);
            }
            sql.push(" ORDER BY c.rev LIMIT ").bind(i64::from(limit));
            let mut stmt = conn.prepare(&sql.text)?;
            let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
            let mut out = Vec::new();
            while let Some(row) = found.next()? {
                out.push(MemoryChange {
                    rev: to_u64(row.get(0)?)?,
                    kind: parse_change_kind(&row.get::<_, String>(1)?)?,
                    id: row.get(2)?,
                    record_version: row.get(3)?,
                    trace_id: row.get(4)?,
                    at: row.get(5)?,
                    principal: row.get(6)?,
                });
            }
            Ok(out)
        })
    }

    pub(super) fn read_head(&self) -> Result<Rev, StoreError> {
        self.pool.read(|conn| {
            let head: i64 =
                conn.query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                    r.get(0)
                })?;
            Ok(to_u64(head)?)
        })
    }

    pub(super) fn read_usage(
        &self,
        owner: &str,
        agent: Option<&str>,
        since: Millis,
    ) -> Result<MemoryUsage, StoreError> {
        self.pool.read(|conn| usage(conn, owner, agent, since))
    }

    pub(super) fn read_counts(
        &self,
        now: Millis,
        expiring_within_ms: Millis,
        reader: &ReaderFilter,
    ) -> Result<MemoryCounts, StoreError> {
        refuse_derivation(reader)?;
        self.pool.read(|conn| {
            let mut sql = Sql::new(
                "SELECT r.class, r.flagged, r.expires, r.indexed, v.valid_from, v.valid_until \
                 FROM records r JOIN versions v ON v.id = r.id \
                 WHERE v.recorded_until IS NULL",
            );
            sql.and_memory_readable(reader);
            let mut out = MemoryCounts::default();
            let mut stmt = conn.prepare(&sql.text)?;
            let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
            while let Some(row) = found.next()? {
                if row.get::<_, i64>(3)? == 0 {
                    out.unreadable += 1;
                    continue;
                }
                let class = MemoryClass::parse(&row.get::<_, String>(0)?)
                    .ok_or_else(|| StoreError::Corrupt("a stored class".to_owned()))?;
                let flagged = row.get::<_, i64>(1)? != 0;
                let expires: Millis = row.get(2)?;
                let valid_from: Millis = row.get(4)?;
                let valid_until: Option<Millis> = row.get(5)?;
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
    }
}

/// FTS5's snippet of each `rowid`'s text for `expression`: matches marked `**`, at most 32
/// tokens. A snippet reads only its own row.
fn snippets(
    conn: &Connection,
    expression: &str,
    rowids: impl Iterator<Item = i64>,
) -> Result<BTreeMap<i64, String>, Fail> {
    let rowids: Vec<i64> = rowids.collect();
    let mut out = BTreeMap::new();
    for chunk in rowids.chunks(500) {
        let mut sql = Sql::new(
            "SELECT rowid, snippet(records_fts, 2, '**', '**', '…', 32) FROM records_fts \
             WHERE records_fts MATCH ",
        );
        sql.bind(expression.to_owned()).push(" AND rowid IN ");
        sql.bind_list(chunk.iter().copied());
        let mut stmt = conn.prepare(&sql.text)?;
        let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
        while let Some(row) = found.next()? {
            out.insert(row.get(0)?, row.get(1)?);
        }
    }
    Ok(out)
}

/// A SQLite varint, as FTS5 writes each column's size in `records_fts_docsize.sz`, and the bytes
/// after it.
fn varint(bytes: &[u8]) -> Option<(u64, &[u8])> {
    let mut value = 0u64;
    for (i, &byte) in bytes.iter().enumerate() {
        if i == 8 {
            return Some(((value << 8) | u64::from(byte), &bytes[9..]));
        }
        value = (value << 7) | u64::from(byte & 0x7f);
        if byte & 0x80 == 0 {
            return Some((value, &bytes[i + 1..]));
        }
    }
    None
}

/// A row's length in tokens: the sum of its columns' sizes.
fn row_length(sz: &[u8]) -> Result<u64, Fail> {
    let mut rest = sz;
    let mut total = 0u64;
    while !rest.is_empty() {
        let (size, after) = varint(rest)
            .ok_or_else(|| StoreError::Corrupt("records_fts_docsize holds a cut varint".into()))?;
        total += size;
        rest = after;
    }
    Ok(total)
}

/// The reader's statistics (phase 5 section 9.2): the indexed records it may read that are not
/// forgotten, their total length, and per phrase how many of them hold it, as FTS5 would count
/// a phrase alone over just those records. With them, the forgotten ids they leave out.
fn corpus(
    conn: &Connection,
    kc: &Connection,
    reader: &ReaderFilter,
    terms: &[&QueryTerm],
    phrases: &[Phrase],
) -> Result<(Corpus, HashSet<String>), Fail> {
    let mut sql = Sql::new(
        "SELECT r.id, d.sz FROM records r JOIN records_fts_docsize d ON d.id = r.rowid \
         WHERE r.indexed = 1",
    );
    sql.and_memory_readable(reader);
    let mut lengths: Vec<(String, u64)> = Vec::new();
    {
        let mut stmt = conn.prepare(&sql.text)?;
        let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
        while let Some(row) = found.next()? {
            let sz: Vec<u8> = row.get(1)?;
            lengths.push((row.get(0)?, row_length(&sz)?));
        }
    }
    let ids: Vec<&str> = lengths.iter().map(|(id, _)| id.as_str()).collect();
    let forgotten = keys::destroyed_among(kc, &ids)?;
    let live = lengths
        .iter()
        .filter(|(id, _)| !forgotten.contains(id.as_str()));
    let (records, tokens) = live.fold((0u64, 0u64), |(n, t), (_, len)| (n + 1, t + len));
    let mut holding = Vec::with_capacity(terms.len());
    let mut counted: BTreeMap<String, u64> = BTreeMap::new();
    for (term, phrase) in terms.iter().zip(phrases) {
        if phrase.is_empty() {
            holding.push(0);
            continue;
        }
        let expression = term.fts5();
        if let Some(count) = counted.get(&expression) {
            holding.push(*count);
            continue;
        }
        let mut sql = Sql::new(
            "SELECT r.id FROM records_fts JOIN records r ON r.rowid = records_fts.rowid \
             WHERE records_fts MATCH ",
        );
        sql.bind(expression.clone()).push(" AND r.indexed = 1");
        sql.and_memory_readable(reader);
        let mut stmt = conn.prepare(&sql.text)?;
        let mut found = stmt.query(params_from_iter(sql.params.iter()))?;
        let mut count = 0u64;
        while let Some(row) = found.next()? {
            let id: String = row.get(0)?;
            if !forgotten.contains(id.as_str()) {
                count += 1;
            }
        }
        counted.insert(expression, count);
        holding.push(count);
    }
    let corpus = Corpus {
        records,
        tokens,
        holding,
    };
    Ok((corpus, forgotten))
}

/// The owner's stored records and bytes, and the writes and bytes of `(owner, agent)` at or after
/// `since`: created and observed changes.
pub(super) fn usage(
    conn: &Connection,
    owner: &str,
    agent: Option<&str>,
    since: Millis,
) -> Result<MemoryUsage, Fail> {
    let (records, bytes): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(stored_bytes), 0) FROM records WHERE owner = ?1",
        [owner],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let (writes, written): (i64, i64) = conn.query_row(
        "SELECT COUNT(*), COALESCE(SUM(bytes), 0) FROM changes \
         WHERE owner = ?1 AND agent IS ?2 AND at >= ?3 AND kind IN ('created', 'observed')",
        rusqlite::params![owner, agent, since],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    Ok(MemoryUsage {
        stored_records: to_u64(records)?,
        stored_bytes: to_u64(bytes)?,
        writes: to_u64(writes)?,
        bytes: to_u64(written)?,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use umbel_store::conformance::samples;
    use umbel_store::memory::{Forget, ForgetSelector, MAX_MEMORY_BATCH};
    use umbel_store::{MemoryQuery, MemoryStore};

    use super::*;
    use crate::StoreOptions;

    fn query(text: &str) -> RecallQuery {
        let now = samples::MEMORY_AT + 1;
        RecallQuery {
            query: MemoryQuery::parse(text).unwrap(),
            scope: ScopeQuery::default(),
            classes: Vec::new(),
            tags: Vec::new(),
            authorities: Vec::new(),
            push: None,
            as_of: AsOf::at(now),
            flags: ReadFlags {
                include_flagged: true,
                include_expired: false,
                now,
            },
            limit: 200,
        }
    }

    /// #6210: a forget that commits after a recall read its matches and before it reads the
    /// statistics leaves its records out of both. The page is the one a recall after the forget
    /// answers: the hits, the matches that do not open, and an order that shows the totals.
    #[test]
    fn a_forget_between_a_recalls_reads_leaves_the_record_out_of_results_and_totals() {
        const OWNER: &str = "human:ada";
        let at = samples::MEMORY_AT;
        let dir = tempfile::tempdir().unwrap();
        let store = SqliteMemoryStore::open(
            dir.path(),
            "main",
            StoreOptions {
                // The forget cannot truncate the log under the recall's snapshot: do not wait.
                lock_timeout_ms: 200,
            },
        )
        .unwrap();
        let note = |n: u64, text: &str| {
            samples::memory_entry(n, OWNER, &["space"], &format!("note {n}"), text)
        };
        // `alpha` is the rarer word among the records that stay, so record 1 leads. The records
        // to forget make it the common one: while the totals count them, record 2 leads.
        let gone = 100..140;
        let mut entries = vec![note(1, "alpha words"), note(2, "beta words")];
        entries.extend((3..=5).map(|n| note(n, "beta padding padding padding padding")));
        entries.extend((6..=20).map(|n| note(n, "filler words")));
        let padded = "alpha padding padding padding padding";
        entries.extend(gone.clone().map(|n| note(n, padded)));
        for batch in entries.chunks(MAX_MEMORY_BATCH) {
            store
                .write(samples::memory_batch(at, batch.to_vec()))
                .unwrap();
        }
        // One match that stays and one to forget do not open, so a recall counts them.
        let lost = [samples::memory_id(5), samples::memory_id(100)];
        Connection::open(store.keys_path())
            .unwrap()
            .execute("DELETE FROM record_keys WHERE id IN (?1, ?2)", lost)
            .unwrap();
        let reader = ReaderFilter::tokens(["space"]).unwrap();
        let query = query("alpha beta");
        // How many hits, the first one, and the matches that did not open.
        let seen = |page: &RecallPage| {
            let first = page.hits[0].record.id.clone();
            (page.hits.len(), first, page.unreadable)
        };
        let before = store.recall(&query, &reader).unwrap();
        assert_eq!(seen(&before), (43, samples::memory_id(2), 2));

        let overlapped = store
            .recall_with_steps(
                &query,
                &reader,
                || {},
                || {
                    let receipt = store
                        .forget(Forget {
                            owner: OWNER.to_owned(),
                            equivalents: Vec::new(),
                            selector: ForgetSelector::Ids(gone.map(samples::memory_id).collect()),
                            at: at + 1,
                            trace_id: None,
                        })
                        .unwrap();
                    assert_eq!(receipt.erased, 40);
                },
            )
            .unwrap();
        assert_eq!(seen(&overlapped), (4, samples::memory_id(1), 1));
        assert_eq!(overlapped, store.recall(&query, &reader).unwrap());
    }

    /// #6311: the match query is cut off at the ceiling before forgotten records are dropped, so
    /// one that was cut off is refused, however few matches are left: the rest were never read.
    /// Two of the matches are forgotten with their rows still there, as they are while a forget
    /// is between its key commit and its removal, or after an older database file is put back.
    #[test]
    fn a_recall_cut_off_at_its_ceiling_is_refused_after_forgotten_matches_are_dropped() {
        const CEILING: u64 = 5;
        #[derive(Debug, Clone, Copy)]
        enum Forgotten {
            Pending,
            Overlapping,
            Settled,
        }
        let reader = ReaderFilter::tokens(["space"]).unwrap();
        let broad = || Err(StoreError::QueryTooBroad { limit: CEILING });
        // The hits with 4 to 8 matches before the forget, so 2 to 6 after it: one under, at and
        // one over the ceiling on both sides.
        for (when, expected) in [
            // Counted before the query, which read past their rows.
            (Forgotten::Pending, [Ok(2), Ok(3), Ok(4), Ok(5), broad()]),
            // Destroyed after that count and before the snapshot.
            (
                Forgotten::Overlapping,
                [Ok(2), Ok(3), broad(), broad(), broad()],
            ),
            (
                Forgotten::Settled,
                [Ok(2), Ok(3), broad(), broad(), broad()],
            ),
        ] {
            let seen = [4, 5, 6, 7, 8].map(|matches| {
                let dir = tempfile::tempdir().unwrap();
                let mut store =
                    SqliteMemoryStore::open(dir.path(), "main", StoreOptions::default()).unwrap();
                store.recall_ceiling = CEILING;
                let entries = (1..=matches)
                    .map(|n| {
                        let subject = format!("note {n}");
                        samples::memory_entry(n, "human:ada", &["space"], &subject, "alpha words")
                    })
                    .collect();
                store
                    .write(samples::memory_batch(samples::MEMORY_AT, entries))
                    .unwrap();
                let forget = |settled: bool| {
                    let ids = [samples::memory_id(1), samples::memory_id(2)];
                    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
                    let mut kc = Connection::open(store.keys_path()).unwrap();
                    let at = samples::MEMORY_AT + 1;
                    let destroyed = keys::destroy(&mut kc, &ids, at, keys::MarkerKind::Forget);
                    assert!(destroyed.is_ok());
                    if settled {
                        assert!(keys::settle(&mut kc, &ids).is_ok());
                    }
                };
                match when {
                    Forgotten::Pending => forget(false),
                    Forgotten::Settled => forget(true),
                    Forgotten::Overlapping => {}
                }
                let page = store.recall_with_steps(
                    &query("alpha"),
                    &reader,
                    || {
                        if matches!(when, Forgotten::Overlapping) {
                            forget(false);
                        }
                    },
                    || {},
                );
                page.map(|page| page.hits.len())
            });
            assert_eq!(seen, expected, "two forgotten {when:?}");
        }
    }
}
