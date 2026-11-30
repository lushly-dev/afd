//! `store_read`'s `query` (phase 6 specification, 10.5, "Queries pushed to SQLite"): `list(table, params)` filtered
//! in SQLite, so only the rows it matches cross IPC. The host decides a row only where SQLite computes a field's string
//! form exactly as JavaScript's `String()` does; every other row is a **candidate**, which the adapter's `queryRows`
//! decides. The result is then exactly `queryRows`', as the adapter's differential test proves.
use rusqlite::{Connection, params_from_iter, types::Value as Sql};
use serde::Deserialize;
use serde_json::{Value, json};

/// `{ table, filters, limit?, offset? }`: each filter `[key, String(value)]`, and `limit` and `offset` only when the
/// adapter may page here (no `sort`, each a safe integer, 0 or more; an `offset` alone pages with `LIMIT -1`).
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

/// One key's verdict on a row: 0 no match, 1 match, 2 candidate. `?{p}` is the key's JSON path and `?{v}` the value's
/// string form. A field SQLite can stringify as JavaScript does (`text`, an `integer` within ±(2^53 − 1), `true`,
/// `false`, `null`, a missing key read as `'undefined'`) decides; `real`, `object`, `array` and an integer beyond the
/// safe range are candidates.
fn verdict(p: usize, v: usize) -> String {
    format!(
        "CASE json_type(value, ?{p}) \
         WHEN 'text' THEN (value ->> ?{p}) = ?{v} \
         WHEN 'integer' THEN CASE WHEN typeof(value ->> ?{p}) = 'integer' AND (value ->> ?{p}) BETWEEN -{SAFE} AND {SAFE} \
              THEN CAST(value ->> ?{p} AS TEXT) = ?{v} ELSE 2 END \
         WHEN 'true' THEN ?{v} = 'true' \
         WHEN 'false' THEN ?{v} = 'false' \
         WHEN 'null' THEN ?{v} = 'null' \
         WHEN 'real' THEN 2 WHEN 'object' THEN 2 WHEN 'array' THEN 2 \
         ELSE ?{v} = 'undefined' END"
    )
}

/// The rows of `table` with each one's status `s`: 1 a match, 2 a candidate, 0 neither. With no filter every row
/// matches. With one, a row is always a candidate when its value is not an object (`row[key]` on an array or a scalar
/// is JavaScript's to read), when its text holds the escape `\u0000` anywhere (JSON1 compares an object's keys only
/// up to a NUL, so `$."a"` can find a member named `"a\u0000b"`), and when JSON1 cannot read it at all (`json_valid`
/// answers 0 past its depth limit, where every other JSON function raises an error, so no key is looked up in it). A lone surrogate's escape needs no rule: JSON1
/// decodes it to bytes no well-formed value's UTF-8 can equal, so SQLite and JavaScript both find no match.
fn statuses(filters: usize) -> String {
    if filters == 0 {
        return "SELECT id, value, 1 AS s FROM records WHERE tbl = ?1".into();
    }
    let keys: Vec<String> = (0..filters)
        .map(|index| {
            format!(
                "CASE WHEN ok THEN {} ELSE 2 END AS k{index}",
                verdict(2 + 2 * index, 3 + 2 * index)
            )
        })
        .collect();
    let any = |test: &str| {
        (0..filters)
            .map(|index| format!("k{index} = {test}"))
            .collect::<Vec<_>>()
            .join(" OR ")
    };
    format!(
        "SELECT id, value, CASE \
           WHEN ok = 0 OR json_type(value) <> 'object' OR instr(value, '\\u0000') > 0 THEN 2 \
           WHEN {} THEN 0 WHEN {} THEN 2 ELSE 1 END AS s \
         FROM (SELECT id, value, ok, {} FROM \
           (SELECT id, value, json_valid(value) AS ok FROM records WHERE tbl = ?1))",
        any("0"),
        any("2"),
        keys.join(", ")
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

/// Answers `{ rows, total, complete }`, each row its value's JSON text, in ID order (`SqliteAdapter`'s, its deviation
/// 2). With no candidate and the paging the adapter sent, SQLite pages and counts, `complete: true`; with a
/// candidate, every match and candidate, unpaged, `complete: false`, for `queryRows` to filter, sort and page.
pub fn run(connection: &Connection, query: &Query) -> rusqlite::Result<Value> {
    let rows_of = statuses(query.filters.len());
    let bound = parameters(query);
    let candidates: bool = connection
        .prepare_cached(&format!(
            "SELECT EXISTS (SELECT 1 FROM ({rows_of}) WHERE s = 2)"
        ))?
        .query_row(params_from_iter(bound.iter()), |row| row.get(0))?;
    if candidates {
        let mut statement = connection.prepare_cached(&format!(
            "SELECT value FROM ({rows_of}) WHERE s <> 0 ORDER BY id"
        ))?;
        let rows = statement
            .query_map(params_from_iter(bound.iter()), |row| {
                row.get::<_, String>(0)
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let total = rows.len();
        return Ok(json!({ "rows": rows, "total": total, "complete": false }));
    }
    let total: i64 = connection
        .prepare_cached(&format!("SELECT count(*) FROM ({rows_of}) WHERE s = 1"))?
        .query_row(params_from_iter(bound.iter()), |row| row.get(0))?;
    let mut paged = bound.clone();
    let n = paged.len();
    paged.push(Sql::Integer(
        query
            .limit
            .map_or(-1, |limit| i64::try_from(limit).unwrap_or(i64::MAX)),
    ));
    paged.push(Sql::Integer(
        query
            .offset
            .map_or(0, |offset| i64::try_from(offset).unwrap_or(i64::MAX)),
    ));
    let mut statement = connection.prepare_cached(&format!(
        "SELECT value FROM ({rows_of}) WHERE s = 1 ORDER BY id LIMIT ?{} OFFSET ?{}",
        n + 1,
        n + 2
    ))?;
    let rows = statement
        .query_map(params_from_iter(paged.iter()), |row| {
            row.get::<_, String>(0)
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({ "rows": rows, "total": total, "complete": true }))
}
