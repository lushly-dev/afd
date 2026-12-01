//! Bounded-fan-out PostgreSQL memory recall (phase 6 specification, section 4.9; phase 5 section
//! 9.2; D125, D140):
//!
//! 1. Load readable partitions from `memory_partitions` in one `REPEATABLE READ READ ONLY`
//!    snapshot under the reader's RLS context.
//! 2. Process partitions in chunks of at most 512 partitions (`PARTITION_CHUNK_SIZE`), issuing at
//!    most 3 SQL statements per chunk:
//!    - Statement 1: partition-keyed candidate matching (`memory_records`, `memory_versions`,
//!      `memory_terms`) with all bitemporal, expiry, flag, scope, class, tag, authority and push
//!      filters applied in SQL, capped at `ceiling + 1` (50,001 by default).
//!    - Statement 2: reader corpus totals (`records`, `tokens`) + per-phrase document frequency
//!      counts over the chunk's readable indexed records (in one `COUNT(*) FILTER` query).
//!    - Statement 3 (only when the query contains a multi-word phrase or a `> 6`-char prefix):
//!      fetch candidate rows for exact host-side phrase/long-prefix document frequency confirmation.
//! 3. Open each candidate's `sealed_record` in process, verify mirrors, re-tokenize with
//!    `umbel_store::memory::tokenizer::tokens` to confirm multi-word phrases, `> 6`-char prefixes
//!    and `-term` exclusions, score with FTS5's exact BM25 formula over reader statistics, sort
//!    by `(rounded_bm25 DESC, authority.tier() ASC, recorded_at DESC, id ASC)`, and build `**`-
//!    highlighted snippets (<= 32 tokens) on `text`.

use std::collections::{HashMap, HashSet};

use umbel_store::memory::tokenizer::{token_spans, tokens};
use umbel_store::memory::{
    MAX_RECALL_LIMIT, Occur, QueryTerm, RecallHit, RecallPage, RecallQuery, TermField, check_limit,
    refuse_derivation,
};
use umbel_store::{AccessSet, ReaderFilter, StoreError};

use crate::error::map_pg_error;
use crate::seal::{LookupDomain, partition_lookup_value};

use super::codec::{
    MAX_INDEXED_PREFIX_CHARS, OpenedMemoryBody, OpenedRecordRow, OpenedVersionRow,
    RECORD_COL_COUNT, RECORD_SELECT_ALIASED, VERSION_SELECT_ALIASED, VerifiedPartition,
    assemble_memory_record, is_pending_mirror, load_keys_by_lookup_for_reader, open_full_version,
    open_memory_record_row, open_memory_version_row, open_pending_record_row,
    open_pending_version_row, open_record_body, parse_authority, parse_rev_i64_or_zero,
};
use super::read::{
    PARTITION_CHUNK_SIZE, append_memory_where_clauses, build_partition_filter_arrays,
    caller_owner_lookups, load_readable_partitions, load_trace_principals_batch,
    owner_scope_lookups, push_partition_unnest, reader_tokens_from_access,
};
use super::{MAX_RECALL_MATCHES, PgMemoryStore, require_provisioned};

/// FTS5 BM25 constants (matching `store-embedded/src/memory/rank.rs`, phase 5 section 9.2).
const K1: f64 = 1.2;
const B: f64 = 0.75;
const WEIGHTS: [f64; 3] = [3.0, 2.0, 1.0];
const SNIPPET_MAX_TOKENS: usize = 32;

/// One parsed query phrase for SQL lookup generation and host-side BM25 / confirmation.
#[derive(Debug, Clone)]
pub(crate) struct CompiledPhrase {
    pub(crate) tokens: Vec<String>,
    pub(crate) prefix: bool,
    pub(crate) columns: [bool; 3],
    pub(crate) field: Option<TermField>,
}

impl CompiledPhrase {
    pub(crate) fn of(term: &QueryTerm) -> Self {
        let columns = match term.field {
            None => [true; 3],
            Some(TermField::Subject) => [true, false, false],
            Some(TermField::Tags) => [false, true, false],
            Some(TermField::Body) => [false, false, true],
        };
        Self {
            tokens: tokens(&term.text),
            prefix: term.prefix,
            columns,
            field: term.field,
        }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.tokens.is_empty()
    }

    /// Whether SQL `memory_terms` matching alone is only a superset and requires host-side
    /// confirmation (multi-word phrase or prefix longer than 6 indexed characters).
    pub(crate) fn needs_host_confirmation(&self) -> bool {
        if self.tokens.len() > 1 {
            return true;
        }
        if self.prefix
            && let Some(last) = self.tokens.last()
            && last.chars().count() > MAX_INDEXED_PREFIX_CHARS
        {
            return true;
        }
        false
    }

    /// Exact tokens (all tokens except a trailing prefix token) and optional prefix truncated to
    /// `MAX_INDEXED_PREFIX_CHARS` for SQL `memory_terms` lookup.
    fn sql_parts(&self) -> (&[String], Option<String>) {
        if self.tokens.is_empty() {
            return (&[], None);
        }
        if self.prefix {
            let exact = &self.tokens[..self.tokens.len() - 1];
            let last = &self.tokens[self.tokens.len() - 1];
            let p6: String = last.chars().take(MAX_INDEXED_PREFIX_CHARS).collect();
            (exact, Some(p6))
        } else {
            (&self.tokens[..], None)
        }
    }

    /// Count exact (stemmed, order-sensitive, prefix-aware) instances of this phrase in `column`.
    pub(crate) fn instances(&self, column: &[String]) -> u64 {
        let n = self.tokens.len();
        if n == 0 || column.len() < n {
            return 0;
        }
        let mut count = 0u64;
        for start in 0..=column.len() - n {
            let found = self.tokens.iter().enumerate().all(|(i, tok)| {
                let at = &column[start + i];
                if self.prefix && i + 1 == n {
                    at.starts_with(tok.as_str())
                } else {
                    at == tok
                }
            });
            if found {
                count += 1;
            }
        }
        count
    }

    /// Whether this phrase appears at least once in any of its permitted columns.
    pub(crate) fn matches_columns(&self, cols: &[Vec<String>; 3]) -> bool {
        for (idx, col) in cols.iter().enumerate() {
            if self.columns[idx] && self.instances(col) > 0 {
                return true;
            }
        }
        false
    }

    fn col_idx(&self) -> Option<i16> {
        self.field.map(|f| match f {
            TermField::Subject => 0,
            TermField::Tags => 1,
            TermField::Body => 2,
        })
    }
}

/// Reader-scoped BM25 corpus statistics.
struct Corpus {
    records: u64,
    tokens: u64,
    holding: Vec<u64>,
}

#[allow(clippy::cast_precision_loss)]
fn idf(records: u64, holding: u64) -> f64 {
    let val = ((records as f64 - holding as f64 + 0.5) / (holding as f64 + 0.5)).ln();
    if val <= 0.0 { 1e-6 } else { val }
}

#[allow(clippy::cast_precision_loss)]
fn bm25_score(phrases: &[CompiledPhrase], corpus: &Corpus, cols: &[Vec<String>; 3]) -> f64 {
    let avg = if corpus.records == 0 {
        0.0
    } else {
        corpus.tokens as f64 / corpus.records as f64
    };
    let len: u64 = cols.iter().map(|c| c.len() as u64).sum();
    let length = len as f64;
    let norm = if avg > 0.0 {
        1.0 - B + B * length / avg
    } else {
        1.0
    };
    let mut score = 0.0;
    for (phrase, holding) in phrases.iter().zip(&corpus.holding) {
        let mut freq = 0.0;
        for (c, col) in cols.iter().enumerate() {
            if phrase.columns[c] {
                freq += WEIGHTS[c] * phrase.instances(col) as f64;
            }
        }
        score += idf(corpus.records, *holding) * (freq * (K1 + 1.0)) / (freq + K1 * norm);
    }
    score
}

#[allow(clippy::cast_possible_truncation)]
fn rounded_score(score: f64) -> i64 {
    (score * 10_000.0).round() as i64
}

/// Build an `EXISTS (SELECT 1 FROM {s}.memory_terms t ...)` clause for one phrase `phrase_idx`,
/// binding its per-partition lookup arrays onto the partition `unnest` table alias `pt`.
struct TermUnnestSpec {
    /// Column alias names and array parameter vectors for each partition in the chunk.
    col_names: Vec<String>,
    arrays: Vec<Vec<Vec<u8>>>,
    /// Per-phrase SQL `EXISTS (...)` expression referencing `pt.<col_name>`.
    exists_sql: Vec<String>,
}

fn build_term_unnest_spec(
    schema: &str,
    chunk: &[VerifiedPartition],
    phrases: &[CompiledPhrase],
    version_expr: &str,
    reader_param: &str,
) -> TermUnnestSpec {
    let mut col_names = Vec::new();
    let mut arrays = Vec::new();
    let mut exists_sql = Vec::with_capacity(phrases.len());

    for (p_idx, phrase) in phrases.iter().enumerate() {
        let (exact_toks, prefix_opt) = phrase.sql_parts();
        if exact_toks.is_empty() && prefix_opt.is_none() {
            exists_sql.push("FALSE".to_owned());
            continue;
        }
        let mut conds = vec![
            "t.record_lookup OPERATOR(pg_catalog.=) r.record_lookup".to_owned(),
            format!("t.record_version OPERATOR(pg_catalog.=) {version_expr}"),
            format!("t.access OPERATOR(pg_catalog.&&) {reader_param}"),
        ];
        if let Some(cidx) = phrase.col_idx() {
            conds.push(format!("t.column_idx OPERATOR(pg_catalog.=) {cidx}"));
        }
        if !exact_toks.is_empty() {
            let mut term_refs = Vec::with_capacity(exact_toks.len());
            for (t_idx, tok) in exact_toks.iter().enumerate() {
                let cname = format!("tm_{p_idx}_{t_idx}");
                let col_vals: Vec<Vec<u8>> = chunk
                    .iter()
                    .map(|part| {
                        partition_lookup_value(
                            &part.partition_key,
                            LookupDomain::MemoryTerm,
                            tok.as_bytes(),
                        )
                    })
                    .collect();
                term_refs.push(format!("pt.{cname}"));
                col_names.push(cname);
                arrays.push(col_vals);
            }
            conds.push(format!(
                "t.terms OPERATOR(pg_catalog.@>) ARRAY[{}]",
                term_refs.join(", ")
            ));
        }
        if let Some(p6) = prefix_opt {
            let cname = format!("pf_{p_idx}");
            let col_vals: Vec<Vec<u8>> = chunk
                .iter()
                .map(|part| {
                    partition_lookup_value(
                        &part.partition_key,
                        LookupDomain::MemoryPrefix,
                        p6.as_bytes(),
                    )
                })
                .collect();
            conds.push(format!(
                "t.prefixes OPERATOR(pg_catalog.@>) ARRAY[pt.{cname}]"
            ));
            col_names.push(cname);
            arrays.push(col_vals);
        }
        exists_sql.push(format!(
            "EXISTS (SELECT 1 FROM {schema}.memory_terms t WHERE {})",
            conds.join(" AND ")
        ));
    }

    TermUnnestSpec {
        col_names,
        arrays,
        exists_sql,
    }
}

fn push_term_unnest_join(
    sql: &mut String,
    params: &mut Vec<Box<dyn tokio_postgres::types::ToSql + Sync + Send>>,
    pids: Vec<Vec<u8>>,
    spec: TermUnnestSpec,
) {
    params.push(Box::new(pids));
    let p_pids = params.len();
    let mut unnest_args = format!("pg_catalog.unnest(${p_pids}::pg_catalog.bytea[])");
    let mut cols = String::from("pid");
    for (cname, arr) in spec.col_names.into_iter().zip(spec.arrays) {
        params.push(Box::new(arr));
        let idx = params.len();
        unnest_args.push_str(&format!(", pg_catalog.unnest(${idx}::pg_catalog.bytea[])"));
        cols.push_str(&format!(", {cname}"));
    }
    sql.push_str(&format!(
        " JOIN ROWS FROM ({unnest_args}) AS pt({cols}) \
          ON r.partition_id OPERATOR(pg_catalog.=) pt.pid"
    ));
}

impl PgMemoryStore {
    pub(super) fn do_recall(
        &self,
        query: &RecallQuery,
        reader: &ReaderFilter,
    ) -> Result<RecallPage, StoreError> {
        umbel_store::blocking::check()?;
        refuse_derivation(reader)?;
        check_limit("recall", query.limit, MAX_RECALL_LIMIT)?;

        let q_owned = query.clone();
        let ceiling = self.recall_ceiling;
        let schema = self.ctx.schema.clone();
        let space_id = self.ctx.space_id.clone();
        let reader_c = reader.clone();

        self.ctx
            .with_read_snapshot(reader, move |tx, head, tx_access, keys| {
                let q = q_owned.clone();
                let s = schema.as_str().to_owned();
                let space_c = space_id.clone();
                let rdr = reader_c.clone();
                Box::pin(async move {
                    require_provisioned(head)?;
                    let reader_tokens = reader_tokens_from_access(tx_access)?;
                    let partitions =
                        load_readable_partitions(tx, &s, &space_c, keys, reader_tokens).await?;
                    if partitions.is_empty() {
                        return Ok(RecallPage {
                            hits: Vec::new(),
                            unreadable: 0,
                        });
                    }

                    // Compile query terms into required (Must), optional (Should), excluded (MustNot)
                    // and BM25 scoring phrases (matching `MemoryQuery::phrases()` order).
                    let mut must_phrases = Vec::new();
                    let mut should_phrases = Vec::new();
                    let mut must_not_phrases = Vec::new();
                    for term in q.query.terms() {
                        let compiled = CompiledPhrase::of(term);
                        match term.occur {
                            Occur::Must => must_phrases.push(compiled),
                            Occur::Should => should_phrases.push(compiled),
                            Occur::MustNot => must_not_phrases.push(compiled),
                        }
                    }
                    let bm25_terms = q.query.phrases();
                    let bm25_phrases: Vec<CompiledPhrase> =
                        bm25_terms.iter().map(|t| CompiledPhrase::of(t)).collect();

                    // Deduplicate BM25 phrases by `fts5()` string for minimal DF SQL work.
                    let mut unique_df_phrases: Vec<CompiledPhrase> = Vec::new();
                    let mut df_index_of: Vec<Option<usize>> = Vec::with_capacity(bm25_terms.len());
                    let mut seen_expr: HashMap<String, usize> = HashMap::new();
                    for (term, phrase) in bm25_terms.iter().zip(&bm25_phrases) {
                        if phrase.is_empty() {
                            df_index_of.push(None);
                            continue;
                        }
                        let expr = term.fts5();
                        if let Some(&idx) = seen_expr.get(&expr) {
                            df_index_of.push(Some(idx));
                        } else {
                            let idx = unique_df_phrases.len();
                            seen_expr.insert(expr, idx);
                            unique_df_phrases.push(phrase.clone());
                            df_index_of.push(Some(idx));
                        }
                    }

                    // Build candidate SQL phrases: positive terms (Must if any, else Should) plus
                    // simple single-word exact MustNot terms (safe to exclude directly in SQL).
                    let positive_phrases: &[CompiledPhrase] = if !must_phrases.is_empty() {
                        &must_phrases
                    } else {
                        &should_phrases
                    };
                    let use_and_positive = !must_phrases.is_empty();
                    let sql_excluded: Vec<&CompiledPhrase> = must_not_phrases
                        .iter()
                        .filter(|p| !p.is_empty() && !p.needs_host_confirmation())
                        .collect();

                    let mut cand_phrases: Vec<CompiledPhrase> = positive_phrases.to_vec();
                    let excl_offset = cand_phrases.len();
                    for p in &sql_excluded {
                        cand_phrases.push((*p).clone());
                    }

                    let owner_l = owner_scope_lookups(keys, &head.live_epochs, &q.scope)?;
                    let push_caller_l = match &q.push {
                        Some(pf) => {
                            Some(caller_owner_lookups(keys, &head.live_epochs, &pf.caller)?)
                        }
                        None => None,
                    };

                    type ConfirmedHit = (
                        Vec<u8>,
                        OpenedRecordRow,
                        OpenedVersionRow,
                        OpenedMemoryBody,
                        [Vec<String>; 3],
                    );
                    let mut confirmed: Vec<ConfirmedHit> = Vec::new();
                    let mut confirmed_keys: HashMap<Vec<u8>, crate::seal::DataKey> = HashMap::new();
                    let mut pending_cand_lookups: HashSet<Vec<u8>> = HashSet::new();
                    let mut body_cache: HashMap<Vec<u8>, [Vec<String>; 3]> = HashMap::new();
                    let mut unreadable = 0u64;

                    let mut corpus_records = 0u64;
                    let mut corpus_tokens = 0u64;
                    let mut unique_df_counts = vec![0u64; unique_df_phrases.len()];
                    // Indices of unique DF phrases needing host-side confirmation (multi-word or >6 prefix).
                    let complex_df_indices: Vec<usize> = unique_df_phrases
                        .iter()
                        .enumerate()
                        .filter(|(_, p)| p.needs_host_confirmation())
                        .map(|(i, _)| i)
                        .collect();
                    let mut complex_df_rows = Vec::new();
                    let complex_df_cap: u64 = if ceiling < MAX_RECALL_MATCHES {
                        ceiling.saturating_mul(4).max(16)
                    } else {
                        MAX_RECALL_MATCHES
                    };
                    let complex_df_fetch_limit: u64 = complex_df_cap.saturating_add(1);

                    let has_host_only_filter =
                        cand_phrases.iter().any(|p| p.needs_host_confirmation())
                            || must_not_phrases
                                .iter()
                                .any(|p| !p.is_empty() && p.needs_host_confirmation());

                    for chunk in partitions.chunks(PARTITION_CHUNK_SIZE) {
                        // Statement 1: Candidate matching.
                        // - Exact SQL queries fetch up to `ceiling + 1 - confirmed.len()` in one shot.
                        // - Host-only filter queries (phrase, >6-char prefix, multi-word -term)
                        //   paginate by keyset (`(r.record_lookup, v.record_version) > $after`)
                        //   and confirm each page until exhausted or `confirmed.len() > ceiling`
                        //   (`QueryTooBroad`), so false positives never silently drop genuine
                        //   matches.
                        let page_size: u64 = if has_host_only_filter {
                            ceiling.saturating_add(1).clamp(64, 4096)
                        } else {
                            ceiling
                                .saturating_add(1)
                                .saturating_sub(confirmed.len() as u64)
                        };
                        let mut after_cursor: Option<(Vec<u8>, i64)> = None;
                        let mut last_cand_lookup: Option<Vec<u8>> = None;
                        let mut seen_cand_lookups: HashSet<Vec<u8>> = HashSet::new();
                        loop {
                            let step_lim = if has_host_only_filter {
                                page_size
                            } else {
                                ceiling
                                    .saturating_add(1)
                                    .saturating_sub(confirmed.len() as u64)
                            };
                            if step_lim == 0 {
                                break;
                            }
                            let arr = build_partition_filter_arrays(chunk, &q.scope, &q.tags);
                            let term_spec = build_term_unnest_spec(
                                &s,
                                chunk,
                                &cand_phrases,
                                "v.record_version",
                                "$1",
                            );
                            let pids_for_terms: Vec<Vec<u8>> =
                                chunk.iter().map(|p| p.partition_id.clone()).collect();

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
                            let pos_exprs = &term_spec.exists_sql[..excl_offset];
                            let excl_exprs = &term_spec.exists_sql[excl_offset..];
                            let pos_clause = if use_and_positive {
                                pos_exprs.join(" AND ")
                            } else {
                                pos_exprs.join(" OR ")
                            };
                            let excl_clauses: Vec<String> =
                                excl_exprs.iter().map(|e| format!("NOT ({e})")).collect();
                            push_term_unnest_join(&mut sql, &mut params, pids_for_terms, term_spec);

                            sql.push_str(" WHERE (");
                            sql.push_str(&pos_clause);
                            sql.push(')');
                            for ex in &excl_clauses {
                                sql.push_str(" AND ");
                                sql.push_str(ex);
                            }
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
                            if let Some((ref cur_l, cur_v)) = after_cursor {
                                params.push(Box::new(cur_l.clone()));
                                let p_cur_l = params.len();
                                params.push(Box::new(cur_v));
                                let p_cur_v = params.len();
                                sql.push_str(&format!(
                                    " AND (r.record_lookup OPERATOR(pg_catalog.>) ${p_cur_l} \
                                           OR (r.record_lookup OPERATOR(pg_catalog.=) ${p_cur_l} \
                                               AND v.record_version OPERATOR(pg_catalog.>) ${p_cur_v}))"
                                ));
                            }
                            let lim = i64::try_from(step_lim).unwrap_or(i64::MAX);
                            params.push(Box::new(lim));
                            let p_lim = params.len();
                            if has_host_only_filter {
                                sql.push_str(&format!(
                                    " ORDER BY r.record_lookup ASC, v.record_version ASC LIMIT ${p_lim}"
                                ));
                            } else {
                                sql.push_str(&format!(" LIMIT ${p_lim}"));
                            }

                            let refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                                params.iter().map(|b| &**b as _).collect();
                            let page_rows =
                                tx.query(&sql, &refs).await.map_err(|e| map_pg_error(&e))?;
                            let fetched = page_rows.len() as u64;
                            if !has_host_only_filter
                                && (confirmed.len() as u64).saturating_add(fetched) > ceiling
                            {
                                return Err(StoreError::QueryTooBroad { limit: ceiling });
                            }
                            if let Some(last) = page_rows.last() {
                                after_cursor = Some((
                                    last.get::<_, Vec<u8>>(0),
                                    last.get::<_, i64>(RECORD_COL_COUNT + 1),
                                ));
                            }

                            let page_lookups: Vec<Vec<u8>> =
                                page_rows.iter().map(|r| r.get(0)).collect();
                            let page_keys = load_keys_by_lookup_for_reader(
                                tx,
                                &s,
                                &space_c,
                                keys,
                                &page_lookups,
                                reader_tokens,
                            )
                            .await?;

                            for row in &page_rows {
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
                                    let is_dup = if has_host_only_filter {
                                        last_cand_lookup.as_deref() == Some(rec_lookup.as_slice())
                                    } else {
                                        !seen_cand_lookups.insert(rec_lookup.clone())
                                    };
                                    if is_dup {
                                        return Err(StoreError::Corrupt(
                                            "multiple versions match as_of for the same memory record during recall"
                                                .to_owned(),
                                        ));
                                    }
                                    if has_host_only_filter {
                                        last_cand_lookup = Some(rec_lookup.clone());
                                    }
                                    pending_cand_lookups.insert(rec_lookup);
                                    let access = AccessSet::new(rec.mirror.access.clone())?;
                                    if rdr.admits(&access) {
                                        unreadable += 1;
                                    }
                                    continue;
                                }
                                let Some((_, _, rk)) = page_keys.get(&rec_lookup) else {
                                    return Err(StoreError::Corrupt(
                                        "missing or unreadable record key for non-pending memory record during recall"
                                            .to_owned(),
                                    ));
                                };
                                let rec = open_memory_record_row(row, 0, &space_c, keys, rk)?;
                                let ver = open_memory_version_row(
                                    row,
                                    RECORD_COL_COUNT,
                                    &space_c,
                                    keys,
                                    rk,
                                )?;
                                let is_dup = if has_host_only_filter {
                                    last_cand_lookup.as_deref() == Some(rec_lookup.as_slice())
                                } else {
                                    !seen_cand_lookups.insert(rec_lookup.clone())
                                };
                                if is_dup {
                                    return Err(StoreError::Corrupt(
                                        "multiple versions match as_of for the same memory record during recall"
                                            .to_owned(),
                                    ));
                                }
                                if has_host_only_filter {
                                    last_cand_lookup = Some(rec_lookup.clone());
                                }
                                let access = AccessSet::new(rec.mirror.access.clone())?;
                                if !rdr.admits(&access) {
                                    continue;
                                }
                                let body = open_record_body(&space_c, &rec, rk)?;
                                let cols = super::codec::tokenize_body_columns(
                                    &body.subject,
                                    &body.tags,
                                    &body.text,
                                );
                                if !complex_df_indices.is_empty() {
                                    body_cache.insert(rec_lookup.clone(), cols.clone());
                                }
                                let pos_ok = if use_and_positive {
                                    positive_phrases
                                        .iter()
                                        .all(|p| !p.is_empty() && p.matches_columns(&cols))
                                } else {
                                    positive_phrases
                                        .iter()
                                        .any(|p| !p.is_empty() && p.matches_columns(&cols))
                                };
                                if !pos_ok {
                                    continue;
                                }
                                let excl_hit = must_not_phrases
                                    .iter()
                                    .any(|p| !p.is_empty() && p.matches_columns(&cols));
                                if excl_hit {
                                    continue;
                                }
                                confirmed_keys.insert(rec_lookup.clone(), rk.clone());
                                confirmed.push((rec_lookup, rec, ver, body, cols));
                                if confirmed.len() as u64 > ceiling {
                                    return Err(StoreError::QueryTooBroad { limit: ceiling });
                                }
                            }

                            if !has_host_only_filter || fetched < step_lim {
                                break;
                            }
                        }

                        // Statement 2: Corpus totals + per-phrase DF counts in ONE SQL statement.
                        let simple_df_phrases: Vec<CompiledPhrase> = unique_df_phrases
                            .iter()
                            .enumerate()
                            .filter(|(i, _)| !complex_df_indices.contains(i))
                            .map(|(_, p)| p.clone())
                            .collect();
                        let simple_df_indices: Vec<usize> = unique_df_phrases
                            .iter()
                            .enumerate()
                            .filter(|(i, _)| !complex_df_indices.contains(i))
                            .map(|(i, _)| i)
                            .collect();

                        let df_spec = build_term_unnest_spec(
                            &s,
                            chunk,
                            &simple_df_phrases,
                            "v.record_version",
                            "$1",
                        );
                        let pids_for_df: Vec<Vec<u8>> =
                            chunk.iter().map(|p| p.partition_id.clone()).collect();
                        let mut df_sql = format!(
                            "SELECT \
                            COUNT(*) FILTER (WHERE EXISTS ( \
                                SELECT 1 FROM {s}.memory_terms t \
                                WHERE t.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                  AND t.record_version OPERATOR(pg_catalog.=) v.record_version \
                                  AND t.access OPERATOR(pg_catalog.&&) $1 \
                            ))::bigint, \
                            COALESCE(SUM(v.subject_tokens OPERATOR(pg_catalog.+) v.tags_tokens \
                                         OPERATOR(pg_catalog.+) v.text_tokens) \
                                FILTER (WHERE EXISTS ( \
                                    SELECT 1 FROM {s}.memory_terms t \
                                    WHERE t.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                      AND t.record_version OPERATOR(pg_catalog.=) v.record_version \
                                      AND t.access OPERATOR(pg_catalog.&&) $1 \
                                )), 0)::bigint"
                        );
                        for exists_expr in &df_spec.exists_sql {
                            df_sql.push_str(&format!(
                                ", COUNT(*) FILTER (WHERE {exists_expr})::bigint"
                            ));
                        }
                        df_sql.push_str(&format!(
                            " FROM {s}.memory_records r \
                          JOIN {s}.memory_versions v \
                            ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                           AND v.recorded_until IS NULL"
                        ));
                        let mut df_params: Vec<
                            Box<dyn tokio_postgres::types::ToSql + Sync + Send>,
                        > = vec![Box::new(reader_tokens.to_vec())];
                        push_term_unnest_join(&mut df_sql, &mut df_params, pids_for_df, df_spec);
                        df_sql.push_str(
                            " WHERE r.access OPERATOR(pg_catalog.&&) $1 \
                                AND v.access OPERATOR(pg_catalog.&&) $1",
                        );
                        let df_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                            df_params.iter().map(|b| &**b as _).collect();
                        let df_row = tx
                            .query_one(&df_sql, &df_refs)
                            .await
                            .map_err(|e| map_pg_error(&e))?;
                        corpus_records += parse_rev_i64_or_zero(df_row.get(0));
                        corpus_tokens += parse_rev_i64_or_zero(df_row.get(1));
                        for (pos, &u_idx) in simple_df_indices.iter().enumerate() {
                            unique_df_counts[u_idx] += parse_rev_i64_or_zero(df_row.get(2 + pos));
                        }

                        // Statement 3 (only if multi-word phrase or >6-char prefix exists): fetch
                        // bounded superset rows matching ANY complex phrase for exact host DF.
                        // Refuses with `QueryTooBroad` if superset rows exceed `complex_df_cap` so
                        // BM25 document frequencies are never silently undercounted.
                        if !complex_df_indices.is_empty() {
                            let df_rem =
                                complex_df_fetch_limit.saturating_sub(complex_df_rows.len() as u64);
                            let complex_phrases: Vec<CompiledPhrase> = complex_df_indices
                                .iter()
                                .map(|&i| unique_df_phrases[i].clone())
                                .collect();
                            let c_spec = build_term_unnest_spec(
                                &s,
                                chunk,
                                &complex_phrases,
                                "v.record_version",
                                "$1",
                            );
                            let pids_c: Vec<Vec<u8>> =
                                chunk.iter().map(|p| p.partition_id.clone()).collect();
                            let or_clause = c_spec.exists_sql.join(" OR ");
                            let mut c_sql = format!(
                                "SELECT {RECORD_SELECT_ALIASED} \
                             FROM {s}.memory_records r \
                             JOIN {s}.memory_versions v \
                               ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                              AND v.recorded_until IS NULL"
                            );
                            let mut c_params: Vec<
                                Box<dyn tokio_postgres::types::ToSql + Sync + Send>,
                            > = vec![Box::new(reader_tokens.to_vec())];
                            push_term_unnest_join(&mut c_sql, &mut c_params, pids_c, c_spec);
                            let c_lim = i64::try_from(df_rem).unwrap_or(i64::MAX);
                            c_params.push(Box::new(c_lim));
                            let p_c_lim = c_params.len();
                            c_sql.push_str(&format!(
                                " WHERE ({or_clause}) \
                                   AND r.access OPERATOR(pg_catalog.&&) $1 \
                                   AND v.access OPERATOR(pg_catalog.&&) $1 \
                                 LIMIT ${p_c_lim}"
                            ));
                            let c_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                                c_params.iter().map(|b| &**b as _).collect();
                            let rows = tx
                                .query(&c_sql, &c_refs)
                                .await
                                .map_err(|e| map_pg_error(&e))?;
                            complex_df_rows.extend(rows);
                            if (complex_df_rows.len() as u64) > complex_df_cap {
                                return Err(StoreError::QueryTooBroad {
                                    limit: complex_df_cap,
                                });
                            }
                        }
                    }

                    // Exact DF confirmation for any multi-word or >6-char prefix phrases.
                    if !complex_df_indices.is_empty() {
                        let missing_df_lookups: Vec<Vec<u8>> = complex_df_rows
                            .iter()
                            .map(|r| r.get::<_, Vec<u8>>(0))
                            .filter(|l| !body_cache.contains_key(l))
                            .collect();
                        let extra_keys = load_keys_by_lookup_for_reader(
                            tx,
                            &s,
                            &space_c,
                            keys,
                            &missing_df_lookups,
                            reader_tokens,
                        )
                        .await?;
                        let mut seen_df_rec: HashSet<Vec<u8>> = HashSet::new();
                        for row in &complex_df_rows {
                            let rec_lookup: Vec<u8> = row.get(0);
                            if !seen_df_rec.insert(rec_lookup.clone()) {
                                continue;
                            }
                            let cols = if let Some(cached) = body_cache.get(&rec_lookup) {
                                cached.clone()
                            } else {
                                let rec_mirror_blob: Vec<u8> = row.get(21);
                                if is_pending_mirror(&rec_mirror_blob) {
                                    let _ = open_pending_record_row(row, 0, &space_c, keys)?;
                                    continue;
                                }
                                let Some((_, _, rk)) = extra_keys.get(&rec_lookup) else {
                                    return Err(StoreError::Corrupt(
                                        "missing or unreadable record key for non-pending memory record during recall DF"
                                            .to_owned(),
                                    ));
                                };
                                let rec = open_memory_record_row(row, 0, &space_c, keys, rk)?;
                                let body = open_record_body(&space_c, &rec, rk)?;
                                super::codec::tokenize_body_columns(
                                    &body.subject,
                                    &body.tags,
                                    &body.text,
                                )
                            };
                            for &u_idx in &complex_df_indices {
                                if unique_df_phrases[u_idx].matches_columns(&cols) {
                                    unique_df_counts[u_idx] += 1;
                                }
                            }
                        }
                    }

                    let holding: Vec<u64> = df_index_of
                        .iter()
                        .map(|opt| opt.map_or(0, |idx| unique_df_counts[idx]))
                        .collect();
                    let corpus = Corpus {
                        records: corpus_records,
                        tokens: corpus_tokens,
                        holding,
                    };

                    // Score and sort hits: (rounded_bm25 DESC, tier ASC, recorded_at DESC, id ASC).
                    let mut ranked = Vec::with_capacity(confirmed.len());
                    for (rec_lookup, rec, ver, body, cols) in confirmed {
                        let s_val = bm25_score(&bm25_phrases, &corpus, &cols);
                        let tier = parse_authority(&ver.mirror.authority)?.tier();
                        ranked.push((rounded_score(s_val), tier, rec_lookup, rec, ver, body));
                    }
                    ranked.sort_by(|a, b| {
                        b.0.cmp(&a.0)
                            .then_with(|| a.1.cmp(&b.1))
                            .then_with(|| b.4.mirror.recorded_at.cmp(&a.4.mirror.recorded_at))
                            .then_with(|| a.3.mirror.record_id.cmp(&b.3.mirror.record_id))
                    });

                    // Prepare positive body phrases + reader-scoped IDFs for FTS5-compatible snippet highlighting.
                    let mut snippet_phrases: Vec<(&CompiledPhrase, f64)> = Vec::new();
                    for (phrase, &df_count) in bm25_phrases.iter().zip(&corpus.holding) {
                        let is_excluded = must_not_phrases.iter().any(|ex| {
                            ex.tokens == phrase.tokens
                                && ex.prefix == phrase.prefix
                                && ex.columns == phrase.columns
                        });
                        if !is_excluded && !phrase.is_empty() && phrase.columns[2] {
                            snippet_phrases.push((phrase, idf(corpus.records, df_count)));
                        }
                    }

                    let mut selected = Vec::new();
                    let mut trace_targets = Vec::new();
                    for (_, _, rec_lookup, rec, ver, body) in ranked {
                        if selected.len() == q.limit as usize {
                            break;
                        }
                        let Some(rk) = confirmed_keys.get(&rec_lookup) else {
                            unreadable += 1;
                            continue;
                        };
                        let full_ver = open_full_version(&space_c, &rec.mirror.owner, &ver, rk)?;
                        trace_targets.push((rec.mirror.record_id.clone(), full_ver.number));
                        selected.push((rec, full_ver, body));
                    }

                    // Batch author lookups for all returned hits in ONE SQL query.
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

                    let mut hits = Vec::with_capacity(selected.len());
                    for (rec, full_ver, body) in selected {
                        let trace_principal =
                            principals.remove(&(rec.mirror.record_id.clone(), full_ver.number));
                        let snippet = build_snippet(&body.text, &snippet_phrases);
                        let record = assemble_memory_record(
                            &space_c,
                            &rec,
                            full_ver,
                            body,
                            trace_principal,
                        )?;
                        hits.push(RecallHit {
                            rank: u32::try_from(hits.len() + 1).unwrap_or(u32::MAX),
                            record,
                            snippet,
                        });
                    }

                    // Count in-scope readable records that are not indexed (`memory_terms` absent)
                    // at the requested bitemporal `as_of`, matching embedded's `indexed = 0` count.
                    // Fetch in bounded keyset pages (`ORDER BY r.record_lookup ASC, v.record_version
                    // ASC LIMIT ...`, at most 512 rows per page) so large pending restores never
                    // buffer unbounded rows or key batches in RAM and overlapping versions across a
                    // page boundary are never skipped; authenticate every row's pending or live
                    // mirrors, reject duplicate matching versions for the same record as `Corrupt`,
                    // and fail closed on non-pending rows missing a readable key.
                    {
                        let unindexed_page_size = i64::try_from(ceiling.clamp(1, 512)).unwrap_or(512);
                        let mut missing_in_scope = 0u64;
                        for chunk in partitions.chunks(PARTITION_CHUNK_SIZE) {
                            let mut unindexed_after: Option<(Vec<u8>, i64)> = None;
                            let mut last_seen_lookup: Option<Vec<u8>> = None;
                            loop {
                                let arr = build_partition_filter_arrays(chunk, &q.scope, &[]);
                                let mut m_sql = format!(
                                    "SELECT {RECORD_SELECT_ALIASED}, {VERSION_SELECT_ALIASED} \
                                     FROM {s}.memory_records r \
                                     JOIN {s}.memory_versions v \
                                       ON v.record_lookup OPERATOR(pg_catalog.=) r.record_lookup"
                                );
                                let mut m_params: Vec<
                                    Box<dyn tokio_postgres::types::ToSql + Sync + Send>,
                                > = vec![Box::new(reader_tokens.to_vec())];
                                push_partition_unnest(&mut m_sql, &mut m_params, arr);
                                m_sql.push_str(&format!(
                                    " WHERE NOT EXISTS ( \
                                        SELECT 1 FROM {s}.memory_terms t \
                                        WHERE t.record_lookup OPERATOR(pg_catalog.=) r.record_lookup \
                                          AND t.record_version OPERATOR(pg_catalog.=) v.record_version \
                                          AND t.access OPERATOR(pg_catalog.&&) $1 \
                                      )"
                                ));
                                append_memory_where_clauses(
                                    &mut m_sql,
                                    &mut m_params,
                                    q.as_of,
                                    q.flags,
                                    &q.scope,
                                    &q.classes,
                                    0,
                                    &[],
                                    None,
                                    owner_l.clone(),
                                    None,
                                );
                                if let Some((ref cur_l, cur_v)) = unindexed_after {
                                    m_params.push(Box::new(cur_l.clone()));
                                    let p_after_l = m_params.len();
                                    m_params.push(Box::new(cur_v));
                                    let p_after_v = m_params.len();
                                    m_sql.push_str(&format!(
                                        " AND (r.record_lookup OPERATOR(pg_catalog.>) ${p_after_l} \
                                               OR (r.record_lookup OPERATOR(pg_catalog.=) ${p_after_l} \
                                                   AND v.record_version OPERATOR(pg_catalog.>) ${p_after_v}))"
                                    ));
                                }
                                m_params.push(Box::new(unindexed_page_size));
                                let p_lim = m_params.len();
                                m_sql.push_str(&format!(
                                    " ORDER BY r.record_lookup ASC, v.record_version ASC LIMIT ${p_lim}"
                                ));
                                let m_refs: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
                                    m_params.iter().map(|b| &**b as _).collect();
                                let rows = tx
                                    .query(&m_sql, &m_refs)
                                    .await
                                    .map_err(|e| map_pg_error(&e))?;
                                if rows.is_empty() {
                                    break;
                                }
                                let page_len = rows.len();
                                unindexed_after = rows.last().map(|r| {
                                    (
                                        r.get::<_, Vec<u8>>(0),
                                        r.get::<_, i64>(RECORD_COL_COUNT + 1),
                                    )
                                });
                                let lookups: Vec<Vec<u8>> = rows.iter().map(|r| r.get(0)).collect();
                                let unindexed_keys = load_keys_by_lookup_for_reader(
                                    tx,
                                    &s,
                                    &space_c,
                                    keys,
                                    &lookups,
                                    reader_tokens,
                                )
                                .await?;
                                for row in &rows {
                                    let rec_lookup: Vec<u8> = row.get(0);
                                    let rec_sm: Vec<u8> = row.get(21);
                                    let rec = if is_pending_mirror(&rec_sm) {
                                        let rec = open_pending_record_row(row, 0, &space_c, keys)?;
                                        let _ver = open_pending_version_row(
                                            row,
                                            RECORD_COL_COUNT,
                                            &space_c,
                                            keys,
                                        )?;
                                        rec
                                    } else if let Some((_, _, rk)) = unindexed_keys.get(&rec_lookup)
                                    {
                                        let rec =
                                            open_memory_record_row(row, 0, &space_c, keys, rk)?;
                                        let _ver = open_memory_version_row(
                                            row,
                                            RECORD_COL_COUNT,
                                            &space_c,
                                            keys,
                                            rk,
                                        )?;
                                        rec
                                    } else {
                                        return Err(StoreError::Corrupt(
                                            "unindexed live memory record missing readable memory_keys entry"
                                                .to_owned(),
                                        ));
                                    };
                                    if last_seen_lookup.as_deref() == Some(rec_lookup.as_slice())
                                        || confirmed_keys.contains_key(&rec_lookup)
                                        || pending_cand_lookups.contains(&rec_lookup)
                                    {
                                        return Err(StoreError::Corrupt(
                                            "multiple versions match as_of for the same memory record during recall (indexed and unindexed)"
                                                .to_owned(),
                                        ));
                                    }
                                    last_seen_lookup = Some(rec_lookup);
                                    let access = AccessSet::new(rec.mirror.access)?;
                                    if rdr.admits(&access) {
                                        missing_in_scope += 1;
                                    }
                                }
                                if (page_len as i64) < unindexed_page_size {
                                    break;
                                }
                            }
                        }
                        unreadable += missing_in_scope;
                    }

                    Ok(RecallPage { hits, unreadable })
                })
            })
    }
}

/// Token span within raw text for snippet rendering.
struct TokenSpan {
    start: usize,
    end: usize,
    stemmed: String,
}

fn scan_token_spans(text: &str) -> Vec<TokenSpan> {
    token_spans(text)
        .into_iter()
        .map(|(start, end, stemmed)| TokenSpan {
            start,
            end,
            stemmed,
        })
        .collect()
}

/// Identify token positions that begin a sentence, matching SQLite FTS5's `fts5SentenceFinderCb`.
fn fts5_sentence_starts(text: &str, spans: &[TokenSpan]) -> Vec<usize> {
    let bytes = text.as_bytes();
    let mut starts = Vec::new();
    for (pos, span) in spans.iter().enumerate() {
        if pos == 0 {
            starts.push(0);
            continue;
        }
        let mut idx = span.start;
        let mut sep = 0u8;
        while idx > 0 {
            idx -= 1;
            let c = bytes[idx];
            if !matches!(c, b' ' | b'\t' | b'\n' | b'\r') {
                sep = c;
                break;
            }
        }
        if idx + 1 != span.start && matches!(sep, b'.' | b':') {
            starts.push(pos);
        }
    }
    starts
}

/// Score a candidate window `[i_pos, i_pos + n_token)` over sorted `instances`, matching SQLite
/// FTS5's `fts5SnippetScore` in `O(log M + window_matches)` time without per-window allocations.
///
/// Returns `(score, adjusted_start)`.
fn fts5_snippet_score(
    n_docsize: usize,
    instances: &[(usize, usize, usize)],
    i_pos: usize,
    n_token: usize,
    compute_adj: bool,
    seen_gen: &mut [u32],
    gen_counter: &mut u32,
) -> (i64, usize) {
    *gen_counter = gen_counter.wrapping_add(1);
    if *gen_counter == 0 {
        seen_gen.fill(0);
        *gen_counter = 1;
    }
    let mark = *gen_counter;
    let start_idx = instances.partition_point(|&(io, _, _)| io < i_pos);
    let i_end = i_pos.saturating_add(n_token);
    let mut score = 0i64;
    let mut i_first: Option<usize> = None;
    let mut i_last = 0usize;
    for &(io, ip, plen) in &instances[start_idx..] {
        if io >= i_end {
            break;
        }
        score += if seen_gen[ip] == mark { 1 } else { 1000 };
        seen_gen[ip] = mark;
        if i_first.is_none() {
            i_first = Some(io);
        }
        i_last = io + plen;
    }
    let adj = if compute_adj {
        let first = i_first.map_or(-1isize, |v| v as isize);
        let span = (i_last as isize) - first;
        let mut a = first - ((n_token as isize) - span) / 2;
        if a + (n_token as isize) > (n_docsize as isize) {
            a = (n_docsize as isize) - (n_token as isize);
        }
        if a < 0 {
            a = 0;
        }
        a as usize
    } else {
        i_pos
    };
    (score, adj)
}

/// Build an FTS5-compatible snippet of `text` marking matching phrases with `**...**`, capped at
/// [`SNIPPET_MAX_TOKENS`] (32) tokens, using `…` when truncated.
///
/// Mirrors SQLite FTS5's `fts5SnippetFunction`, `fts5SnippetScore`, `fts5SentenceFinderCb`, and
/// `fts5HighlightCb` (bundled `libsqlite3-sys 0.40.0`):
/// - Window scoring awards 1000 per first occurrence of a distinct query phrase and 1 per repeat,
///   centres non-sentence windows with `iFirst - (nToken - (iLast - iFirst)) / 2`, and gives
///   sentence starts a +120 (position 0) or +100 bonus when `n > SNIPPET_MAX_TOKENS`.
/// - Strictly overlapping phrase hits coalesce while adjacent non-overlapping hits stay separate.
/// - Any coalesced hit starting before `win_start` is skipped (`while (iter.iStart < iBestStart)`).
pub(crate) fn build_snippet(text: &str, phrases: &[(&CompiledPhrase, f64)]) -> String {
    let spans = scan_token_spans(text);
    if spans.is_empty() {
        return text.to_owned();
    }
    let n = spans.len();
    let n_token = SNIPPET_MAX_TOKENS;

    let mut instances: Vec<(usize, usize, usize)> = Vec::new();
    let mut raw_intervals: Vec<(usize, usize)> = Vec::new();
    for (ip, (phrase, _idf)) in phrases.iter().enumerate() {
        let plen = phrase.tokens.len();
        if plen == 0 || n < plen {
            continue;
        }
        for start in 0..=n - plen {
            let hit = phrase.tokens.iter().enumerate().all(|(i, tok)| {
                let st = &spans[start + i].stemmed;
                if phrase.prefix && i + 1 == plen {
                    st.starts_with(tok.as_str())
                } else {
                    st == tok
                }
            });
            if hit {
                instances.push((start, ip, plen));
                raw_intervals.push((start, start + plen));
            }
        }
    }
    instances.sort_unstable();

    // Window selection (SQLite FTS5 `fts5SnippetFunction`), scoring each distinct `io` and each
    // distinct sentence start at most once while preserving FTS5's exact tie order (`>`).
    let sentence_starts = fts5_sentence_starts(text, &spans);
    let mut seen_gen = vec![0u32; phrases.len()];
    let mut gen_counter = 0u32;
    let mut best_start = 0usize;
    let mut best_score = 0i64;
    let mut last_io: Option<usize> = None;
    let mut last_sentence: Option<usize> = None;
    let mut sent_idx = 0usize;
    for &(io, _, _) in &instances {
        if last_io == Some(io) {
            continue;
        }
        last_io = Some(io);
        let (score, adj) = fts5_snippet_score(
            n,
            &instances,
            io,
            n_token,
            true,
            &mut seen_gen,
            &mut gen_counter,
        );
        if score > best_score {
            best_score = score;
            best_start = adj;
        }
        if !sentence_starts.is_empty() && n > n_token {
            while sent_idx + 1 < sentence_starts.len() && sentence_starts[sent_idx + 1] <= io {
                sent_idx += 1;
            }
            let s_pos = sentence_starts[sent_idx];
            if s_pos < io && last_sentence != Some(s_pos) {
                last_sentence = Some(s_pos);
                let (mut s_score, _) = fts5_snippet_score(
                    n,
                    &instances,
                    s_pos,
                    n_token,
                    false,
                    &mut seen_gen,
                    &mut gen_counter,
                );
                s_score += if s_pos == 0 { 120 } else { 100 };
                if s_score > best_score {
                    best_score = s_score;
                    best_start = s_pos;
                }
            }
        }
    }

    // Coalesce strictly overlapping phrase hits (`io <= last_end_inclusive`), keeping adjacent
    // non-overlapping term matches separate (`**banyan** **prism**`).
    raw_intervals.sort_unstable();
    let mut intervals: Vec<(usize, usize)> = Vec::with_capacity(raw_intervals.len());
    for (s, e) in raw_intervals {
        if let Some(last) = intervals.last_mut()
            && s < last.1
        {
            last.1 = last.1.max(e);
        } else {
            intervals.push((s, e));
        }
    }

    let win_start = best_start;
    let win_end = (win_start + n_token).min(n);

    let slice_start = if win_start == 0 {
        0
    } else {
        spans[win_start].start
    };
    let slice_end = if win_start + n_token >= n {
        text.len()
    } else {
        spans[win_end - 1].end
    };

    let mut out = String::with_capacity((slice_end - slice_start) + 16);
    if win_start > 0 {
        out.push('…');
    }
    let mut cursor = slice_start;
    for (iv_start, iv_end) in intervals {
        // Match FTS5: skip any coalesced hit whose start precedes `iBestStart`.
        if iv_start < win_start || iv_start >= win_end {
            continue;
        }
        let s = iv_start;
        let e = iv_end.min(win_end);
        let byte_start = spans[s].start;
        let byte_end = spans[e - 1].end;
        if byte_start < cursor {
            continue;
        }
        out.push_str(&text[cursor..byte_start]);
        out.push_str("**");
        out.push_str(&text[byte_start..byte_end]);
        out.push_str("**");
        cursor = byte_end;
    }
    if cursor < slice_end {
        out.push_str(&text[cursor..slice_end]);
    }
    if win_start + n_token < n {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod snippet_tests {
    use super::*;
    use umbel_store::memory::MemoryQuery;

    fn snippet_for(text: &str, query: &str) -> String {
        let parsed = MemoryQuery::parse(query).expect("parse query");
        let compiled: Vec<CompiledPhrase> = parsed
            .terms()
            .iter()
            .filter(|t| t.occur != Occur::MustNot)
            .map(CompiledPhrase::of)
            .collect();
        let refs: Vec<(&CompiledPhrase, f64)> = compiled.iter().map(|p| (p, 1.0)).collect();
        build_snippet(text, &refs)
    }

    #[test]
    fn snippet_matches_fts5_phrase_and_adjacent_term_boundaries() {
        assert_eq!(
            snippet_for("notes naïve verbena alongside", "\"naïve verbena\""),
            "notes **naïve verbena** alongside"
        );
        assert_eq!(
            snippet_for("notes banyan prism alongside", "banyan prism"),
            "notes **banyan** **prism** alongside"
        );
        assert_eq!(snippet_for("red_fox jumps", "fox"), "red_**fox** jumps");
        assert_eq!(
            snippet_for("alpha beta gamma delta", "\"alpha beta\" \"beta gamma\""),
            "**alpha beta gamma** delta"
        );
    }

    #[test]
    fn snippet_matches_fts5_windowing_and_crossing_phrase_over_32_tokens() {
        // 40 `pad` + 35 `red` + 5 `end`, quoted 35-token phrase: FTS5 centers window at 41..73
        // and skips the phrase starting at 40 < 41, returning 32 unhighlighted `red` tokens.
        let mut words = Vec::with_capacity(80);
        words.extend(std::iter::repeat_n("pad", 40));
        words.extend(std::iter::repeat_n("red", 35));
        words.extend(std::iter::repeat_n("end", 5));
        let text = words.join(" ");
        let phrase_query = format!("\"{}\"", vec!["red"; 35].join(" "));
        let expected = format!("…{}…", vec!["red"; 32].join(" "));
        assert_eq!(snippet_for(&text, &phrase_query), expected);

        // 40 tokens with one match at token 35 (0-indexed): FTS5 centers & clamps to start=8.
        let late: Vec<String> = (0..40)
            .map(|i| {
                if i == 35 {
                    "beacon".to_owned()
                } else {
                    format!("w{i:02}")
                }
            })
            .collect();
        let late_snip = snippet_for(&late.join(" "), "beacon");
        assert!(
            late_snip.starts_with("…w08 ")
                && late_snip.contains("**beacon**")
                && !late_snip.ends_with('…'),
            "unexpected late-match snippet: {late_snip}"
        );

        // 40 tokens with match at token 20: FTS5 gives position 0 (+120) priority when token 20
        // fits inside 0..32.
        let mid: Vec<String> = (0..40)
            .map(|i| {
                if i == 20 {
                    "beacon".to_owned()
                } else {
                    format!("w{i:02}")
                }
            })
            .collect();
        let mid_snip = snippet_for(&mid.join(" "), "beacon");
        assert!(
            mid_snip.starts_with("w00 ")
                && mid_snip.contains("**beacon**")
                && mid_snip.ends_with("w31…"),
            "unexpected position-0 bonus snippet: {mid_snip}"
        );
    }

    #[test]
    fn snippet_selection_stays_fast_on_8000_repeated_matches() {
        let text = vec!["red"; 8_000].join(" ");
        let started = std::time::Instant::now();
        let snip = snippet_for(&text, "red");
        let elapsed = started.elapsed();
        let expected = format!("{}…", vec!["**red**"; 32].join(" "));
        assert_eq!(snip, expected);
        assert!(
            elapsed < std::time::Duration::from_secs(2),
            "8,000-match snippet took {elapsed:?} (should be sub-quadratic)"
        );
    }
}
