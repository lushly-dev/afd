//! `DocumentStore` over SQLite: documents, plugin records and the change log. The record lane's
//! methods are in [`crate::lane`].

use std::collections::{BTreeMap, BTreeSet};

use rusqlite::{OptionalExtension, Row, Transaction, params, params_from_iter};
use serde::de::DeserializeOwned;
use serde_json::Value as Json;
use umbel_store::lane::{
    Decided, DeclaredPut, FindPage, LaneRecord, LaneStatus, LaneWrite, Marked, MatchPage,
    MatchVectors, OwnInfo, OwnMark, RecordDecision, RecordDecl, RecordFind, RecordMatch,
    ReindexReport, StandingView,
};
use umbel_store::{
    Change, ChangeKind, ContentHash, DocMeta, Document, DocumentStore, DocumentWrite, Embedder,
    Envelope, Expect, ListQuery, MAX_CHANGES_LIMIT, MAX_DOC_EXISTS_LOOKUP, MAX_DOC_META_LOOKUP,
    MAX_LIST_LIMIT, MemoryFlag, Page, ReaderFilter, Record, RecordMeta, Rev, StoreError, Tier,
    check_identifier, check_record, record_target,
};

use crate::SqliteStore;
use crate::error::{Fail, to_i64, to_u64};
use crate::sql::Sql;

/// Compare a write's condition with what is stored.
pub(crate) fn check_expect(
    expect: &Expect,
    current_hash: Option<&str>,
    current_rev: Option<Rev>,
) -> Result<(), Fail> {
    match expect {
        Expect::Any => Ok(()),
        Expect::Absent if current_hash.is_none() => Ok(()),
        Expect::Absent => Err(StoreError::Conflict {
            current: current_hash.map(str::to_owned),
        }
        .into()),
        Expect::Hash(hash) if current_hash == Some(hash.as_str()) => Ok(()),
        Expect::Hash(_) => Err(StoreError::Conflict {
            current: current_hash.map(str::to_owned),
        }
        .into()),
        Expect::Rev(rev) if current_rev == Some(*rev) => Ok(()),
        Expect::Rev(_) => Err(StoreError::Conflict {
            current: current_rev.map(|r| r.to_string()),
        }
        .into()),
    }
}

/// The next revision. Called inside a `BEGIN IMMEDIATE`, so no other writer can take it.
pub(crate) fn next_rev(tx: &Transaction<'_>) -> Result<Rev, Fail> {
    let head: i64 = tx.query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
        r.get(0)
    })?;
    Ok(to_u64(head)? + 1)
}

pub(crate) fn insert_change(
    tx: &Transaction<'_>,
    rev: Rev,
    kind: &str,
    target: &str,
    content_hash: &str,
    envelope: &Envelope,
    access: &[String],
) -> Result<(), Fail> {
    let rev = to_i64(rev)?;
    tx.execute(
        "INSERT INTO changes (rev, kind, target, content_hash, trace_id, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![rev, kind, target, content_hash, envelope.trace_id, envelope.observed_at],
    )?;
    for token in access {
        tx.execute(
            "INSERT INTO change_access (rev, token) VALUES (?1, ?2)",
            params![rev, token],
        )?;
    }
    if let Some(principal) = envelope.principal.as_deref() {
        tx.execute(
            "INSERT INTO change_principal (rev, principal) VALUES (?1, ?2)",
            params![rev, principal],
        )?;
    }
    Ok(())
}

/// Append a change of kind `standing` (records host specification, section 5.1): a person's
/// decision on a record or mark on a document. It carries no content hash, and is readable by
/// the access set its record or document had when it was made.
pub(crate) fn insert_standing_change(
    tx: &Transaction<'_>,
    rev: Rev,
    target: &str,
    trace_id: Option<&str>,
    principal: Option<&str>,
    at: &str,
    access: &[String],
) -> Result<(), Fail> {
    let rev = to_i64(rev)?;
    tx.execute(
        "INSERT INTO changes (rev, kind, target, content_hash, trace_id, at) VALUES (?1, 'standing', ?2, NULL, ?3, ?4)",
        params![rev, target, trace_id, at],
    )?;
    for token in access {
        tx.execute(
            "INSERT INTO change_access (rev, token) VALUES (?1, ?2)",
            params![rev, token],
        )?;
    }
    if let Some(principal) = principal {
        tx.execute(
            "INSERT INTO change_principal (rev, principal) VALUES (?1, ?2)",
            params![rev, principal],
        )?;
    }
    Ok(())
}

fn enum_text<T: serde::Serialize>(value: &T) -> Result<String, Fail> {
    match serde_json::to_value(value) {
        Ok(Json::String(text)) => Ok(text),
        _ => Err(StoreError::Corrupt("an enum did not serialise to text".to_owned()).into()),
    }
}

fn parse_enum<T: DeserializeOwned>(text: &str) -> Result<T, Fail> {
    serde_json::from_value(Json::String(text.to_owned()))
        .map_err(|e| StoreError::Corrupt(format!("a stored value `{text}` is unknown: {e}")).into())
}

pub(crate) fn parse_json<T: DeserializeOwned>(text: &str) -> Result<T, Fail> {
    serde_json::from_str(text)
        .map_err(|e| StoreError::Corrupt(format!("a stored JSON value is unreadable: {e}")).into())
}

fn check_limit(limit: u32, max: u32) -> Result<(), Fail> {
    if (1..=max).contains(&limit) {
        Ok(())
    } else {
        Err(StoreError::invalid(format!("limit must be 1 to {max}")).into())
    }
}

/// Column projection for [`meta_from_row`], shared by `documents_meta` and `list_documents`
/// (13 columns, indices 0..=12; excludes `documents.bytes`).
const DOC_META_SELECT: &str = "SELECT d.doc, d.rev, d.collection, d.path, d.doc_type, d.title, d.status, d.content_hash,
                    d.size, d.sensitivity, d.flags,
                    (SELECT group_concat(a.token, char(31)) FROM doc_access a WHERE a.doc = d.doc),
                    CASE WHEN json_valid(d.record) THEN
                        json_extract(d.record, '$.staleAfter', '$.supersededBy', '$.verification.tier')
                    END
             FROM documents d";

fn meta_from_row(row: &Row<'_>) -> Result<DocMeta, Fail> {
    let id: String = row.get(0)?;
    let access: Option<String> = row.get(11)?;
    let tokens = access
        .as_deref()
        .unwrap_or("")
        .split('\u{1f}')
        .filter(|t| !t.is_empty());
    let stale_json: String = row.get::<_, Option<String>>(12)?.ok_or_else(|| {
        StoreError::Corrupt(format!("stored document record for `{id}` is unreadable"))
    })?;
    let (stale_after, superseded_by, verification_tier): (Option<String>, Option<String>, Tier) =
        parse_json(&stale_json)?;
    Ok(DocMeta {
        id,
        rev: to_u64(row.get(1)?)?,
        collection: row.get(2)?,
        path: row.get(3)?,
        doc_type: row.get(4)?,
        title: row.get(5)?,
        status: parse_enum(&row.get::<_, String>(6)?)?,
        stale_after,
        superseded_by,
        verification_tier,
        content_hash: ContentHash::parse(&row.get::<_, String>(7)?)?,
        size: to_u64(row.get(8)?)?,
        sensitivity: parse_enum(&row.get::<_, String>(9)?)?,
        flags: parse_json(&row.get::<_, String>(10)?)?,
        access: umbel_store::AccessSet::new(tokens.map(str::to_owned)).map_err(|_| {
            StoreError::Corrupt("a stored document has no access tokens".to_owned())
        })?,
    })
}

impl SqliteStore {
    /// Write a document; `held` says the host held this content to its file on disk, which is
    /// recorded in the same transaction. A put that is not held clears the fact.
    fn write_document(
        &self,
        doc: DocumentWrite,
        expect: Expect,
        held: bool,
    ) -> Result<DocMeta, StoreError> {
        doc.check(self.space())?;
        let record = doc.metadata_json()?;
        let flags = serde_json::to_string(&doc.flags)
            .map_err(|e| StoreError::Corrupt(format!("flags would not serialise: {e}")))?;
        let status = enum_text(&doc.status)?;
        let sensitivity = enum_text(&doc.sensitivity)?;
        self.pool().write_tx(|tx| {
            let current: Option<(String, i64)> = tx
                .query_row(
                    "SELECT content_hash, rev FROM documents WHERE doc = ?1",
                    [&doc.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let (current_hash, current_rev) = match &current {
                Some((hash, rev)) => (Some(hash.as_str()), Some(to_u64(*rev)?)),
                None => (None, None),
            };
            check_expect(&expect, current_hash, current_rev)?;
            let rev = next_rev(&tx)?;
            tx.execute(
                "INSERT INTO documents (doc, rev, collection, path, doc_type, title, status, content_hash, size, sensitivity, flags, record, bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
                 ON CONFLICT (doc) DO UPDATE SET rev = excluded.rev, collection = excluded.collection,
                   path = excluded.path, doc_type = excluded.doc_type, title = excluded.title,
                   status = excluded.status, content_hash = excluded.content_hash, size = excluded.size,
                   sensitivity = excluded.sensitivity, flags = excluded.flags, record = excluded.record,
                   bytes = excluded.bytes",
                params![
                    doc.id, to_i64(rev)?, doc.collection, doc.path, doc.doc_type, doc.title, status,
                    doc.content_hash.as_str(), to_i64(doc.size)?, sensitivity, flags, record, doc.bytes
                ],
            )?;
            tx.execute("DELETE FROM doc_access WHERE doc = ?1", [&doc.id])?;
            for token in doc.access.tokens() {
                tx.execute("INSERT INTO doc_access (doc, token) VALUES (?1, ?2)", params![doc.id, token])?;
            }
            if held {
                tx.execute(
                    "INSERT INTO doc_held (doc, doc_hash) VALUES (?1, ?2)
                     ON CONFLICT (doc) DO UPDATE SET doc_hash = excluded.doc_hash",
                    params![doc.id, doc.content_hash.as_str()],
                )?;
            } else {
                tx.execute("DELETE FROM doc_held WHERE doc = ?1", [&doc.id])?;
            }
            insert_change(&tx, rev, "put", &doc.id, doc.content_hash.as_str(), &doc.envelope, doc.access.tokens())?;
            tx.commit()?;
            Ok(doc.meta(rev))
        })
    }

    /// Administrative / move-verification read of the change-log head revision that permits
    /// inspecting an unswitched `copying`/`verified` move target before switch.
    pub(crate) fn head_for_admin(&self) -> Result<Rev, StoreError> {
        self.pool().with_admin(|conn| {
            let head: i64 =
                conn.query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                    r.get(0)
                })?;
            Ok(to_u64(head)?)
        })
    }

    /// Administrative / move-verification WAL checkpoint that permits checkpointing an unswitched
    /// `copying`/`verified` move target during `EmbeddedSpaceAdmin::check`.
    pub(crate) fn checkpoint_for_admin(&self) -> Result<(), StoreError> {
        let timeout = self.pool().timeout();
        self.pool()
            .with_admin(|conn| crate::connection::truncate_wal(conn, true, timeout).map(|_| ()))
    }
}

impl DocumentStore for SqliteStore {
    fn put_document(&self, doc: DocumentWrite, expect: Expect) -> Result<DocMeta, StoreError> {
        self.write_document(doc, expect, false)
    }

    fn put_document_held(&self, doc: DocumentWrite, expect: Expect) -> Result<DocMeta, StoreError> {
        self.write_document(doc, expect, true)
    }

    fn hold_document(&self, doc: &str, hash: &ContentHash) -> Result<bool, StoreError> {
        check_identifier("a document id", doc)?;
        self.pool().write_tx(|tx| {
            // Only for the content the document has now: the fact is of that content.
            let held = tx.execute(
                "INSERT INTO doc_held (doc, doc_hash)
                 SELECT d.doc, d.content_hash FROM documents d WHERE d.doc = ?1 AND d.content_hash = ?2
                 ON CONFLICT (doc) DO UPDATE SET doc_hash = excluded.doc_hash",
                params![doc, hash.as_str()],
            )?;
            tx.commit()?;
            Ok(held == 1)
        })
    }

    fn unheld_documents(&self, collection: &str) -> Result<u64, StoreError> {
        self.pool().with(|conn| {
            let unheld: i64 = conn.query_row(
                "SELECT COUNT(*) FROM documents d WHERE d.collection = ?1 AND NOT EXISTS
                   (SELECT 1 FROM doc_held h WHERE h.doc = d.doc AND h.doc_hash = d.content_hash)",
                [collection],
                |row| row.get(0),
            )?;
            Ok(to_u64(unheld)?)
        })
    }

    fn delete_document(
        &self,
        id: &str,
        expect: Expect,
        envelope: Envelope,
    ) -> Result<Rev, StoreError> {
        check_identifier("a document id", id)?;
        envelope.check(self.space())?;
        self.pool().write_tx(|tx| {
            let current: Option<(String, i64)> = tx
                .query_row(
                    "SELECT content_hash, rev FROM documents WHERE doc = ?1",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let Some((hash, current_rev)) = current else {
                return Err(StoreError::NotFound.into());
            };
            check_expect(&expect, Some(&hash), Some(to_u64(current_rev)?))?;
            let access: Vec<String> = {
                let mut statement =
                    tx.prepare("SELECT token FROM doc_access WHERE doc = ?1 ORDER BY token")?;
                statement
                    .query_map([id], |r| r.get(0))?
                    .collect::<Result<_, _>>()?
            };
            let rev = next_rev(&tx)?;
            tx.execute("DELETE FROM doc_access WHERE doc = ?1", [id])?;
            tx.execute("DELETE FROM documents WHERE doc = ?1", [id])?;
            insert_change(&tx, rev, "delete", id, &hash, &envelope, &access)?;
            tx.commit()?;
            Ok(rev)
        })
    }

    fn get_document(
        &self,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Document>, StoreError> {
        let mut sql = Sql::new("SELECT d.rev, d.record, d.bytes FROM documents d WHERE d.doc = ");
        sql.bind(id).and_doc_readable("d.doc", reader);
        self.pool().with(|conn| {
            let row = conn
                .query_row(&sql.text, params_from_iter(&sql.params), |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Vec<u8>>(2)?,
                    ))
                })
                .optional()?;
            row.map(|(rev, record, bytes)| {
                Ok(Document {
                    rev: to_u64(rev)?,
                    write: DocumentWrite::from_metadata_json(&record, bytes)?,
                })
            })
            .transpose()
        })
    }

    fn documents_exist(
        &self,
        ids: &[String],
        reader: &ReaderFilter,
    ) -> Result<BTreeSet<String>, StoreError> {
        umbel_store::blocking::check()?;
        if ids.len() > MAX_DOC_EXISTS_LOOKUP {
            return Err(StoreError::invalid(format!(
                "documents_exist takes at most {MAX_DOC_EXISTS_LOOKUP} ids"
            )));
        }
        if ids.is_empty() {
            self.pool().with(|_| Ok(()))?;
            return Ok(BTreeSet::new());
        }
        let unique: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
        let mut sql = Sql::new("SELECT d.doc FROM documents d WHERE d.doc IN ");
        sql.bind_list(unique.iter().copied());
        sql.and_doc_readable("d.doc", reader);
        self.pool().with(|conn| {
            let mut statement = conn.prepare(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            let mut found = BTreeSet::new();
            while let Some(row) = rows.next()? {
                found.insert(row.get::<_, String>(0)?);
            }
            Ok(found)
        })
    }

    fn documents_meta(
        &self,
        ids: &[String],
        reader: &ReaderFilter,
    ) -> Result<BTreeMap<String, DocMeta>, StoreError> {
        umbel_store::blocking::check()?;
        if ids.len() > MAX_DOC_META_LOOKUP {
            return Err(StoreError::invalid(format!(
                "documents_meta takes at most {MAX_DOC_META_LOOKUP} ids"
            )));
        }
        if ids.is_empty() {
            self.pool().with(|_| Ok(()))?;
            return Ok(BTreeMap::new());
        }
        let unique: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
        let mut sql = Sql::new(DOC_META_SELECT);
        sql.push(" WHERE d.doc IN ");
        sql.bind_list(unique.iter().copied());
        sql.and_doc_readable("d.doc", reader);
        self.pool().with(|conn| {
            let mut statement = conn.prepare(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            let mut found = BTreeMap::new();
            while let Some(row) = rows.next()? {
                let meta = meta_from_row(row)?;
                found.insert(meta.id.clone(), meta);
            }
            Ok(found)
        })
    }

    fn list_documents(
        &self,
        query: &ListQuery,
        reader: &ReaderFilter,
    ) -> Result<Page<DocMeta>, StoreError> {
        check_limit(query.limit, MAX_LIST_LIMIT)?;
        let mut sql = Sql::new(DOC_META_SELECT);
        sql.push(" WHERE 1 = 1");
        if let Some(collection) = &query.collection {
            sql.push(" AND d.collection = ").bind(collection.as_str());
        }
        if let Some(doc_type) = &query.doc_type {
            sql.push(" AND d.doc_type = ").bind(doc_type.as_str());
        }
        if let Some(prefix) = &query.prefix {
            sql.push(" AND d.doc >= ").bind(prefix.as_str());
            sql.push(" AND substr(d.doc, 1, ")
                .bind(prefix.chars().count() as i64);
            sql.push(") = ").bind(prefix.as_str());
        }
        if let Some(after) = &query.after {
            sql.push(" AND d.doc > ").bind(after.as_str());
        }
        sql.and_doc_readable("d.doc", reader);
        sql.push(" ORDER BY d.doc LIMIT ")
            .bind(i64::from(query.limit) + 1);
        self.pool().with(|conn| {
            let mut statement = conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            let mut items = Vec::new();
            while let Some(row) = rows.next()? {
                items.push(meta_from_row(row)?);
            }
            let next = if items.len() > query.limit as usize {
                items.truncate(query.limit as usize);
                items.last().map(|m| m.id.clone())
            } else {
                None
            };
            Ok(Page { items, next })
        })
    }

    fn changes(
        &self,
        after: Rev,
        limit: u32,
        reader: &ReaderFilter,
        trace: Option<&str>,
    ) -> Result<Vec<Change>, StoreError> {
        check_limit(limit, MAX_CHANGES_LIMIT)?;
        let mut sql = Sql::new(
            "SELECT c.rev, c.kind, c.target, c.content_hash, c.trace_id, cp.principal, c.at \
             FROM changes c LEFT JOIN change_principal cp ON cp.rev = c.rev WHERE c.rev > ",
        );
        sql.bind(to_i64(after)?);
        if let Some(trace) = trace {
            sql.push(" AND c.trace_id = ").bind(trace);
        }
        sql.and_readable("change_access", &[("rev", "c.rev")], reader);
        sql.push(" ORDER BY c.rev LIMIT ").bind(i64::from(limit));
        self.pool().with(|conn| {
            let mut statement = conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            let mut changes = Vec::new();
            while let Some(row) = rows.next()? {
                let kind: String = row.get(1)?;
                changes.push(Change {
                    rev: to_u64(row.get(0)?)?,
                    kind: match kind.as_str() {
                        "put" => ChangeKind::Put,
                        "delete" => ChangeKind::Delete,
                        "record" => ChangeKind::Record,
                        "standing" => ChangeKind::Standing,
                        other => {
                            return Err(StoreError::Corrupt(format!(
                                "unknown change kind `{other}`"
                            ))
                            .into());
                        }
                    },
                    target: row.get(2)?,
                    content_hash: row.get(3)?,
                    trace_id: row.get(4)?,
                    principal: row.get(5)?,
                    at: row.get(6)?,
                });
            }
            Ok(changes)
        })
    }

    fn head(&self) -> Result<Rev, StoreError> {
        self.pool().with(|conn| {
            let head: i64 =
                conn.query_row("SELECT COALESCE(MAX(rev), 0) FROM changes", [], |r| {
                    r.get(0)
                })?;
            Ok(to_u64(head)?)
        })
    }

    fn last_readable_document(&self, at: Rev, reader: &ReaderFilter) -> Result<Rev, StoreError> {
        let mut sql = Sql::new(
            "SELECT COALESCE(MAX(c.rev), 0) FROM changes c WHERE c.kind IN ('put', 'delete') AND c.rev <= ",
        );
        sql.bind(to_i64(at)?);
        sql.and_readable("change_access", &[("rev", "c.rev")], reader);
        self.pool().with(|conn| {
            let last: i64 =
                conn.query_row(&sql.text, params_from_iter(&sql.params), |r| r.get(0))?;
            Ok(to_u64(last)?)
        })
    }

    fn put_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        body: Json,
        envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, StoreError> {
        let (hash, access) = check_record(ns, kind, id, &body, &envelope, self.space())?;
        let body_text = umbel_store::canonical_json(&body);
        let envelope_text = serde_json::to_string(&envelope)
            .map_err(|e| StoreError::Corrupt(format!("an envelope would not serialise: {e}")))?;
        self.pool().write_tx(|tx| {
            let current: Option<(String, i64)> = tx
                .query_row(
                    "SELECT content_hash, rev FROM records WHERE ns = ?1 AND kind = ?2 AND id = ?3",
                    params![ns, kind, id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let (current_hash, current_rev) = match &current {
                Some((hash, rev)) => (Some(hash.as_str()), Some(to_u64(*rev)?)),
                None => (None, None),
            };
            check_expect(&expect, current_hash, current_rev)?;
            let rev = next_rev(&tx)?;
            tx.execute(
                "INSERT INTO records (ns, kind, id, rev, content_hash, body, envelope) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (ns, kind, id) DO UPDATE SET rev = excluded.rev,
                   content_hash = excluded.content_hash, body = excluded.body, envelope = excluded.envelope",
                params![ns, kind, id, to_i64(rev)?, hash.as_str(), body_text, envelope_text],
            )?;
            tx.execute(
                "DELETE FROM record_access WHERE ns = ?1 AND kind = ?2 AND id = ?3",
                params![ns, kind, id],
            )?;
            for token in access.tokens() {
                tx.execute(
                    "INSERT INTO record_access (ns, kind, id, token) VALUES (?1, ?2, ?3, ?4)",
                    params![ns, kind, id, token],
                )?;
            }
            insert_change(&tx, rev, "record", &record_target(ns, kind, id), hash.as_str(), &envelope, access.tokens())?;
            // Records host specification, section 2: this is the path an undeclared kind takes,
            // so a kind that has a declaration row was written behind its lane. It is stale from
            // here, and a rebuild that is running sees its generation move. A kind that was never
            // declared has no row, and nothing of the lane is touched.
            tx.execute(
                "UPDATE record_kinds SET stale = 1, generation = generation + 1 WHERE ns = ?1 AND kind = ?2",
                params![ns, kind],
            )?;
            tx.commit()?;
            Ok(RecordMeta { ns: ns.to_owned(), kind: kind.to_owned(), id: id.to_owned(), rev, content_hash: hash })
        })
    }

    fn put_declared_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        body: Json,
        envelope: Envelope,
        expect: Expect,
        lane: LaneWrite,
        writer: &ReaderFilter,
    ) -> Result<DeclaredPut, StoreError> {
        self.lane_put(ns, decl, id, body, envelope, expect, lane, writer)
    }

    fn put_declared_records(
        &self,
        ns: &str,
        items: Vec<umbel_store::lane::DeclaredPutItem>,
        writer: &ReaderFilter,
    ) -> Result<Vec<Result<DeclaredPut, StoreError>>, StoreError> {
        self.lane_put_many(ns, items, writer)
    }

    fn put_record_vector(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        digest: &[u8; 32],
        model: &umbel_store::ModelId,
        vector: Vec<f32>,
    ) -> Result<bool, StoreError> {
        self.lane_put_vector(ns, decl, id, digest, model, vector)
    }

    fn read_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Option<LaneRecord>, StoreError> {
        self.lane_read(ns, decl, id, view, reader)
    }

    fn find_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordFind,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<FindPage, StoreError> {
        self.lane_find(ns, decl, query, view, reader)
    }

    fn match_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        query: &RecordMatch,
        vectors: Option<&MatchVectors>,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<MatchPage, StoreError> {
        self.lane_match(ns, decl, query, vectors, view, reader)
    }

    fn decide_record(
        &self,
        ns: &str,
        decl: &RecordDecl,
        id: &str,
        decision: RecordDecision,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Decided, StoreError> {
        self.lane_decide(ns, decl, id, &decision, view, reader)
    }

    fn mark_document_own(
        &self,
        mark: OwnMark,
        reader: &ReaderFilter,
    ) -> Result<Marked, StoreError> {
        self.own_mark(&mark, reader)
    }

    fn unmark_document_own(
        &self,
        doc: &str,
        at: &str,
        trace_id: Option<&str>,
        reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        self.own_unmark(doc, at, trace_id, None, reader)
    }

    fn unmark_document_own_by(
        &self,
        doc: &str,
        at: &str,
        trace_id: Option<&str>,
        by: Option<&str>,
        reader: &ReaderFilter,
    ) -> Result<Rev, StoreError> {
        self.own_unmark(doc, at, trace_id, by, reader)
    }

    fn document_own(
        &self,
        doc: &str,
        view: &StandingView,
        reader: &ReaderFilter,
    ) -> Result<Option<OwnInfo>, StoreError> {
        self.own_of(doc, view, reader)
    }

    fn reindex_records(
        &self,
        ns: &str,
        decl: &RecordDecl,
        scan: &dyn Fn(&str) -> Vec<MemoryFlag>,
        embedder: Option<&dyn Embedder>,
        vectors_only: bool,
    ) -> Result<ReindexReport, StoreError> {
        self.lane_reindex(ns, decl, scan, embedder, vectors_only)
    }

    fn lane_status(&self, ns: &str, decl: &RecordDecl) -> Result<LaneStatus, StoreError> {
        self.lane_state_of(ns, decl)
    }

    fn get_record(
        &self,
        ns: &str,
        kind: &str,
        id: &str,
        reader: &ReaderFilter,
    ) -> Result<Option<Record>, StoreError> {
        let mut sql = Sql::new(
            "SELECT r.ns, r.kind, r.id, r.rev, r.content_hash, r.body, r.envelope FROM records r WHERE r.ns = ",
        );
        sql.bind(ns)
            .push(" AND r.kind = ")
            .bind(kind)
            .push(" AND r.id = ")
            .bind(id);
        sql.and_readable(
            "record_access",
            &[("ns", "r.ns"), ("kind", "r.kind"), ("id", "r.id")],
            reader,
        );
        self.pool().with(|conn| {
            let mut statement = conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            rows.next()?.map(record_from_row).transpose()
        })
    }

    fn list_records(
        &self,
        ns: &str,
        kind: &str,
        after: Option<&str>,
        limit: u32,
        reader: &ReaderFilter,
    ) -> Result<Page<Record>, StoreError> {
        check_limit(limit, MAX_LIST_LIMIT)?;
        let mut sql = Sql::new(
            "SELECT r.ns, r.kind, r.id, r.rev, r.content_hash, r.body, r.envelope FROM records r WHERE r.ns = ",
        );
        sql.bind(ns).push(" AND r.kind = ").bind(kind);
        if let Some(after) = after {
            sql.push(" AND r.id > ").bind(after);
        }
        sql.and_readable(
            "record_access",
            &[("ns", "r.ns"), ("kind", "r.kind"), ("id", "r.id")],
            reader,
        );
        sql.push(" ORDER BY r.id LIMIT ").bind(i64::from(limit) + 1);
        self.pool().with(|conn| {
            let mut statement = conn.prepare_cached(&sql.text)?;
            let mut rows = statement.query(params_from_iter(&sql.params))?;
            let mut items = Vec::new();
            while let Some(row) = rows.next()? {
                items.push(record_from_row(row)?);
            }
            let next = if items.len() > limit as usize {
                items.truncate(limit as usize);
                items.last().map(|r| r.id.clone())
            } else {
                None
            };
            Ok(Page { items, next })
        })
    }

    fn forget_record_history(&self, ns: &str, kind: &str, id: &str) -> Result<u64, StoreError> {
        let target = record_target(ns, kind, id);
        self.pool().write_tx(|tx| {
            let current: Option<i64> = tx
                .query_row(
                    "SELECT rev FROM records WHERE ns = ?1 AND kind = ?2 AND id = ?3",
                    params![ns, kind, id],
                    |r| r.get(0),
                )
                .optional()?;
            let Some(current) = current else {
                return Err(StoreError::NotFound.into());
            };
            // `secure_delete` overwrites the replaced cells, so the hashes leave the file once
            // the write-ahead log is checkpointed (phase 4 section 9.1).
            let forgotten = tx.execute(
                "UPDATE changes SET content_hash = NULL WHERE kind = 'record' AND target = ?1 AND rev < ?2 AND content_hash IS NOT NULL",
                params![target, current],
            )?;
            tx.commit()?;
            Ok(forgotten as u64)
        })
    }

    fn checkpoint(&self) -> Result<(), StoreError> {
        let timeout = self.pool().timeout();
        // Best effort: a busy checkpoint (a reader holds the WAL) is not an error, and the next
        // write's checkpoint retries it.
        self.pool()
            .with(|conn| crate::connection::truncate_wal(conn, true, timeout).map(|_| ()))
    }
}

pub(crate) fn record_from_row(row: &Row<'_>) -> Result<Record, Fail> {
    Ok(Record {
        ns: row.get(0)?,
        kind: row.get(1)?,
        id: row.get(2)?,
        rev: to_u64(row.get(3)?)?,
        content_hash: ContentHash::parse(&row.get::<_, String>(4)?)?,
        body: parse_json(&row.get::<_, String>(5)?)?,
        envelope: parse_json(&row.get::<_, String>(6)?)?,
    })
}
