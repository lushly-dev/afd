//! Lexical SQL parser for `pg_dump --format=plain` backups of `umbel_keyring` (phase 6
//! specification, sections 4.7, 7.1 and 7.2).
//!
//! Tracks PostgreSQL comments (`--` and nested `/* ... */`), single-quoted / `E'...'` strings,
//! double-quoted identifiers, dollar-quoted bodies (`$tag$...$tag$`), statement terminators (`;`),
//! `COPY ... FROM stdin;` data sections (`\.`), and single- or multi-line `INSERT ... VALUES`
//! (`--inserts`, `--column-inserts`, and `--rows-per-insert=N`), while enforcing the schema's
//! primary-key and unique constraints on every `umbel_keyring` table.

#[path = "dump_sql_rows.rs"]
mod rows;

use std::collections::{HashMap, HashSet};

use umbel_store::StoreError;

use crate::keyring::pg_migrate::KEYRING_TABLES;
use rows::apply_table_row;

#[derive(Debug, Clone)]
pub(crate) struct DumpLongLivedRow {
    pub(crate) name: String,
    pub(crate) version: u64,
    pub(crate) root_key_handle: String,
    pub(crate) wrapped_key: Vec<u8>,
}

#[derive(Debug, Clone)]
pub(crate) struct DumpEpochRow {
    pub(crate) backend_id: String,
    pub(crate) schema_name: String,
    pub(crate) epoch: u64,
    pub(crate) period_id: u64,
    pub(crate) state: String,
    pub(crate) wrapped_key: Vec<u8>,
    pub(crate) retired_at: Option<i64>,
}

#[derive(Debug, Clone)]
pub(crate) struct DumpPendingDestructionRow {
    pub(crate) key_handle: String,
    pub(crate) kind: String,
    pub(crate) created_at: i64,
    pub(crate) destroyed_at: Option<i64>,
}

#[derive(Default)]
pub(crate) struct ParsedKeyringDump {
    pub(crate) saw_tables: HashSet<String>,
    pub(crate) saw_create_table: bool,
    pub(crate) saw_copy: bool,
    pub(crate) schema_version: Option<u32>,
    pub(crate) state_generation: Option<u64>,
    pub(crate) root_key_handle: Option<String>,
    pub(crate) periods: HashMap<(String, u64), (String, String)>,
    pub(crate) period_handles: HashSet<String>,
    pub(crate) long_lived: Vec<DumpLongLivedRow>,
    pub(crate) long_lived_names: HashSet<String>,
    pub(crate) epochs: Vec<DumpEpochRow>,
    pub(crate) epoch_keys_seen: HashSet<(String, String, u64)>,
    pub(crate) pending_destructions: Vec<DumpPendingDestructionRow>,
    pub(crate) pending_handles_seen: HashSet<String>,
    /// Redacted `"<state>:<move_id>:<revision>"` from `move_reservations` (never retains `attempt_token`).
    pub(crate) move_reservation: Option<String>,
    pub(crate) state_binding: Option<crate::keyring::StateBindingSnapshot>,
}

enum CopyTarget {
    Keyring { table: String, cols: Vec<String> },
    Ignored,
}

fn schema_columns(table: &str) -> Option<Vec<String>> {
    let cols: &[&str] = match table {
        "schema_version" => &["id", "version", "updated_at"],
        "state" => &[
            "id",
            "generation",
            "root_key_handle",
            "root_created_at",
            "last_verified_at",
            "updated_at",
        ],
        "period_keys" => &[
            "backend_id",
            "period_id",
            "key_handle",
            "state",
            "created_at",
            "destroyed_at",
        ],
        "epoch_keys" => &[
            "backend_id",
            "schema_name",
            "epoch",
            "period_id",
            "state",
            "wrapped_key",
            "created_at",
            "switched_at",
            "retired_at",
        ],
        "long_lived_keys" => &[
            "name",
            "version",
            "root_key_handle",
            "wrapped_key",
            "created_at",
            "updated_at",
        ],
        "pending_key_destructions" => &["key_handle", "kind", "created_at", "destroyed_at"],
        "move_reservations" => &["id", "move_id", "created_at", "revision"],
        "state_binding" => &[
            "id",
            "state_system_identifier",
            "state_database",
            "state_endpoint",
            "state_timeline_id",
            "fence_seq",
            "fence_nonce",
            "bound_at",
        ],
        _ => return None,
    };
    Some(cols.iter().map(|&c| c.to_owned()).collect())
}

fn canonicalize_pg_scalar_type(parts: &[IdentPart]) -> Option<&'static str> {
    let last = match parts {
        [single] => single,
        [schema, ty] if schema.name == "pg_catalog" => ty,
        _ => return None,
    };
    match last.name.as_str() {
        "smallint" | "int2" => Some("smallint"),
        "integer" | "int4" | "int" => Some("integer"),
        "bigint" | "int8" => Some("bigint"),
        "bytea" => Some("bytea"),
        "text" => Some("text"),
        "varchar" | "character varying" => Some("varchar"),
        _ => None,
    }
}

pub(crate) fn match_keyring_table(parts: &[String]) -> Option<String> {
    if parts.len() != 2 || parts[0] != "umbel_keyring" {
        return None;
    }
    let table = parts[1].as_str();
    if KEYRING_TABLES.contains(&table) {
        Some(table.to_owned())
    } else {
        None
    }
}

fn validate_schema_columns(table: &str, cols: &[String]) -> Result<(), StoreError> {
    let allowed = schema_columns(table)
        .ok_or_else(|| StoreError::Corrupt(format!("unknown keyring table `{table}`")))?;
    if cols.is_empty() {
        return Err(StoreError::Corrupt(format!(
            "empty column list for umbel_keyring.{table}"
        )));
    }
    let mut seen = HashSet::with_capacity(cols.len());
    for col in cols {
        if !allowed.iter().any(|c| c == col) {
            return Err(StoreError::Corrupt(format!(
                "unknown column in umbel_keyring.{table}"
            )));
        }
        if !seen.insert(col.as_str()) {
            return Err(StoreError::Corrupt(format!(
                "duplicate column in umbel_keyring.{table}"
            )));
        }
    }
    if seen.len() != allowed.len() {
        return Err(StoreError::Corrupt(format!(
            "incomplete column list for umbel_keyring.{table} (all schema columns must be listed)"
        )));
    }
    Ok(())
}

/// PostgreSQL identifier start byte (`[A-Za-z_\x80-\xff]`, matching `scan.l` `ident_start`).
pub(super) fn is_pg_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b >= 0x80
}

/// PostgreSQL identifier continuation byte (`[A-Za-z0-9_$\x80-\xff]`, matching `scan.l` `ident_cont`).
pub(super) fn is_pg_ident_cont(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b >= 0x80
}

/// Return `true` iff `token` is an unquoted SQL keyword matching `kw` ASCII case-insensitively.
pub(super) fn is_pg_keyword(token: &str, kw: &str) -> bool {
    !token.starts_with('"') && token.eq_ignore_ascii_case(kw)
}

/// Advance past a PostgreSQL `--` line comment, stopping at the first `\n` OR `\r` (matching
/// PostgreSQL `scan.l` and `psqlscan.l`).
fn skip_line_comment(bytes: &[u8], start: usize) -> usize {
    let mut i = start + 2;
    while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
        i += 1;
    }
    i
}

/// Scan one PostgreSQL lexical atom starting at `i` and return its end offset.
fn scan_sql_atom_end(bytes: &[u8], i: usize) -> Result<usize, StoreError> {
    match bytes[i] {
        b'-' if bytes.get(i + 1) == Some(&b'-') => Ok(skip_line_comment(bytes, i)),
        b'/' if bytes.get(i + 1) == Some(&b'*') => skip_block_comment(bytes, i),
        b'\\' => Err(StoreError::Corrupt(
            "unexpected backslash command inside SQL statement in keyring dump".to_owned(),
        )),
        b'E' | b'e' if bytes.get(i + 1) == Some(&b'\'') => skip_single_quoted(bytes, i + 1, true),
        b'U' | b'u' if bytes.get(i + 1) == Some(&b'&') && bytes.get(i + 2) == Some(&b'\'') => {
            skip_single_quoted(bytes, i + 2, false)
        }
        b'U' | b'u' if bytes.get(i + 1) == Some(&b'&') && bytes.get(i + 2) == Some(&b'"') => {
            skip_double_quoted(bytes, i + 2)
        }
        b'\'' => skip_single_quoted(bytes, i, false),
        b'"' => skip_double_quoted(bytes, i),
        b if is_pg_ident_start(b) => {
            let mut end = i + 1;
            while end < bytes.len() && is_pg_ident_cont(bytes[end]) {
                end += 1;
            }
            Ok(end)
        }
        b'$' => {
            if i > 0 && bytes[i - 1].is_ascii_digit() {
                return Err(StoreError::Corrupt(
                    "ambiguous dollar delimiter after numeric literal in keyring dump".to_owned(),
                ));
            }
            Ok(skip_dollar_quoted(bytes, i)?.unwrap_or(i + 1))
        }
        _ => Ok(i + 1),
    }
}

pub(super) fn normalize_ident(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        t[1..t.len() - 1].replace("\"\"", "\"")
    } else {
        t.to_ascii_lowercase()
    }
}

/// Parse a `pg_dump --format=plain` SQL document in full PostgreSQL lexical context.
pub(crate) fn parse_pg_keyring_dump(sql: &str) -> Result<ParsedKeyringDump, StoreError> {
    let mut parsed = ParsedKeyringDump::default();
    let bytes = sql.as_bytes();
    let mut pos = 0usize;
    let mut in_tx = false;

    while let Some((stmt, after_semi)) = next_sql_statement(sql, pos)? {
        pos = after_semi;
        let stripped = strip_leading_ws_and_comments(stmt)?;
        if stripped.is_empty() {
            continue;
        }
        if let Some(table) = parse_create_table_header(stripped)? {
            parsed.saw_tables.insert(table);
            parsed.saw_create_table = true;
            continue;
        }
        if let Some(target) = parse_any_copy_header(stripped)? {
            if let CopyTarget::Keyring { ref table, .. } = target {
                parsed.saw_tables.insert(table.clone());
                parsed.saw_copy = true;
            }
            // Advance past the remainder of the `COPY ... FROM stdin;` line so COPY data starts on
            // the very next line, matching psql's framing.
            pos = advance_to_next_line(bytes, pos)?;
            pos = consume_copy_data(sql, pos, &target, &mut parsed)?;
            continue;
        }
        if let Some((table, cols, rows)) = parse_insert_stmt(stripped)? {
            parsed.saw_tables.insert(table.clone());
            for fields in rows {
                apply_table_row_typed(&mut parsed, &table, &cols, &fields)?;
            }
            continue;
        }
        if let Some((kw, after_first)) = next_word_or_ident(stripped, 0)?
            && !kw.starts_with('"')
        {
            let upper = kw.to_ascii_uppercase();
            if upper == "BEGIN"
                || (upper == "START"
                    && next_word_or_ident(stripped, after_first)?
                        .is_some_and(|(w, _)| is_pg_keyword(w, "TRANSACTION")))
            {
                if in_tx {
                    return Err(StoreError::Corrupt(
                        "nested transaction block is not permitted in keyring dump".to_owned(),
                    ));
                }
                in_tx = true;
                continue;
            }
            if upper == "COMMIT" || upper == "END" {
                if !in_tx {
                    return Err(StoreError::Corrupt(
                        "unexpected COMMIT/END outside transaction in keyring dump".to_owned(),
                    ));
                }
                let mut rest = Vec::new();
                let mut scan = after_first;
                while let Some((w, next)) = next_word_or_ident(stripped, scan)? {
                    if w.starts_with('"') {
                        return Err(StoreError::Corrupt(
                            "invalid COMMIT/END clause in keyring dump".to_owned(),
                        ));
                    }
                    rest.push(w.to_ascii_uppercase());
                    scan = next;
                }
                let tail: Vec<&str> = rest.iter().map(String::as_str).collect();
                let ok = matches!(
                    tail.as_slice(),
                    [] | ["WORK"]
                        | ["TRANSACTION"]
                        | ["AND", "NO", "CHAIN"]
                        | ["WORK", "AND", "NO", "CHAIN"]
                        | ["TRANSACTION", "AND", "NO", "CHAIN"]
                );
                if !ok || skip_ws_and_comments(stripped, scan)? != stripped.len() {
                    return Err(StoreError::Corrupt(
                        "unsupported COMMIT/END syntax in keyring dump".to_owned(),
                    ));
                }
                in_tx = false;
                continue;
            }
            if matches!(
                upper.as_str(),
                "ROLLBACK"
                    | "ABORT"
                    | "SAVEPOINT"
                    | "RELEASE"
                    | "PREPARE"
                    | "DELETE"
                    | "UPDATE"
                    | "TRUNCATE"
                    | "DROP"
            ) {
                return Err(StoreError::Corrupt(
                    "unsupported transaction-control or mutating SQL statement in keyring dump"
                        .to_owned(),
                ));
            }
        }
    }
    if in_tx {
        return Err(StoreError::Corrupt(
            "uncommitted transaction block in keyring dump".to_owned(),
        ));
    }

    // Verify every parsed `epoch_keys` row references a parsed `period_keys` parent.
    for ep in &parsed.epochs {
        if !parsed
            .periods
            .contains_key(&(ep.backend_id.clone(), ep.period_id))
        {
            return Err(StoreError::Corrupt(format!(
                "umbel_keyring.epoch_keys row ({}, {}, {}) references missing umbel_keyring.period_keys parent {}",
                ep.backend_id, ep.schema_name, ep.epoch, ep.period_id
            )));
        }
    }
    Ok(parsed)
}

/// Skip whitespace, `--` line comments, and nested `/* ... */` block comments starting at `start`.
pub(super) fn skip_ws_and_comments(src: &str, start: usize) -> Result<usize, StoreError> {
    let bytes = src.as_bytes();
    let mut i = start;
    loop {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i + 1 < bytes.len() && bytes[i] == b'-' && bytes[i + 1] == b'-' {
            i = skip_line_comment(bytes, i);
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            i = skip_block_comment(bytes, i)?;
            continue;
        }
        return Ok(i);
    }
}

fn strip_leading_ws_and_comments(src: &str) -> Result<&str, StoreError> {
    let start = skip_ws_and_comments(src, 0)?;
    Ok(&src[start..])
}

pub(super) fn skip_block_comment(bytes: &[u8], start: usize) -> Result<usize, StoreError> {
    let mut i = start + 2;
    let mut depth = 1usize;
    while i < bytes.len() && depth > 0 {
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            depth += 1;
            i += 2;
        } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
            depth -= 1;
            i += 2;
        } else {
            i += 1;
        }
    }
    if depth != 0 {
        return Err(StoreError::Corrupt(
            "unterminated SQL block comment (`/*`) in keyring dump".to_owned(),
        ));
    }
    Ok(i)
}

/// If `bytes[start..]` starts a PostgreSQL dollar-quote delimiter `$tag$`, return the end index
/// (past the closing `$`) and the slice of the full delimiter including both `$` bytes.
///
/// Rejects `$` immediately preceded by a PostgreSQL identifier continuation byte (`a$x$` is one
/// identifier, never a dollar quote) and matches PostgreSQL's `dolq_start`/`dolq_cont` rules
/// (including non-ASCII UTF-8 bytes `>= 0x80`).
fn match_dollar_quote_tag(bytes: &[u8], start: usize) -> Option<(usize, &[u8])> {
    if bytes.get(start) != Some(&b'$') {
        return None;
    }
    if start > 0 && is_pg_ident_cont(bytes[start - 1]) {
        return None;
    }
    let mut j = start + 1;
    if j < bytes.len() && bytes[j] == b'$' {
        return Some((j + 1, &bytes[start..=j]));
    }
    if j >= bytes.len() || !is_pg_ident_start(bytes[j]) {
        return None;
    }
    j += 1;
    while j < bytes.len() && is_pg_ident_cont(bytes[j]) && bytes[j] != b'$' {
        j += 1;
    }
    if bytes.get(j) == Some(&b'$') {
        Some((j + 1, &bytes[start..=j]))
    } else {
        None
    }
}

pub(super) fn skip_dollar_quoted(bytes: &[u8], start: usize) -> Result<Option<usize>, StoreError> {
    let Some((after_open, tag)) = match_dollar_quote_tag(bytes, start) else {
        return Ok(None);
    };
    let mut i = after_open;
    while i + tag.len() <= bytes.len() {
        if &bytes[i..i + tag.len()] == tag {
            return Ok(Some(i + tag.len()));
        }
        i += 1;
    }
    Err(StoreError::Corrupt(
        "unterminated dollar-quoted string in keyring dump".to_owned(),
    ))
}

pub(super) fn skip_single_quoted(
    bytes: &[u8],
    start: usize,
    is_escape: bool,
) -> Result<usize, StoreError> {
    let mut i = start + 1;
    while i < bytes.len() {
        if is_escape && bytes[i] == b'\\' {
            if i + 1 >= bytes.len() {
                return Err(StoreError::Corrupt(
                    "dangling escape in SQL string literal in keyring dump".to_owned(),
                ));
            }
            i += 2;
            continue;
        }
        if bytes[i] == b'\'' {
            if bytes.get(i + 1) == Some(&b'\'') {
                i += 2;
                continue;
            }
            return Ok(i + 1);
        }
        i += 1;
    }
    Err(StoreError::Corrupt(
        "unterminated SQL string literal in keyring dump".to_owned(),
    ))
}

pub(super) fn skip_double_quoted(bytes: &[u8], start: usize) -> Result<usize, StoreError> {
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            if bytes.get(i + 1) == Some(&b'"') {
                i += 2;
                continue;
            }
            return Ok(i + 1);
        }
        i += 1;
    }
    Err(StoreError::Corrupt(
        "unterminated quoted SQL identifier in keyring dump".to_owned(),
    ))
}

/// Skip whitespace, comments, and allowlisted `psql` backslash meta-commands (`\restrict` and
/// `\unrestrict` only). All other top-level backslash directives fail closed.
fn skip_between_statements(src: &str, mut i: usize) -> Result<usize, StoreError> {
    let bytes = src.as_bytes();
    loop {
        i = skip_ws_and_comments(src, i)?;
        if bytes.get(i) == Some(&b'\\') {
            let line_start = i;
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            let meta = src[line_start..i].trim();
            if !(meta.starts_with("\\restrict") || meta.starts_with("\\unrestrict")) {
                return Err(StoreError::Corrupt(
                    "unsupported psql meta-command in keyring dump".to_owned(),
                ));
            }
            continue;
        }
        return Ok(i);
    }
}

/// Extract the next complete `;`-terminated SQL statement (excluding the trailing `;`) starting
/// at `from`, returning `Ok(None)` when only whitespace/comments/psql meta-commands remain until EOF.
fn next_sql_statement(sql: &str, from: usize) -> Result<Option<(&str, usize)>, StoreError> {
    let bytes = sql.as_bytes();
    let start = skip_between_statements(sql, from)?;
    if start >= bytes.len() {
        return Ok(None);
    }

    let mut i = start;
    while i < bytes.len() {
        if bytes[i] == b';' {
            return Ok(Some((&sql[start..i], i + 1)));
        }
        i = scan_sql_atom_end(bytes, i)?;
    }

    Err(StoreError::Corrupt(
        "truncated SQL statement in keyring dump: missing `;` terminator".to_owned(),
    ))
}

fn advance_to_next_line(bytes: &[u8], mut pos: usize) -> Result<usize, StoreError> {
    while pos < bytes.len() {
        match bytes[pos] {
            b' ' | b'\t' => pos += 1,
            b'\r' if bytes.get(pos + 1) == Some(&b'\n') => return Ok(pos + 2),
            b'\n' => return Ok(pos + 1),
            b'-' if bytes.get(pos + 1) == Some(&b'-') => {
                pos = skip_line_comment(bytes, pos);
                if bytes.get(pos) == Some(&b'\r') && bytes.get(pos + 1) == Some(&b'\n') {
                    return Ok(pos + 2);
                }
                if bytes.get(pos) == Some(&b'\n') {
                    return Ok(pos + 1);
                }
                if pos < bytes.len() {
                    return Err(StoreError::Corrupt(
                        "unexpected bare CR after comment on COPY ... FROM stdin line".to_owned(),
                    ));
                }
                break;
            }
            _ => {
                return Err(StoreError::Corrupt(
                    "unexpected trailing SQL on COPY ... FROM stdin line".to_owned(),
                ));
            }
        }
    }
    Err(StoreError::Corrupt(
        "truncated COPY block in keyring dump: missing data lines and `\\.` terminator".to_owned(),
    ))
}

fn consume_copy_data(
    sql: &str,
    mut pos: usize,
    target: &CopyTarget,
    parsed: &mut ParsedKeyringDump,
) -> Result<usize, StoreError> {
    let bytes = sql.as_bytes();
    while pos < bytes.len() {
        let line_start = pos;
        let mut line_end = pos;
        while line_end < bytes.len() && bytes[line_end] != b'\n' {
            line_end += 1;
        }
        let next_pos = if line_end < bytes.len() {
            line_end + 1
        } else {
            line_end
        };
        let raw_line = &sql[line_start..line_end];
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line == r"\." {
            return Ok(next_pos);
        }
        if let CopyTarget::Keyring { table, cols } = target {
            let fields: Vec<Option<String>> = line
                .split('\t')
                .map(unescape_copy_field)
                .collect::<Result<_, _>>()?;
            apply_table_row(parsed, table, cols, &fields)?;
        }
        pos = next_pos;
    }
    Err(StoreError::Corrupt(
        "truncated COPY block in keyring dump: missing `\\.` terminator".to_owned(),
    ))
}

/// Read the next SQL keyword or unquoted/quoted identifier token starting at `pos` (after skipping
/// whitespace and comments). Returns `(token_slice, next_pos)`.
pub(super) fn next_word_or_ident(
    src: &str,
    from: usize,
) -> Result<Option<(&str, usize)>, StoreError> {
    let i = skip_ws_and_comments(src, from)?;
    let bytes = src.as_bytes();
    if i >= bytes.len() {
        return Ok(None);
    }
    if bytes[i] == b'"' {
        let end = skip_double_quoted(bytes, i)?;
        return Ok(Some((&src[i..end], end)));
    }
    if is_pg_ident_start(bytes[i]) || bytes[i].is_ascii_digit() {
        let mut end = i + 1;
        while end < bytes.len() && is_pg_ident_cont(bytes[end]) {
            end += 1;
        }
        return Ok(Some((&src[i..end], end)));
    }
    Ok(None)
}

/// One component of a SQL qualified identifier, retaining whether it was double-quoted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct IdentPart {
    pub(super) name: String,
    pub(super) quoted: bool,
}

/// Read a possibly schema-qualified identifier while preserving per-component quotedness.
pub(super) fn read_qualified_ident_parts(
    src: &str,
    from: usize,
) -> Result<Option<(Vec<IdentPart>, usize)>, StoreError> {
    let Some((first, mut pos)) = next_word_or_ident(src, from)? else {
        return Ok(None);
    };
    let mut parts = vec![IdentPart {
        name: normalize_ident(first),
        quoted: first.starts_with('"'),
    }];
    loop {
        let next_i = skip_ws_and_comments(src, pos)?;
        if src.as_bytes().get(next_i) != Some(&b'.') {
            break;
        }
        let Some((seg, after_seg)) = next_word_or_ident(src, next_i + 1)? else {
            return Err(StoreError::Corrupt(
                "malformed qualified identifier in keyring dump".to_owned(),
            ));
        };
        parts.push(IdentPart {
            name: normalize_ident(seg),
            quoted: seg.starts_with('"'),
        });
        pos = after_seg;
    }
    Ok(Some((parts, pos)))
}

/// Read a possibly schema-qualified identifier (`umbel_keyring.state`, `"umbel_keyring"."state"`,
/// etc.) starting at `from`, preserving quoted identifier boundaries as distinct components.
pub(super) fn read_qualified_ident(
    src: &str,
    from: usize,
) -> Result<Option<(Vec<String>, usize)>, StoreError> {
    let Some((parts, pos)) = read_qualified_ident_parts(src, from)? else {
        return Ok(None);
    };
    Ok(Some((parts.into_iter().map(|p| p.name).collect(), pos)))
}

/// Read an optional parenthesized column list `(col1, "col2", ...)` starting at `from`.
pub(super) fn read_optional_column_list(
    src: &str,
    from: usize,
) -> Result<(Option<Vec<String>>, usize), StoreError> {
    let i = skip_ws_and_comments(src, from)?;
    let bytes = src.as_bytes();
    if bytes.get(i) != Some(&b'(') {
        return Ok((None, i));
    }
    let mut pos = i + 1;
    let mut cols = Vec::new();
    loop {
        let Some((col, after_col)) = next_word_or_ident(src, pos)? else {
            return Err(StoreError::Corrupt(
                "malformed column list in keyring dump".to_owned(),
            ));
        };
        cols.push(normalize_ident(col));
        let next_i = skip_ws_and_comments(src, after_col)?;
        match bytes.get(next_i) {
            Some(b',') => pos = next_i + 1,
            Some(b')') => return Ok((Some(cols), next_i + 1)),
            _ => {
                return Err(StoreError::Corrupt(
                    "malformed column list in keyring dump: expected `,` or `)`".to_owned(),
                ));
            }
        }
    }
}

fn parse_create_table_header(stmt: &str) -> Result<Option<String>, StoreError> {
    let Some((w1, pos)) = next_word_or_ident(stmt, 0)? else {
        return Ok(None);
    };
    if !w1.eq_ignore_ascii_case("CREATE") {
        return Ok(None);
    }
    let Some((w2, mut pos)) = next_word_or_ident(stmt, pos)? else {
        return Ok(None);
    };
    if !w2.eq_ignore_ascii_case("TABLE") {
        return Ok(None);
    }
    if let Some((maybe_if, after_if)) = next_word_or_ident(stmt, pos)?
        && maybe_if.eq_ignore_ascii_case("IF")
        && let Some((w_not, after_not)) = next_word_or_ident(stmt, after_if)?
        && w_not.eq_ignore_ascii_case("NOT")
        && let Some((w_exists, after_exists)) = next_word_or_ident(stmt, after_not)?
        && w_exists.eq_ignore_ascii_case("EXISTS")
    {
        pos = after_exists;
    }
    let Some((table_raw, _)) = read_qualified_ident(stmt, pos)? else {
        return Ok(None);
    };
    if table_raw.len() == 1 && KEYRING_TABLES.contains(&table_raw[0].as_str()) {
        return Err(StoreError::Corrupt(
            "unqualified CREATE TABLE targeting keyring table name in keyring dump".to_owned(),
        ));
    }
    Ok(match_keyring_table(&table_raw))
}

fn parse_any_copy_header(stmt: &str) -> Result<Option<CopyTarget>, StoreError> {
    let Some((w1, pos)) = next_word_or_ident(stmt, 0)? else {
        return Ok(None);
    };
    if !w1.eq_ignore_ascii_case("COPY") {
        return Ok(None);
    }
    let Some((table_raw, pos)) = read_qualified_ident(stmt, pos)? else {
        return Ok(None);
    };
    let (explicit_cols, pos) = read_optional_column_list(stmt, pos)?;
    let Some((w_from, pos)) = next_word_or_ident(stmt, pos)? else {
        return Ok(None);
    };
    if !w_from.eq_ignore_ascii_case("FROM") {
        return Ok(None);
    }
    let Some((w_src, pos)) = next_word_or_ident(stmt, pos)? else {
        return Ok(None);
    };
    if !w_src.eq_ignore_ascii_case("stdin") {
        return Ok(None);
    }
    let tail = skip_ws_and_comments(stmt, pos)?;
    if tail < stmt.len() {
        return Err(StoreError::Corrupt(
            "unexpected options or tokens after COPY ... FROM stdin in keyring dump".to_owned(),
        ));
    }
    if table_raw.len() == 1 && KEYRING_TABLES.contains(&table_raw[0].as_str()) {
        return Err(StoreError::Corrupt(
            "unqualified COPY targeting keyring table name in keyring dump".to_owned(),
        ));
    }
    let Some(table) = match_keyring_table(&table_raw) else {
        return Ok(Some(CopyTarget::Ignored));
    };
    let cols = match explicit_cols {
        Some(c) => {
            validate_schema_columns(&table, &c)?;
            c
        }
        None => schema_columns(&table)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown schema columns for `{table}`")))?,
    };
    Ok(Some(CopyTarget::Keyring { table, cols }))
}

/// Parsed SQL `INSERT VALUES` field: `(value, optional_type_cast_parts, quoted)`.
#[derive(Debug, Clone)]
struct SqlValueField {
    value: Option<String>,
    cast: Option<Vec<IdentPart>>,
    quoted: bool,
}

type ParsedInsertStmt = (String, Vec<String>, Vec<Vec<SqlValueField>>);

fn parse_insert_stmt(stmt: &str) -> Result<Option<ParsedInsertStmt>, StoreError> {
    let Some((w1, pos)) = next_word_or_ident(stmt, 0)? else {
        return Ok(None);
    };
    if !w1.eq_ignore_ascii_case("INSERT") {
        return Ok(None);
    }
    let Some((w2, pos)) = next_word_or_ident(stmt, pos)? else {
        return Ok(None);
    };
    if !w2.eq_ignore_ascii_case("INTO") {
        return Ok(None);
    }
    let Some((table_raw, pos)) = read_qualified_ident(stmt, pos)? else {
        return Ok(None);
    };
    if table_raw.len() == 1 && KEYRING_TABLES.contains(&table_raw[0].as_str()) {
        return Err(StoreError::Corrupt(
            "unqualified INSERT targeting keyring table name in keyring dump".to_owned(),
        ));
    }
    let Some(table) = match_keyring_table(&table_raw) else {
        return Ok(None);
    };
    let (explicit_cols, pos) = read_optional_column_list(stmt, pos)?;
    let Some((w_values, after_values)) = next_word_or_ident(stmt, pos)? else {
        return Err(StoreError::Corrupt(format!(
            "truncated or malformed INSERT statement for umbel_keyring.{table}"
        )));
    };
    if !w_values.eq_ignore_ascii_case("VALUES") {
        return Err(StoreError::Corrupt(format!(
            "unsupported INSERT form for umbel_keyring.{table} (expected VALUES)"
        )));
    }
    let cols = match explicit_cols {
        Some(c) => {
            validate_schema_columns(&table, &c)?;
            c
        }
        None => schema_columns(&table)
            .ok_or_else(|| StoreError::Corrupt(format!("unknown schema columns for `{table}`")))?,
    };
    let tuples = split_sql_value_tuples(&stmt[after_values..])?;
    let mut rows = Vec::with_capacity(tuples.len());
    for inner in tuples {
        rows.push(parse_sql_values_tuple(inner)?);
    }
    Ok(Some((table, cols, rows)))
}

fn split_sql_value_tuples(src: &str) -> Result<Vec<&str>, StoreError> {
    let bytes = src.as_bytes();
    let mut i = 0usize;
    let mut tuples = Vec::new();
    loop {
        i = skip_ws_and_comments(src, i)?;
        if i >= bytes.len() {
            break;
        }
        if bytes[i] != b'(' {
            return Err(StoreError::Corrupt(
                "malformed INSERT VALUES tuple in keyring dump: expected `(`".to_owned(),
            ));
        }
        i += 1;
        let start = i;
        let mut depth = 1usize;
        while i < bytes.len() && depth > 0 {
            match bytes[i] {
                b'(' => {
                    depth += 1;
                    i += 1;
                }
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        tuples.push(&src[start..i]);
                    }
                    i += 1;
                }
                _ => i = scan_sql_atom_end(bytes, i)?,
            }
        }
        if depth != 0 {
            return Err(StoreError::Corrupt(
                "unterminated INSERT VALUES tuple in keyring dump".to_owned(),
            ));
        }
        i = skip_ws_and_comments(src, i)?;
        if i < bytes.len() {
            if bytes[i] != b',' {
                return Err(StoreError::Corrupt(
                    "unexpected trailing tokens after INSERT VALUES tuple".to_owned(),
                ));
            }
            i += 1;
            let after_comma = skip_ws_and_comments(src, i)?;
            if after_comma >= bytes.len() {
                return Err(StoreError::Corrupt(
                    "dangling comma in INSERT VALUES list".to_owned(),
                ));
            }
            i = after_comma;
        }
    }
    if tuples.is_empty() {
        return Err(StoreError::Corrupt(
            "empty INSERT VALUES list in keyring dump".to_owned(),
        ));
    }
    Ok(tuples)
}

fn unescape_copy_field(raw: &str) -> Result<Option<String>, StoreError> {
    if raw == r"\N" {
        return Ok(None);
    }
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('\\') => out.push('\\'),
                Some('t') => out.push('\t'),
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('b') => out.push('\x08'),
                Some('f') => out.push('\x0c'),
                Some('v') => out.push('\x0b'),
                Some(_) => {
                    return Err(StoreError::Corrupt(
                        "unsupported escape sequence in COPY field".to_owned(),
                    ));
                }
                None => {
                    return Err(StoreError::Corrupt(
                        "dangling backslash in COPY field".to_owned(),
                    ));
                }
            }
        } else {
            out.push(c);
        }
    }
    Ok(Some(out))
}

/// Parse an optional PostgreSQL `::<type>` cast after a SQL literal, preserving identifier
/// component boundaries and quotedness (so `"bigint"` never aliases `bigint` and
/// `"pg_catalog.text"` never aliases `pg_catalog.text`).
fn parse_optional_cast_then_delimiter(
    tuple: &str,
    from: usize,
) -> Result<(Option<Vec<IdentPart>>, usize), StoreError> {
    let bytes = tuple.as_bytes();
    let i = skip_ws_and_comments(tuple, from)?;
    if i >= bytes.len() || bytes[i] == b',' {
        return Ok((None, i));
    }
    if bytes.get(i) != Some(&b':') || bytes.get(i + 1) != Some(&b':') {
        return Err(StoreError::Corrupt(
            "unexpected trailing token after INSERT value literal (expected `,`, `)`, or `::type`)"
                .to_owned(),
        ));
    }
    let after_colons = skip_ws_and_comments(tuple, i + 2)?;
    let Some((mut cast_parts, mut pos)) = read_qualified_ident_parts(tuple, after_colons)? else {
        return Err(StoreError::Corrupt(
            "malformed type cast after `::` in INSERT value".to_owned(),
        ));
    };
    if cast_parts.len() > 2 {
        return Err(StoreError::Corrupt(
            "unsupported multi-part identifier qualification in keyring dump".to_owned(),
        ));
    }
    if cast_parts.len() == 1 && !cast_parts[0].quoted && cast_parts[0].name == "character" {
        let next_i = skip_ws_and_comments(tuple, pos)?;
        if let Some((w2, after_w2)) = next_word_or_ident(tuple, next_i)?
            && is_pg_keyword(w2, "varying")
        {
            cast_parts[0].name = "character varying".to_owned();
            pos = after_w2;
        }
    }
    let end_i = skip_ws_and_comments(tuple, pos)?;
    if end_i < bytes.len() && bytes[end_i] != b',' {
        return Err(StoreError::Corrupt(
            "unexpected trailing tokens after SQL type cast in INSERT value".to_owned(),
        ));
    }
    Ok((Some(cast_parts), end_i))
}

fn parse_sql_values_tuple(tuple: &str) -> Result<Vec<SqlValueField>, StoreError> {
    let mut out = Vec::new();
    let bytes = tuple.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        i = skip_ws_and_comments(tuple, i)?;
        if i >= bytes.len() {
            break;
        }
        let field = if bytes[i] == b'\''
            || ((bytes[i] == b'E' || bytes[i] == b'e') && bytes.get(i + 1) == Some(&b'\''))
        {
            let is_escape = bytes[i] == b'E' || bytes[i] == b'e';
            if is_escape {
                i += 1;
            }
            i += 1;
            let mut s = String::new();
            let mut closed = false;
            while i < bytes.len() {
                if bytes[i] == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        s.push('\'');
                        i += 2;
                        continue;
                    }
                    i += 1;
                    closed = true;
                    break;
                }
                if is_escape && bytes[i] == b'\\' {
                    i += 1;
                    let next_ch = tuple[i..].chars().next().ok_or_else(|| {
                        StoreError::Corrupt("dangling escape in INSERT".to_owned())
                    })?;
                    let escaped = match next_ch {
                        '\\' => '\\',
                        '\'' => '\'',
                        'n' => '\n',
                        'r' => '\r',
                        't' => '\t',
                        'b' => '\x08',
                        'f' => '\x0c',
                        _ => {
                            return Err(StoreError::Corrupt(
                                "unsupported escape sequence in INSERT string literal".to_owned(),
                            ));
                        }
                    };
                    s.push(escaped);
                    i += next_ch.len_utf8();
                    continue;
                }
                let ch = tuple[i..].chars().next().ok_or_else(|| {
                    StoreError::Corrupt("invalid UTF-8 in INSERT string".to_owned())
                })?;
                s.push(ch);
                i += ch.len_utf8();
            }
            if !closed {
                return Err(StoreError::Corrupt(
                    "unterminated string literal in INSERT".to_owned(),
                ));
            }
            let (cast, next_pos) = parse_optional_cast_then_delimiter(tuple, i)?;
            i = next_pos;
            SqlValueField {
                value: Some(s),
                cast,
                quoted: true,
            }
        } else if bytes[i] == b'$'
            && let Some((after_open, tag)) = match_dollar_quote_tag(bytes, i)
        {
            let mut end_idx = None;
            let mut scan = after_open;
            while scan + tag.len() <= bytes.len() {
                if &bytes[scan..scan + tag.len()] == tag {
                    end_idx = Some(scan);
                    break;
                }
                scan += 1;
            }
            let close = end_idx.ok_or_else(|| {
                StoreError::Corrupt("unterminated dollar-quoted literal in INSERT".to_owned())
            })?;
            let val_str = tuple[after_open..close].to_owned();
            let (cast, next_pos) = parse_optional_cast_then_delimiter(tuple, close + tag.len())?;
            i = next_pos;
            SqlValueField {
                value: Some(val_str),
                cast,
                quoted: true,
            }
        } else {
            let start = i;
            if bytes[i] == b'-' || bytes[i] == b'+' {
                i += 1;
            }
            while i < bytes.len() && is_pg_ident_cont(bytes[i]) {
                i += 1;
            }
            let token = &tuple[start..i];
            if token.is_empty() {
                return Err(StoreError::Corrupt(
                    "unexpected token in INSERT VALUES tuple".to_owned(),
                ));
            }
            let (cast, next_pos) = parse_optional_cast_then_delimiter(tuple, i)?;
            i = next_pos;
            if token.eq_ignore_ascii_case("NULL") {
                SqlValueField {
                    value: None,
                    cast,
                    quoted: false,
                }
            } else if is_sql_integer_literal(token) {
                SqlValueField {
                    value: Some(token.to_owned()),
                    cast,
                    quoted: false,
                }
            } else {
                return Err(StoreError::Corrupt(
                    "unquoted identifier is not a valid SQL literal in INSERT VALUES".to_owned(),
                ));
            }
        };
        out.push(field);
        if i < bytes.len() && bytes[i] == b',' {
            i += 1;
            let after_comma = skip_ws_and_comments(tuple, i)?;
            if after_comma >= bytes.len() {
                return Err(StoreError::Corrupt(
                    "dangling comma inside INSERT VALUES tuple".to_owned(),
                ));
            }
        }
    }
    Ok(out)
}

pub(super) fn is_sql_integer_literal(token: &str) -> bool {
    let digits = token
        .strip_prefix('+')
        .or_else(|| token.strip_prefix('-'))
        .unwrap_or(token);
    !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())
}

fn is_text_or_bytea_column(col: &str) -> bool {
    matches!(
        col,
        "wrapped_key"
            | "root_key_handle"
            | "backend_id"
            | "schema_name"
            | "key_handle"
            | "state"
            | "name"
            | "kind"
            | "state_system_identifier"
            | "state_database"
            | "state_endpoint"
            | "fence_nonce"
            | "move_id"
    )
}

fn validate_cast_for_column(
    table: &str,
    col: &str,
    cast_parts: &[IdentPart],
    value: Option<&str>,
) -> Result<(), StoreError> {
    let Some(norm) = canonicalize_pg_scalar_type(cast_parts) else {
        return Err(StoreError::Corrupt(format!(
            "incompatible SQL cast for umbel_keyring.{table}.{col}"
        )));
    };
    let ok = match (table, col) {
        (
            _,
            "id" | "updated_at" | "created_at" | "root_created_at" | "last_verified_at"
            | "destroyed_at" | "switched_at" | "retired_at" | "generation" | "period_id" | "epoch"
            | "version" | "state_timeline_id" | "fence_seq" | "bound_at" | "revision",
        ) => matches!(norm, "smallint" | "integer" | "bigint"),
        (_, "wrapped_key") => norm == "bytea",
        (
            _,
            "root_key_handle"
            | "backend_id"
            | "schema_name"
            | "key_handle"
            | "state"
            | "name"
            | "kind"
            | "state_system_identifier"
            | "state_database"
            | "state_endpoint"
            | "fence_nonce"
            | "move_id",
        ) => matches!(norm, "text" | "varchar"),
        _ => false,
    };
    if !ok {
        return Err(StoreError::Corrupt(format!(
            "incompatible SQL cast for umbel_keyring.{table}.{col}"
        )));
    }
    // Validate the literal against the explicit cast's own type and range before applying
    // destination-column checks (e.g. a millisecond timestamp cast to `smallint` must fail).
    if let Some(raw) = value {
        let range_ok = match norm {
            "smallint" => raw.parse::<i16>().is_ok(),
            "integer" => raw.parse::<i32>().is_ok(),
            "bigint" => raw.parse::<i64>().is_ok(),
            "bytea" => decode_pg_bytea(raw).is_ok(),
            _ => true,
        };
        if !range_ok {
            return Err(StoreError::Corrupt(format!(
                "literal out of range for cast on umbel_keyring.{table}.{col}"
            )));
        }
    }
    Ok(())
}

fn apply_table_row_typed(
    parsed: &mut ParsedKeyringDump,
    table: &str,
    cols: &[String],
    fields: &[SqlValueField],
) -> Result<(), StoreError> {
    validate_schema_columns(table, cols)?;
    if cols.len() != fields.len() {
        return Err(StoreError::Corrupt(format!(
            "column count mismatch in umbel_keyring.{table} dump row ({} vs {})",
            cols.len(),
            fields.len()
        )));
    }
    for (col, field) in cols.iter().zip(fields.iter()) {
        if field.value.is_some() && !field.quoted && is_text_or_bytea_column(col) {
            return Err(StoreError::Corrupt(format!(
                "unquoted non-NULL literal is not valid for text/bytea column umbel_keyring.{table}.{col}"
            )));
        }
        if let Some(cast) = &field.cast {
            validate_cast_for_column(table, col, cast, field.value.as_deref())?;
        }
    }
    let plain: Vec<Option<String>> = fields.iter().map(|f| f.value.clone()).collect();
    apply_table_row(parsed, table, cols, &plain)
}

fn decode_pg_bytea(raw: &str) -> Result<Vec<u8>, StoreError> {
    let hex = raw.strip_prefix(r"\x").ok_or_else(|| {
        StoreError::Corrupt(
            "expected hex-encoded PostgreSQL bytea (`\\x...`) in keyring dump".to_owned(),
        )
    })?;
    if !hex.len().is_multiple_of(2) {
        return Err(StoreError::Corrupt(
            "odd-length hex bytea in keyring dump".to_owned(),
        ));
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for &[hi_b, lo_b] in bytes.as_chunks::<2>().0 {
        let hi = hex_nibble(hi_b)?;
        let lo = hex_nibble(lo_b)?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8, StoreError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(StoreError::Corrupt(
            "invalid hex digit in keyring dump bytea".to_owned(),
        )),
    }
}
