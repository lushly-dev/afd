//! `store_read`'s `query` (phase 6 specification, 10.5, "Queries pushed to SQLite"): `list(table, params)` filtered
//! in SQLite, so only the rows it matches cross IPC. The host decides a row only where SQLite computes a field's string
//! form exactly as JavaScript's `String()` does; every other row is a **candidate**, which the adapter's `queryRows`
//! decides. The result is then exactly `queryRows`', as the adapter's differential test proves.
use rusqlite::{Connection, params_from_iter, types::Value as Sql};
use serde::Deserialize;
use serde_json::{Value, json};

/// `{ table, filters, limit?, offset? }`: each filter `[key, String(value)]`, and `limit` and `offset` only when the
/// adapter may page here (no `sort`, each a safe integer, 0 or more; an `offset` alone has no upper bound).
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Query {
    pub table: String,
    #[serde(default)]
    pub filters: Vec<(String, String)>,
    pub limit: Option<u64>,
    pub offset: Option<u64>,
}

/// JavaScript's largest safe integer: beyond it `JSON.parse` rounds and SQLite does not.
const SAFE: i64 = 9_007_199_254_740_991;

/// One key's bitmask verdict on a row: 0 match, 2 candidate, 4 no match. `?{p}` is the key's JSON path and `?{v}`
/// the value's string form. Bitwise-ORing all keys combines them in one pass without repeating any expression: bit 2
/// (`>= 4`) means some key did not match, `2` means no key failed and at least one is a candidate, and `0` means every
/// key matched. A field SQLite can stringify as JavaScript does (`text`, an `integer` within ±(2^53 − 1), `true`,
/// `false`, `null`, a missing key read as `'undefined'`) decides; `real`, `object`, `array` and an integer beyond the
/// safe range are candidates.
fn verdict_mask(p: usize, v: usize) -> String {
    format!(
        "CASE json_type(value, ?{p}) \
         WHEN 'text' THEN CASE WHEN (value ->> ?{p}) = ?{v} THEN 0 ELSE 4 END \
         WHEN 'integer' THEN CASE WHEN typeof(value ->> ?{p}) = 'integer' AND (value ->> ?{p}) BETWEEN -{SAFE} AND {SAFE} \
              THEN CASE WHEN CAST(value ->> ?{p} AS TEXT) = ?{v} THEN 0 ELSE 4 END ELSE 2 END \
         WHEN 'true' THEN CASE WHEN ?{v} = 'true' THEN 0 ELSE 4 END \
         WHEN 'false' THEN CASE WHEN ?{v} = 'false' THEN 0 ELSE 4 END \
         WHEN 'null' THEN CASE WHEN ?{v} = 'null' THEN 0 ELSE 4 END \
         WHEN 'real' THEN 2 WHEN 'object' THEN 2 WHEN 'array' THEN 2 \
         ELSE CASE WHEN ?{v} = 'undefined' THEN 0 ELSE 4 END END"
    )
}

/// Single-pass filtered query returning `(mask, value)` in ID order: `0` match, `2` candidate, `>= 4` no match.
/// Evaluated directly on `records` with no nested subqueries, so SQLite's query flattener never duplicates
/// `json_valid`, `json_type` or key lookups. A row is always a candidate when its text holds the escape `\u0000`
/// anywhere (JSON1 compares an object's keys only up to a NUL, so `$."a"` can find a member named `"a\u0000b"`), when
/// JSON1 cannot read it at all (`json_valid` answers 0 past its depth limit, where every other JSON function raises an
/// error, so no key is looked up in it), or when its value is not an object (`row[key]` on an array or a scalar is
/// JavaScript's to read). A lone surrogate's escape needs no rule: JSON1 decodes it to bytes no well-formed value's
/// UTF-8 can equal, so SQLite and JavaScript both find no match.
fn filtered_sql(filters: usize) -> String {
    let masks: Vec<String> = (0..filters)
        .map(|index| format!("({})", verdict_mask(2 + 2 * index, 3 + 2 * index)))
        .collect();
    format!(
        "SELECT CASE \
           WHEN instr(value, '\\u0000') > 0 THEN 2 \
           WHEN NOT json_valid(value) THEN 2 \
           WHEN json_type(value) IS NOT 'object' THEN 2 \
           ELSE {} END, value \
         FROM records WHERE tbl = ?1 ORDER BY id",
        masks.join(" | ")
    )
}

/// The bound parameters: the table, then each filter's path (`$.` and the key as a JSON string, so a quote, a
/// backslash or a control character cannot change the path) and value.
fn parameters(query: &Query) -> Vec<Sql> {
    let mut bound = vec![Sql::Text(query.table.clone())];
    for (key, value) in &query.filters {
        let path = format!(
            "$.{}",
            serde_json::to_string(key).expect("a string serialises")
        );
        bound.push(Sql::Text(path));
        bound.push(Sql::Text(value.clone()));
    }
    bound
}

/// Direct path when there are no filters: every row of `table` matches (`complete: true`), with no JSON parsing and
/// no candidate scan. Unpaged reads use one query; paged reads count directly and page in SQLite.
fn run_unfiltered(connection: &Connection, query: &Query) -> rusqlite::Result<Value> {
    let offset = query.offset.unwrap_or(0);
    if query.limit.is_none() && offset == 0 {
        let mut statement =
            connection.prepare_cached("SELECT value FROM records WHERE tbl = ?1 ORDER BY id")?;
        let rows = statement
            .query_map([&query.table], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let total = rows.len();
        return Ok(json!({ "rows": rows, "total": total, "complete": true }));
    }
    let total: i64 = connection
        .prepare_cached("SELECT count(*) FROM records WHERE tbl = ?1")?
        .query_row([&query.table], |row| row.get(0))?;
    if query.limit == Some(0) || offset >= u64::try_from(total).unwrap_or(0) {
        return Ok(json!({ "rows": Vec::<String>::new(), "total": total, "complete": true }));
    }
    let limit = query
        .limit
        .map_or(-1, |limit| i64::try_from(limit).unwrap_or(i64::MAX));
    let offset = i64::try_from(offset).unwrap_or(i64::MAX);
    let mut statement = connection.prepare_cached(
        "SELECT value FROM records WHERE tbl = ?1 ORDER BY id LIMIT ?2 OFFSET ?3",
    )?;
    let rows = statement
        .query_map((&query.table, limit, offset), |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({ "rows": rows, "total": total, "complete": true }))
}

/// Answers `{ rows, total, complete }`, each row its value's JSON text, in ID order (`SqliteAdapter`'s, its deviation
/// 2). With no candidate and the paging the adapter sent, pages and counts in one pass, `complete: true`; with a
/// candidate, returns every match and candidate, unpaged, `complete: false`, for `queryRows` to filter, sort and page.
pub fn run(connection: &Connection, query: &Query) -> rusqlite::Result<Value> {
    if query.filters.is_empty() {
        return run_unfiltered(connection, query);
    }
    let sql = filtered_sql(query.filters.len());
    let bound = parameters(query);
    let offset = query.offset.unwrap_or(0);
    let limit = query.limit;

    let mut statement = connection.prepare_cached(&sql)?;
    let mut rows = Vec::new();
    let mut total: u64 = 0;
    let mut has_candidate = false;
    let mut dropped_for_paging = false;

    {
        let mut cursor = statement.query(params_from_iter(bound.iter()))?;
        while let Some(row) = cursor.next()? {
            let mask: i64 = row.get(0)?;
            if mask >= 4 {
                continue;
            }
            if mask == 2 {
                has_candidate = true;
                if dropped_for_paging {
                    break;
                }
                rows.push(row.get::<_, String>(1)?);
                continue;
            }
            // mask == 0 (definite match)
            if has_candidate {
                rows.push(row.get::<_, String>(1)?);
            } else {
                let in_page = total >= offset && limit.is_none_or(|max| (rows.len() as u64) < max);
                total += 1;
                if in_page {
                    rows.push(row.get::<_, String>(1)?);
                } else {
                    dropped_for_paging = true;
                }
            }
        }
    }

    if has_candidate {
        if dropped_for_paging {
            rows.clear();
            let mut cursor = statement.query(params_from_iter(bound.iter()))?;
            while let Some(row) = cursor.next()? {
                let mask: i64 = row.get(0)?;
                if mask < 4 {
                    rows.push(row.get::<_, String>(1)?);
                }
            }
        }
        let total = rows.len();
        return Ok(json!({ "rows": rows, "total": total, "complete": false }));
    }

    Ok(json!({ "rows": rows, "total": total, "complete": true }))
}

#[cfg(test)]
mod tests {
    use super::{Query, run};
    use rusqlite::{Connection, params};
    use serde_json::{Value, json};

    /// Runs `store_query::run` while tracing every SQL statement SQLite executes on `connection`.
    fn trace_query(connection: &Connection, query: &Query) -> (Value, Vec<String>) {
        struct ClearTrace(*mut rusqlite::ffi::sqlite3);
        impl Drop for ClearTrace {
            fn drop(&mut self) {
                unsafe {
                    rusqlite::ffi::sqlite3_trace_v2(self.0, 0, None, std::ptr::null_mut());
                }
            }
        }
        unsafe extern "C" fn on_stmt(
            mask: std::ffi::c_uint,
            ctx: *mut std::ffi::c_void,
            _stmt: *mut std::ffi::c_void,
            sql_ptr: *mut std::ffi::c_void,
        ) -> std::ffi::c_int {
            if mask == rusqlite::ffi::SQLITE_TRACE_STMT && !ctx.is_null() {
                let log = unsafe { &mut *(ctx.cast::<Vec<String>>()) };
                let sql = if sql_ptr.is_null() {
                    String::new()
                } else {
                    unsafe { std::ffi::CStr::from_ptr(sql_ptr.cast::<std::ffi::c_char>()) }
                        .to_string_lossy()
                        .into_owned()
                };
                log.push(sql);
            }
            0
        }
        // `statements` is declared before `_clear`, so `_clear` unregisters the callback before `statements` drops.
        let mut statements: Vec<String> = Vec::new();
        let handle = unsafe { connection.handle() };
        let _clear = ClearTrace(handle);
        unsafe {
            rusqlite::ffi::sqlite3_trace_v2(
                handle,
                rusqlite::ffi::SQLITE_TRACE_STMT,
                Some(on_stmt),
                (&raw mut statements).cast::<std::ffi::c_void>(),
            );
        }
        let answer = run(connection, query).unwrap();
        drop(_clear);
        (answer, statements)
    }

    #[test]
    fn p6_d8_query_uses_one_pass_and_direct_unfiltered_queries() {
        let connection = Connection::open_in_memory().unwrap();
        connection
            .execute_batch(
                "CREATE TABLE records (
                    tbl TEXT NOT NULL,
                    id TEXT NOT NULL,
                    value TEXT NOT NULL,
                    PRIMARY KEY (tbl, id)
                ) WITHOUT ROWID;",
            )
            .unwrap();
        let rows = [
            ("1", r#"{"id":"1","type":"a","prio":1}"#),
            ("2", r#"{"id":"2","type":"b","prio":1.5}"#),
            ("3", r#"{"id":"3","type":"a","prio":1}"#),
            ("4", r#"{"id":"4","type":"a","prio":2}"#),
        ];
        for (id, value) in rows {
            connection
                .execute(
                    "INSERT INTO records (tbl, id, value) VALUES (?1, ?2, ?3)",
                    params!["t", id, value],
                )
                .unwrap();
        }
        // Filtered paged without candidates: one SQL statement (not EXISTS + count + LIMIT/OFFSET).
        // Row 2 has prio=1.5 (candidate on prio) but type="b" (no match on type), so no-match must beat candidate
        // in either filter order and keep `complete: true`.
        let (paged, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("type".into(), "a".into()), ("prio".into(), "1".into())],
                limit: Some(1),
                offset: Some(1),
            },
        );
        assert_eq!(stmts.len(), 1, "expected single pass, ran: {stmts:?}");
        assert_eq!(
            paged,
            json!({ "rows": [rows[2].1], "total": 2, "complete": true })
        );
        // Reversed filter order: candidate key first, failing key second still excludes row 2 in one pass.
        let (reversed, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("prio".into(), "1".into()), ("type".into(), "a".into())],
                limit: None,
                offset: None,
            },
        );
        assert_eq!(stmts.len(), 1, "expected single pass, ran: {stmts:?}");
        assert_eq!(
            reversed,
            json!({ "rows": [rows[0].1, rows[2].1], "total": 2, "complete": true })
        );
        // Filtered limit=0 and offset past total: still one pass, empty rows, exact total.
        let (zero_limit, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("type".into(), "a".into())],
                limit: Some(0),
                offset: None,
            },
        );
        assert_eq!(stmts.len(), 1, "expected single pass, ran: {stmts:?}");
        assert_eq!(
            zero_limit,
            json!({ "rows": [], "total": 3, "complete": true })
        );
        let (past_end, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("type".into(), "a".into())],
                limit: Some(5),
                offset: Some(10),
            },
        );
        assert_eq!(stmts.len(), 1, "expected single pass, ran: {stmts:?}");
        assert_eq!(
            past_end,
            json!({ "rows": [], "total": 3, "complete": true })
        );

        // Unfiltered unpaged: one direct SQL statement with no JSON parsing or EXISTS scan.
        let (all, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![],
                limit: None,
                offset: None,
            },
        );
        assert_eq!(stmts.len(), 1, "expected one direct query, ran: {stmts:?}");
        assert!(
            !stmts[0].contains("json_") && !stmts[0].contains("EXISTS"),
            "expected direct query without JSON/EXISTS: {}",
            stmts[0]
        );
        assert_eq!(all["total"], 4);
        assert_eq!(all["complete"], true);

        // Unfiltered paged: direct count + LIMIT/OFFSET (2 queries, no EXISTS or JSON).
        let (unfiltered_paged, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![],
                limit: Some(2),
                offset: Some(1),
            },
        );
        assert_eq!(
            stmts.len(),
            2,
            "expected count + paged query, ran: {stmts:?}"
        );
        for sql in &stmts {
            assert!(
                !sql.contains("json_") && !sql.contains("EXISTS"),
                "expected direct query without JSON/EXISTS: {sql}"
            );
        }
        assert_eq!(
            unfiltered_paged,
            json!({ "rows": [rows[1].1, rows[2].1], "total": 4, "complete": true })
        );

        // Unfiltered limit=0 or offset>=total: only count(*) (1 direct query).
        let (unfiltered_zero, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![],
                limit: Some(0),
                offset: None,
            },
        );
        assert_eq!(stmts.len(), 1, "expected count(*) alone, ran: {stmts:?}");
        assert_eq!(
            unfiltered_zero,
            json!({ "rows": [], "total": 4, "complete": true })
        );
        let (unfiltered_past, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![],
                limit: Some(2),
                offset: Some(4),
            },
        );
        assert_eq!(stmts.len(), 1, "expected count(*) alone, ran: {stmts:?}");
        assert_eq!(
            unfiltered_past,
            json!({ "rows": [], "total": 4, "complete": true })
        );

        // Candidate encountered before any row is dropped for paging: stays in one pass.
        let (early_cand, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("prio".into(), "1".into())],
                limit: Some(5),
                offset: Some(0),
            },
        );
        assert_eq!(stmts.len(), 1, "expected single pass, ran: {stmts:?}");
        assert_eq!(
            early_cand,
            json!({ "rows": [rows[0].1, rows[1].1, rows[2].1], "total": 3, "complete": false })
        );

        // Candidate encountered AFTER paging already dropped a match (offset=1 or limit=0): falls back and returns
        // every match and candidate in ID order, unpaged, `complete: false`.
        let (late_cand, stmts) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("prio".into(), "1".into())],
                limit: Some(1),
                offset: Some(1),
            },
        );
        assert!(
            stmts.len() <= 2,
            "expected at most 2 statements on late candidate, ran: {stmts:?}"
        );
        assert_eq!(
            late_cand,
            json!({ "rows": [rows[0].1, rows[1].1, rows[2].1], "total": 3, "complete": false })
        );
        let (cand_with_zero_limit, _) = trace_query(
            &connection,
            &Query {
                table: "t".into(),
                filters: vec![("prio".into(), "1".into())],
                limit: Some(0),
                offset: None,
            },
        );
        assert_eq!(
            cand_with_zero_limit,
            json!({ "rows": [rows[0].1, rows[1].1, rows[2].1], "total": 3, "complete": false })
        );
    }
}
