//! Strict local source verification (journal segments, active journal, event streams, cursors)
//! and PostgreSQL retained-event reprojection verification for `store-move --state`.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::io::{BufRead as _, BufReader, Read as _, Seek as _, SeekFrom};
use std::path::Path;

use serde::de::{self, Deserialize as _, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value, json};
use umbel_store::StoreError;
use umbel_store::state::{CursorStore as _, EventLog as _, Projection as _, StateError};
use umbel_store_postgres::PgStateStores;

use crate::workspace::Layout;

use super::state_abort::{StreamHasher, digest_json, map_state, verify_equal};

fn trim_crlf(buf: &[u8]) -> &[u8] {
    let no_lf = buf.strip_suffix(b"\n").unwrap_or(buf);
    no_lf.strip_suffix(b"\r").unwrap_or(no_lf)
}

/// Parse a JSON value rejecting duplicate object member names at every depth so malformed journal
/// or event lines carrying repeated keys can never silently drop an earlier value during
/// migration (Astra B4).
fn parse_json_unique_keys(bytes: &[u8]) -> Result<Value, String> {
    struct UniqueJson(Value);
    struct UniqueVisitor;

    impl<'de> de::Deserialize<'de> for UniqueJson {
        fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
            deserializer.deserialize_any(UniqueVisitor).map(UniqueJson)
        }
    }

    impl<'de> Visitor<'de> for UniqueVisitor {
        type Value = Value;

        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.write_str("a JSON value with unique object member names")
        }

        fn visit_bool<E: de::Error>(self, v: bool) -> Result<Value, E> {
            Ok(Value::Bool(v))
        }

        fn visit_i64<E: de::Error>(self, v: i64) -> Result<Value, E> {
            Ok(Value::Number(v.into()))
        }

        fn visit_u64<E: de::Error>(self, v: u64) -> Result<Value, E> {
            Ok(Value::Number(v.into()))
        }

        fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
            serde_json::Number::from_f64(v)
                .map(Value::Number)
                .ok_or_else(|| de::Error::custom("non-finite JSON number"))
        }

        fn visit_str<E: de::Error>(self, v: &str) -> Result<Value, E> {
            Ok(Value::String(v.to_owned()))
        }

        fn visit_string<E: de::Error>(self, v: String) -> Result<Value, E> {
            Ok(Value::String(v))
        }

        fn visit_none<E: de::Error>(self) -> Result<Value, E> {
            Ok(Value::Null)
        }

        fn visit_unit<E: de::Error>(self) -> Result<Value, E> {
            Ok(Value::Null)
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
            let mut out = Vec::new();
            while let Some(elem) = seq.next_element::<UniqueJson>()? {
                out.push(elem.0);
            }
            Ok(Value::Array(out))
        }

        fn visit_map<A: MapAccess<'de>>(self, mut access: A) -> Result<Value, A::Error> {
            let mut map = Map::new();
            while let Some((k, v)) = access.next_entry::<String, UniqueJson>()? {
                if map.contains_key(&k) {
                    return Err(de::Error::custom(format!("duplicate JSON member `{k}`")));
                }
                map.insert(k, v.0);
            }
            Ok(Value::Object(map))
        }
    }

    let mut de = serde_json::Deserializer::from_slice(bytes);
    let parsed = UniqueJson::deserialize(&mut de).map_err(|e| e.to_string())?;
    de.end().map_err(|e| e.to_string())?;
    Ok(parsed.0)
}

/// Verify that `path` (if it exists and is non-empty) ends with `b'\n'`, returning the open
/// `File` handle rewound to offset 0 when non-empty, or `None` if absent/empty.
fn check_trailing_newline(path: &Path) -> Result<Option<fs::File>, StoreError> {
    let file = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(StoreError::Io(format!(
                "open event stream {}: {e}",
                path.display()
            )));
        }
    };
    if file
        .metadata()
        .map_err(|e| StoreError::Io(format!("stat event stream {}: {e}", path.display())))?
        .len()
        == 0
    {
        return Ok(None);
    }
    let mut f = file;
    f.seek(SeekFrom::End(-1))
        .map_err(|e| StoreError::Io(format!("seek event stream {}: {e}", path.display())))?;
    let mut last = [0u8; 1];
    f.read_exact(&mut last)
        .map_err(|e| StoreError::Io(format!("read tail of {}: {e}", path.display())))?;
    if last[0] != b'\n' {
        return Err(StoreError::Corrupt(format!(
            "local event stream {} has an unterminated trailing line (missing trailing newline); refusing to truncate or migrate",
            path.display()
        )));
    }
    f.seek(SeekFrom::Start(0))
        .map_err(|e| StoreError::Io(format!("rewind event stream {}: {e}", path.display())))?;
    Ok(Some(f))
}

/// Verify that every non-empty `events.jsonl` under `spaces` ends with a newline (`\n`) and that
/// every physical line has unique JSON member names at every depth, round-trips losslessly through
/// `Event` (no unknown fields dropped), and matches its directory space (Astra B1 / B2 / B4 / B5).
fn ensure_event_files_newline_terminated_and_lossless(
    layout: &Layout,
    spaces: &[String],
) -> Result<(), StoreError> {
    for space in spaces {
        let path = layout.space_states_dir().join(space).join("events.jsonl");
        let Some(f) = check_trailing_newline(&path)? else {
            continue;
        };
        let mut reader = BufReader::new(f);
        let mut buf = Vec::new();
        let mut line_no = 0usize;
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf).map_err(|e| {
                StoreError::Io(format!("read event stream {}: {e}", path.display()))
            })?;
            if n == 0 {
                break;
            }
            line_no += 1;
            let trimmed = trim_crlf(&buf);
            if trimmed.iter().all(|b| b.is_ascii_whitespace()) {
                continue;
            }
            let raw_val = parse_json_unique_keys(trimmed).map_err(|e| {
                StoreError::Corrupt(format!(
                    "local event stream {} line {line_no} is not valid JSON: {e}",
                    path.display()
                ))
            })?;
            let view = crate::events::HostProjection.event(trimmed).map_err(|e| {
                StoreError::Corrupt(format!(
                    "local event stream {} line {line_no} is not a valid event: {e:?}",
                    path.display()
                ))
            })?;
            let ev = crate::events::event_of(view).map_err(|msg| {
                StoreError::Corrupt(format!(
                    "local event stream {} line {line_no} downcast failed: {msg}",
                    path.display()
                ))
            })?;
            if ev.space.as_str() != space.as_str() {
                return Err(StoreError::Corrupt(format!(
                    "local event stream `{space}` seq {} has mismatched body space `{}`",
                    ev.seq, ev.space
                )));
            }
            let rt_val = serde_json::to_value(&ev).map_err(|e| {
                StoreError::Corrupt(format!(
                    "serialize local event {} line {line_no}: {e}",
                    path.display()
                ))
            })?;
            let raw_canon = umbel_store::canonical_json(&raw_val);
            let rt_canon = umbel_store::canonical_json(&rt_val);
            if raw_canon != rt_canon {
                return Err(StoreError::Corrupt(format!(
                    "local event stream {} line {line_no} seq {} contains unrecognized or non-round-tripping JSON fields; refusing to drop fields during `store-move --state`",
                    path.display(),
                    ev.seq
                )));
            }
        }
    }
    Ok(())
}

/// Validate local event streams BEFORE `catch_up_pending_for_state_move` opens any stream writer,
/// rejecting unterminated tails, duplicate JSON keys, unrecognized event fields, torn lines,
/// out-of-order sequences, or stale indexes so catch-up can never truncate an unterminated event.
pub(crate) fn verify_local_event_streams_before_catchup(
    layout: &Layout,
    local_log: &umbel_store_embedded::state::FileEventLog,
    spaces: &[String],
) -> Result<(), StoreError> {
    for space in spaces {
        let path = layout.space_states_dir().join(space).join("events.jsonl");
        let _ = check_trailing_newline(&path)?;
    }
    let chk = local_log.check_streams(spaces, false);
    if let Some(failure) = chk.failure {
        return Err(StoreError::Corrupt(format!(
            "local event stream integrity check failed before catch-up: {failure}"
        )));
    }
    if !chk.torn.is_empty() {
        return Err(StoreError::Corrupt(format!(
            "local event streams have torn trailing lines ({}); repair before running `store-move --state`",
            chk.torn.join(", ")
        )));
    }
    if !chk.stale_index.is_empty() {
        return Err(StoreError::Corrupt(format!(
            "local event streams have stale indexes ({}); rebuild indexes before running `store-move --state`",
            chk.stale_index.join(", ")
        )));
    }
    ensure_event_files_newline_terminated_and_lossless(layout, spaces)
}

/// Validate all local event streams to physical EOF (rejecting unterminated tails, unrecognized
/// fields, torn lines, stale indexes, out-of-order sequence numbers, unprojected journal entries,
/// or pending markers) and return the exact total physical event count across `spaces`.
pub(crate) fn verify_local_event_streams_to_eof(
    layout: &Layout,
    local_log: &umbel_store_embedded::state::FileEventLog,
    spaces: &[String],
) -> Result<usize, StoreError> {
    let chk = local_log.check_streams(spaces, true);
    if let Some(failure) = chk.failure {
        return Err(StoreError::Corrupt(format!(
            "local event stream integrity check failed before state move: {failure}"
        )));
    }
    if !chk.torn.is_empty() {
        return Err(StoreError::Corrupt(format!(
            "local event streams have torn trailing lines ({}); repair before running `store-move --state`",
            chk.torn.join(", ")
        )));
    }
    if !chk.stale_index.is_empty() {
        return Err(StoreError::Corrupt(format!(
            "local event streams have stale indexes ({}); rebuild indexes before running `store-move --state`",
            chk.stale_index.join(", ")
        )));
    }
    if chk.behind > 0 || chk.pending {
        return Err(StoreError::Corrupt(format!(
            "local event streams are not caught up with journal (behind={}, pending={}); refusing to migrate incomplete streams",
            chk.behind, chk.pending
        )));
    }
    ensure_event_files_newline_terminated_and_lossless(layout, spaces)?;
    Ok(chk.events)
}

/// Verify that every retained event in PostgreSQL (`ev.journal_seq >= first_retained_jseq`)
/// matches the exact canonical `Event` body that `EventLog::rebuild` will project from its
/// retained journal entry at `(space, ev.seq)`, while preserving pre-retention events whose
/// journal entries have aged out (Astra B3).
pub(crate) fn verify_retained_events_match_journal_projection(
    pg: &PgStateStores,
    spaces_sorted: &[String],
    first_retained_jseq: Option<u64>,
) -> Result<(), StoreError> {
    let Some(first_jseq) = first_retained_jseq else {
        return Ok(());
    };
    let mut pre_retention_counts = BTreeMap::<String, u64>::new();
    let mut observed = BTreeMap::<String, (usize, String)>::new();
    for space in spaces_sorted {
        let tail = pg.events.tail(space).map_err(map_state)?;
        let mut cursor = 0u64;
        let mut pre_count = 0u64;
        let mut obs_hasher = StreamHasher::new("umbel-move-reproj/1");
        while cursor < tail.seq {
            let views = pg
                .events
                .read_events(space, cursor, 1_000, tail.seq)
                .map_err(map_state)?;
            if views.is_empty() {
                break;
            }
            for view in views {
                let ev = crate::events::event_of(view).map_err(|msg| {
                    StoreError::Corrupt(format!("pg event view downcast failed: {msg}"))
                })?;
                cursor = ev.seq;
                if ev.journal_seq < first_jseq {
                    pre_count += 1;
                    if ev.seq != pre_count {
                        return Err(StoreError::Corrupt(format!(
                            "pre-retention event `{space}#{}` out of sequence (expected #{pre_count})",
                            ev.seq
                        )));
                    }
                } else {
                    let val = serde_json::to_value(&ev).map_err(|e| {
                        StoreError::Corrupt(format!("serialize pg event {space}#{}: {e}", ev.seq))
                    })?;
                    obs_hasher.push_value(&json!({ "space": space, "seq": ev.seq, "event": val }));
                }
            }
        }
        pre_retention_counts.insert(space.clone(), pre_count);
        observed.insert(space.clone(), obs_hasher.finish());
    }

    let mut expected: BTreeMap<String, (u64, StreamHasher)> = pre_retention_counts
        .into_iter()
        .map(|(sp, pre)| (sp, (pre, StreamHasher::new("umbel-move-reproj/1"))))
        .collect();
    pg.events
        .read_journal(0, &mut |view| {
            if let Some(sp) = view.space()
                && let Some((next_ev_seq, hasher)) = expected.get_mut(&sp)
            {
                *next_ev_seq += 1;
                let seq_n = *next_ev_seq;
                let ev_line = view.event(&sp, seq_n).map_err(|e| StateError::Corrupt {
                    store: "events",
                    message: format!("reproject {sp}#{seq_n}: {e}"),
                })?;
                let ev_view = crate::events::HostProjection
                    .event(ev_line.as_bytes())
                    .map_err(|e| StateError::Corrupt {
                        store: "events",
                        message: format!("reprojected event {sp}#{seq_n} invalid: {e:?}"),
                    })?;
                let ev = crate::events::event_of(ev_view).map_err(|msg| StateError::Corrupt {
                    store: "events",
                    message: msg,
                })?;
                let val = serde_json::to_value(&ev).map_err(|e| StateError::Corrupt {
                    store: "events",
                    message: format!("serialize reprojected event {sp}#{seq_n}: {e}"),
                })?;
                hasher.push_value(&json!({ "space": sp, "seq": ev.seq, "event": val }));
            }
            Ok(())
        })
        .map_err(map_state)?;

    for (sp, (_, exp_hasher)) in expected {
        let (exp_count, exp_digest) = exp_hasher.finish();
        let (obs_count, obs_digest) = observed.get(&sp).cloned().unwrap_or_default();
        if obs_count != exp_count || obs_digest != exp_digest {
            return Err(StoreError::Corrupt(format!(
                "store-move --state retained event bodies in `{sp}` disagree with journal projection (observed {obs_count} / {obs_digest} vs projected {exp_count} / {exp_digest}); local state was NOT deleted"
            )));
        }
    }
    Ok(())
}

fn canonical_journal_entry_line(
    path: &Path,
    line_no: usize,
    raw: &[u8],
) -> Result<(u64, String), StoreError> {
    let raw_val = parse_json_unique_keys(raw).map_err(|e| {
        StoreError::Corrupt(format!(
            "journal {} line {line_no} is not valid JSON: {e}",
            path.display()
        ))
    })?;
    let view = crate::events::HostProjection.entry(raw).map_err(|e| {
        StoreError::Corrupt(format!(
            "journal {} line {line_no} is not a valid entry: {e}",
            path.display()
        ))
    })?;
    let entry = crate::events::entry_of(view).map_err(|e| {
        StoreError::Corrupt(format!(
            "journal {} line {line_no} failed entry projection: {e}",
            path.display()
        ))
    })?;
    let roundtrip_val = serde_json::to_value(&entry).map_err(|e| {
        StoreError::Corrupt(format!(
            "serialize journal {} line {line_no}: {e}",
            path.display()
        ))
    })?;
    let raw_canon = umbel_store::canonical_json(&raw_val);
    let rt_canon = umbel_store::canonical_json(&roundtrip_val);
    if raw_canon != rt_canon {
        return Err(StoreError::Corrupt(format!(
            "journal {} line {line_no} seq {} contains unrecognized or non-round-tripping JSON fields; refusing to drop fields during `store-move --state`",
            path.display(),
            entry.seq
        )));
    }
    Ok((entry.seq, raw_canon))
}

/// Forward-only O(N) reader over closed segments for verifying overlapping active-journal rows
/// without reopening or rescanning any closed segment from the start.
struct ClosedSegmentCursor {
    seg_idx: usize,
    reader: BufReader<fs::File>,
    buf: Vec<u8>,
    line_no: usize,
    current: Option<(u64, String)>,
}

impl ClosedSegmentCursor {
    fn open(seg_idx: usize, path: &Path) -> Result<Self, StoreError> {
        let file = fs::File::open(path)
            .map_err(|e| StoreError::Io(format!("open closed segment {}: {e}", path.display())))?;
        Ok(Self {
            seg_idx,
            reader: BufReader::new(file),
            buf: Vec::new(),
            line_no: 0,
            current: None,
        })
    }

    fn advance_to(&mut self, path: &Path, target_seq: u64) -> Result<Option<&str>, StoreError> {
        loop {
            if let Some((seq, _)) = self.current.as_ref() {
                match seq.cmp(&target_seq) {
                    std::cmp::Ordering::Equal => {
                        return Ok(self.current.as_ref().map(|(_, c)| c.as_str()));
                    }
                    std::cmp::Ordering::Greater => return Ok(None),
                    std::cmp::Ordering::Less => {}
                }
            }
            self.buf.clear();
            let n = self.reader.read_until(b'\n', &mut self.buf).map_err(|e| {
                StoreError::Io(format!("read closed segment {}: {e}", path.display()))
            })?;
            if n == 0 {
                self.current = None;
                return Ok(None);
            }
            self.line_no += 1;
            let trimmed = trim_crlf(&self.buf);
            if trimmed.iter().all(|b| b.is_ascii_whitespace()) {
                continue;
            }
            let (seq, canon) = canonical_journal_entry_line(path, self.line_no, trimmed)?;
            self.current = Some((seq, canon));
        }
    }
}

/// Validate every closed journal segment's declared filename bounds against its physical entries
/// (strictly ascending within exact `first_seq..=last_seq` bounds, newline termination, lossless
/// JSON round-trip, no overlaps) and validate the active `journal.jsonl` to physical EOF
/// (verifying any overlapping `seq <= max_closed_seq` row exists in its covering closed segment
/// with identical canonical raw JSON in a single O(N + S) linear forward pass). Returns the exact
/// unique journal entry count across closed segments plus non-overlapping active rows.
pub(crate) fn verify_local_journal_files_to_eof(
    layout: &Layout,
    local_log: &umbel_store_embedded::state::FileEventLog,
) -> Result<usize, StoreError> {
    let segments = local_log
        .closed_segments()
        .map_err(|e| StoreError::Io(format!("list closed journal segments: {e}")))?;
    let mut prev_seg_last: Option<u64> = None;
    let mut expected_unique = 0usize;
    let mut max_closed_seq = 0u64;

    for seg in &segments {
        if seg.first_seq == 0 || seg.last_seq < seg.first_seq {
            return Err(StoreError::Corrupt(format!(
                "closed journal segment {} has invalid sequence bounds {}..{}",
                seg.path.display(),
                seg.first_seq,
                seg.last_seq
            )));
        }
        if let Some(prev) = prev_seg_last
            && seg.first_seq <= prev
        {
            return Err(StoreError::Corrupt(format!(
                "closed journal segment {} starts at seq {} <= prior segment last_seq {prev}",
                seg.path.display(),
                seg.first_seq
            )));
        }
        let file = fs::File::open(&seg.path).map_err(|e| {
            StoreError::Io(format!("open closed segment {}: {e}", seg.path.display()))
        })?;
        let mut reader = BufReader::new(file);
        let mut buf = Vec::new();
        let mut line_no = 0usize;
        let mut seen_any = false;
        let mut last_seen = 0u64;
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf).map_err(|e| {
                StoreError::Io(format!("read closed segment {}: {e}", seg.path.display()))
            })?;
            if n == 0 {
                break;
            }
            line_no += 1;
            let terminated = buf.last() == Some(&b'\n');
            let trimmed = trim_crlf(&buf);
            if trimmed.iter().all(|b| b.is_ascii_whitespace()) {
                continue;
            }
            if !terminated {
                return Err(StoreError::Corrupt(format!(
                    "closed journal segment {} line {line_no} is missing trailing newline",
                    seg.path.display()
                )));
            }
            let (seq, _) = canonical_journal_entry_line(&seg.path, line_no, trimmed)?;
            if !seen_any {
                if seq != seg.first_seq {
                    return Err(StoreError::Corrupt(format!(
                        "closed journal segment {} line {line_no} starts at seq {seq}, expected declared first_seq {} (declared bounds {}..={})",
                        seg.path.display(),
                        seg.first_seq,
                        seg.first_seq,
                        seg.last_seq
                    )));
                }
            } else if seq <= last_seen || seq > seg.last_seq {
                return Err(StoreError::Corrupt(format!(
                    "closed journal segment {} line {line_no} has out-of-range seq {seq} after {last_seen} (declared bounds {}..={})",
                    seg.path.display(),
                    seg.first_seq,
                    seg.last_seq
                )));
            }
            seen_any = true;
            last_seen = seq;
            expected_unique += 1;
        }
        if !seen_any || last_seen != seg.last_seq {
            return Err(StoreError::Corrupt(format!(
                "closed journal segment {} ended at seq {} (declared bounds {}..={})",
                seg.path.display(),
                last_seen,
                seg.first_seq,
                seg.last_seq
            )));
        }
        prev_seg_last = Some(seg.last_seq);
        max_closed_seq = max_closed_seq.max(seg.last_seq);
    }

    let active_path = layout.journal_file();
    let active_file = match fs::File::open(&active_path) {
        Ok(f) => Some(f),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            return Err(StoreError::Io(format!(
                "open active journal {}: {e}",
                active_path.display()
            )));
        }
    };
    if let Some(file) = active_file {
        let mut reader = BufReader::new(file);
        let mut buf = Vec::new();
        let mut line_no = 0usize;
        let mut prev_active_seq: Option<u64> = None;
        let mut seg_search_idx = 0usize;
        let mut overlap_cursor: Option<ClosedSegmentCursor> = None;
        loop {
            buf.clear();
            let n = reader.read_until(b'\n', &mut buf).map_err(|e| {
                StoreError::Io(format!(
                    "read active journal {}: {e}",
                    active_path.display()
                ))
            })?;
            if n == 0 {
                break;
            }
            line_no += 1;
            let terminated = buf.last() == Some(&b'\n');
            let trimmed = trim_crlf(&buf);
            if trimmed.iter().all(|b| b.is_ascii_whitespace()) {
                continue;
            }
            if !terminated {
                return Err(StoreError::Corrupt(format!(
                    "active journal {} line {line_no} is missing trailing newline; repair before running `store-move --state`",
                    active_path.display()
                )));
            }
            let (seq, canon) = canonical_journal_entry_line(&active_path, line_no, trimmed)?;
            if seq == 0 {
                return Err(StoreError::Corrupt(format!(
                    "active journal {} line {line_no} has invalid seq 0",
                    active_path.display()
                )));
            }
            if let Some(prev) = prev_active_seq
                && seq <= prev
            {
                return Err(StoreError::Corrupt(format!(
                    "active journal {} line {line_no} has out-of-order seq {seq} <= {prev}",
                    active_path.display()
                )));
            }
            prev_active_seq = Some(seq);
            if seq <= max_closed_seq {
                // Advance segment index monotonically (O(N + S) total across all active rows).
                while seg_search_idx < segments.len() && segments[seg_search_idx].last_seq < seq {
                    seg_search_idx += 1;
                }
                let seg = segments
                    .get(seg_search_idx)
                    .filter(|s| s.first_seq <= seq && seq <= s.last_seq);
                let Some(seg) = seg else {
                    return Err(StoreError::Corrupt(format!(
                        "active journal {} line {line_no} has seq {seq} <= max closed seq {max_closed_seq} with no covering closed segment",
                        active_path.display()
                    )));
                };
                let cur = if overlap_cursor
                    .as_ref()
                    .is_some_and(|cur| cur.seg_idx == seg_search_idx)
                {
                    overlap_cursor.as_mut()
                } else {
                    Some(
                        overlap_cursor
                            .insert(ClosedSegmentCursor::open(seg_search_idx, &seg.path)?),
                    )
                };
                let closed_canon = match cur {
                    Some(c) => c.advance_to(&seg.path, seq)?,
                    None => None,
                };
                if closed_canon != Some(canon.as_str()) {
                    return Err(StoreError::Corrupt(format!(
                        "active journal {} line {line_no} seq {seq} disagrees with closed segment {}",
                        active_path.display(),
                        seg.path.display()
                    )));
                }
            } else {
                expected_unique += 1;
            }
        }
    }

    Ok(expected_unique)
}

/// Strictly parse and validate one local cursor JSON file for `space`: rejects unknown fields
/// (`deny_unknown_fields`), enforces `version == CURSOR_FILE_VERSION`, and validates the cursor
/// token belongs to `space` so migration never drops unrecognized fields or moves unreadable
/// newer-version cursors before deleting local state.
fn parse_strict_local_cursor(
    path: &Path,
    space: &str,
    text: &str,
) -> Result<umbel_store::state::CursorRecord, StoreError> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct StrictCursorActor {
        kind: String,
        id: String,
    }
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct StrictCursorRecord {
        version: u32,
        actor: StrictCursorActor,
        consumer: String,
        cursor: String,
        updated_at: String,
    }

    let strict: StrictCursorRecord = serde_json::from_str(text).map_err(|e| {
        StoreError::Corrupt(format!(
            "parse cursor {} (strict schema): {e}",
            path.display()
        ))
    })?;
    if strict.version != crate::versions::CURSOR_FILE_VERSION {
        return Err(StoreError::Corrupt(format!(
            "cursor {} has unsupported version {} (this host migrates version {}); refusing to migrate or delete local state",
            path.display(),
            strict.version,
            crate::versions::CURSOR_FILE_VERSION
        )));
    }
    let parsed = crate::events::Cursor::parse(&strict.cursor).map_err(|msg| {
        StoreError::Corrupt(format!(
            "cursor {} holds invalid cursor token: {msg}",
            path.display()
        ))
    })?;
    if parsed.space().as_str() != space {
        return Err(StoreError::Corrupt(format!(
            "cursor {} belongs to space `{}`, not `{space}`",
            path.display(),
            parsed.space()
        )));
    }
    Ok(umbel_store::state::CursorRecord {
        version: strict.version,
        actor: umbel_store::state::CursorActor {
            kind: strict.actor.kind,
            id: strict.actor.id,
        },
        consumer: strict.consumer,
        cursor: strict.cursor,
        updated_at: strict.updated_at,
    })
}

/// Read and strictly validate all local cursor JSON files across `declared_spaces`.
pub(crate) fn read_local_cursors(
    layout: &Layout,
    declared_spaces: &[String],
) -> Result<Vec<(String, String, umbel_store::state::CursorRecord)>, StoreError> {
    let mut src_items: Vec<(String, String, umbel_store::state::CursorRecord)> = Vec::new();
    let spaces_sorted: BTreeSet<&str> = declared_spaces.iter().map(String::as_str).collect();
    for space in spaces_sorted {
        let dir = layout.space_states_dir().join(space).join("cursors");
        if !dir.is_dir() {
            continue;
        }
        let mut entries = Vec::new();
        for entry in fs::read_dir(&dir)
            .map_err(|e| StoreError::Io(format!("read cursors dir {}: {e}", dir.display())))?
        {
            entries.push(
                entry.map_err(|e| {
                    StoreError::Io(format!("read cursors dir {}: {e}", dir.display()))
                })?,
            );
        }
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let Some(key) = name.strip_suffix(".json") else {
                continue;
            };
            let text = fs::read_to_string(&path)
                .map_err(|e| StoreError::Io(format!("read cursor {}: {e}", path.display())))?;
            let record = parse_strict_local_cursor(&path, space, &text)?;
            src_items.push((space.to_owned(), key.to_owned(), record));
        }
    }
    src_items.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    Ok(src_items)
}

/// Copy and verify all local cursor files against the complete destination cursor snapshot.
pub(crate) fn copy_and_verify_cursors(
    layout: &Layout,
    declared_spaces: &[String],
    pg: &PgStateStores,
) -> Result<(usize, String), StoreError> {
    let src_items = read_local_cursors(layout, declared_spaces)?;
    let mut src_vals: Vec<Value> = Vec::with_capacity(src_items.len());
    for (space, key, rec) in &src_items {
        pg.cursors.write(space, key, rec).map_err(map_state)?;
        src_vals.push(json!({ "space": space, "key": key, "record": rec }));
    }
    let dst_items = pg.cursors.snapshot_all().map_err(map_state)?;
    let dst_vals: Vec<Value> = dst_items
        .iter()
        .map(|(space, key, rec)| json!({ "space": space, "key": key, "record": rec }))
        .collect();
    let src_digest = digest_json(&Value::Array(src_vals));
    let dst_digest = digest_json(&Value::Array(dst_vals));
    verify_equal(
        "cursors",
        src_items.len(),
        dst_items.len(),
        &src_digest,
        &dst_digest,
    )?;
    Ok((src_items.len(), src_digest))
}

/// Extract `(host_key_name -> sha256:<hex>)` for every migrated key file in `verified_key_files`
/// from the receipt-bound `verified_file_digests`.
pub(crate) fn migrated_key_digests_from_marker(
    verified_key_files: &[String],
    verified_file_digests: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, StoreError> {
    let mut out = BTreeMap::new();
    for rel in verified_key_files {
        // The local HTTP token (created in `auth.mode = "none"`), its rotation marker and their
        // lock are verified in `verified_file_digests` and removed during cleanup, but are NOT
        // migrated into `umbel_keyring`'s `host:*` symmetric keys (Opus B1).
        if rel
            .strip_prefix("keys/")
            .is_some_and(|name| super::inventory::LOCAL_KEY_FILES.contains(&name))
        {
            continue;
        }
        let Some(name) = rel
            .strip_prefix("keys/")
            .and_then(|s| s.strip_suffix(".key"))
            .filter(|n| umbel_store_postgres::HOST_KEY_NAMES.contains(n))
        else {
            return Err(StoreError::Corrupt(format!(
                "invalid migrated key path `{rel}` in state-move marker"
            )));
        };
        let Some(expected) = verified_file_digests.get(rel) else {
            return Err(StoreError::Corrupt(format!(
                "state-move marker is missing verified digest for migrated key `{rel}`"
            )));
        };
        out.insert(name.to_owned(), expected.clone());
    }
    Ok(out)
}

/// When `umbel` is built without `auth`, the copy path omits SQLite-backed tables (`nonces`,
/// `limits`, `person`, `tasks`, `usage`) from the move receipt. On a resumed copy (where the
/// matching reservation skips fresh target-emptiness checks), verify every one of those five
/// hosted PostgreSQL tables (plus `usage`'s sequence high-water mark) is empty so stale hosted
/// state left by an earlier interrupted `auth` move can never be certified. An abort deletes the
/// rows and leaves the sequence where it was, so past zero only an `auth` build can continue.
#[cfg(any(not(feature = "auth"), all(test, feature = "store-embedded")))]
pub(crate) fn verify_pg_sqlite_tables_empty_without_auth(
    pg: &umbel_store_postgres::PgStateStores,
) -> Result<(), StoreError> {
    let nonces = pg.nonces.snapshot_rows().map_err(map_state)?;
    let (hits, bytes) = pg.limits.snapshot_rows().map_err(map_state)?;
    let (decisions, logins) = pg.person.snapshot_all().map_err(map_state)?;
    let tasks = pg.tasks.snapshot_all().map_err(map_state)?;
    let usage_records = pg.usage.snapshot_records().map_err(map_state)?;
    let usage_drops = pg.usage.snapshot_drop_buckets().map_err(map_state)?;
    let usage_high_water = pg.usage.sequence_high_water().map_err(map_state)?;
    if !nonces.is_empty()
        || !hits.is_empty()
        || !bytes.is_empty()
        || !decisions.is_empty()
        || !logins.is_empty()
        || !tasks.is_empty()
        || !usage_records.is_empty()
        || !usage_drops.is_empty()
        || usage_high_water > 0
    {
        let next = if usage_high_water > 0 {
            "resume with an `auth`-enabled build (`store-move-abort --state` does not reset the sequence)"
        } else {
            "resume with an `auth`-enabled build or run `store-move-abort --state`"
        };
        return Err(StoreError::Conflict {
            current: Some(format!(
                "target @state already contains hosted auth/usage state (nonces={}, limits={}, person={}, tasks={}, usage={}, drops={}, usage sequence high-water mark={usage_high_water}) that cannot be verified without the `auth` feature; {next}",
                nonces.len(),
                hits.len() + bytes.len(),
                decisions.len() + logins.len(),
                tasks.len(),
                usage_records.len(),
                usage_drops.len(),
            )),
        });
    }
    Ok(())
}

#[cfg(feature = "auth")]
pub(crate) fn to_stored_login(
    l: umbel_store_embedded::state::ExportedLogin,
) -> umbel_store_postgres::StoredLoginRecord {
    umbel_store_postgres::StoredLoginRecord {
        id: l.id,
        decision: l.decision,
        verifier: l.verifier,
        nonce: l.nonce,
        browser_hash: l.browser_hash,
        created_ms: l.created_ms,
        expires_ms: l.expires_ms,
        status: l.status.as_str().to_owned(),
        auth_time_ms: l.auth_time_ms,
        acr: l.acr,
        preview_hash: l.preview_hash,
        preview_ok: l.preview_ok,
        namespace: l.namespace,
        level: l.level,
        evidence: l.evidence,
    }
}

#[cfg(feature = "auth")]
pub(crate) fn decision_digest_value(d: &umbel_store::state::Decision) -> Value {
    let mut value = json!({
        "id": d.id,
        "for": d.for_,
        "command": d.command,
        "inputDigest": d.input_digest,
        "properties": d.properties,
        "spaces": d.spaces,
        "chain": d.chain,
        "traceId": d.trace_id,
        "createdMs": d.created_ms,
        "expiresMs": d.expires_ms,
        "status": d.status.as_str(),
        "decidedMs": d.decided_ms,
        "authTimeMs": d.auth_time_ms,
        "acr": d.acr,
        "previewHash": d.preview_hash,
        "pagesTotal": d.pages_total,
        "pages": d.pages,
        "excluded": d.excluded,
        "binding": d.binding,
    });
    // Step U3's level and evidence, only when set: a move that dropped them must not verify, and
    // a row without them digests as it did before.
    if let Some(object) = value.as_object_mut() {
        if let Some(level) = &d.level {
            object.insert("level".to_owned(), json!(level));
        }
        if let Some(evidence) = &d.evidence {
            object.insert("evidence".to_owned(), json!(evidence));
        }
    }
    value
}

#[cfg(feature = "auth")]
pub(crate) fn task_digest_value(t: &umbel_store::state::TaskRecord) -> Value {
    let mut input = json!({
        "handlerStarted": t.input.handler_started,
        "snapshot": t.input.snapshot,
        "question": t.input.question,
        "answer": t.input.answer,
        "approvalRefusal": t.input.approval_refusal,
    });
    // Preserve the pre-#4544 digest shape for absent and non-null snapshots so an interrupted
    // `store-move --state` cleanup resumes cleanly across upgrades; add the discriminator only
    // for an explicit JSON `null` snapshot (`Some(Value::Null)`).
    if matches!(t.input.snapshot, Some(Value::Null))
        && let Some(object) = input.as_object_mut()
    {
        object.insert("snapshotPresent".to_owned(), Value::Bool(true));
    }
    json!({
        "id": t.id,
        "ownerDigest": t.owner_digest,
        "owner": t.owner,
        "command": t.command,
        "space": t.space,
        "readers": t.readers,
        "mutation": t.mutation,
        "status": t.status.as_str(),
        "statusMessage": t.status_message,
        "createdMs": t.created_ms,
        "updatedMs": t.updated_ms,
        "ttlMs": t.ttl_ms,
        "expiresMs": t.expires_ms,
        "pollIntervalMs": t.poll_interval_ms,
        "cancelRequested": t.cancel_requested,
        "lease": t.lease.as_ref().map(|l| json!({"process": l.process, "untilMs": l.until_ms})),
        "result": t.result,
        "error": t.error,
        "input": input,
    })
}

#[cfg(all(test, feature = "auth"))]
mod tests {
    use serde_json::{Map, json};
    use umbel_store::Evidence;
    use umbel_store::state::{
        Decision, DecisionStatus, LoginStatus, PersonActorRef, PersonDecisionFor,
    };
    use umbel_store_embedded::state::ExportedLogin;

    use super::{decision_digest_value, to_stored_login};

    fn evidence(rule: &str) -> Evidence {
        Evidence {
            rule: rule.to_owned(),
            acr_claim: "acrs".to_owned(),
            amr: vec!["fido".to_owned()],
        }
    }

    fn decision(level: Option<&str>, evidence: Option<Evidence>) -> Decision {
        Decision {
            id: "dec-1".to_owned(),
            for_: PersonDecisionFor {
                actor: PersonActorRef {
                    kind: umbel_store::ActorKind::Human,
                    id: Some("ada".to_owned()),
                    on_behalf_of: None,
                },
                client_id: None,
                issuer: Some("corp".to_owned()),
                namespace: "corp".to_owned(),
                subject: "ada".to_owned(),
            },
            command: "docs-delete".to_owned(),
            input_digest: "sha256:00".to_owned(),
            properties: Map::new(),
            spaces: Vec::new(),
            chain: Vec::new(),
            trace_id: None,
            created_ms: 1_000,
            expires_ms: 61_000,
            status: DecisionStatus::Approved,
            decided_ms: Some(2_000),
            auth_time_ms: Some(1_500),
            acr: Some("c1".to_owned()),
            level: level.map(str::to_owned),
            evidence,
            preview_hash: Some("sha256:p1".to_owned()),
            pages_total: Some(1),
            pages: Vec::new(),
            excluded: Vec::new(),
            binding: None,
        }
    }

    #[test]
    fn a_moved_login_keeps_its_level_and_evidence() {
        let stored = to_stored_login(ExportedLogin {
            id: "log-1".to_owned(),
            decision: "dec-1".to_owned(),
            verifier: "v".to_owned(),
            nonce: "n".to_owned(),
            browser_hash: "abcd".to_owned(),
            created_ms: 1_000,
            expires_ms: 61_000,
            status: LoginStatus::Verified,
            auth_time_ms: Some(1_500),
            acr: Some("c1".to_owned()),
            preview_hash: Some("sha256:p1".to_owned()),
            preview_ok: true,
            namespace: None,
            level: Some("declared".to_owned()),
            evidence: Some(evidence("entra-passkey")),
        });
        assert_eq!(stored.level.as_deref(), Some("declared"));
        assert_eq!(stored.evidence, Some(evidence("entra-passkey")));
    }

    #[test]
    fn a_decision_digest_names_its_level_and_evidence_only_when_set() {
        // A row from before step U3 digests exactly as it did, with neither key.
        let legacy = decision_digest_value(&decision(None, None));
        assert!(legacy.get("level").is_none() && legacy.get("evidence").is_none());
        // A declared decision's digest moves with its level and with its evidence.
        let declared =
            decision_digest_value(&decision(Some("declared"), Some(evidence("entra-passkey"))));
        assert_eq!(declared["level"], json!("declared"));
        assert_eq!(declared["evidence"]["rule"], json!("entra-passkey"));
        assert_ne!(declared, legacy);
        let other_evidence =
            decision_digest_value(&decision(Some("declared"), Some(evidence("other-rule"))));
        assert_eq!(other_evidence["evidence"]["rule"], json!("other-rule"));
        assert_ne!(declared, other_evidence);
        // A verified decision names its level and carries no evidence key.
        let verified = decision_digest_value(&decision(Some("verified"), None));
        assert_eq!(verified["level"], json!("verified"));
        assert!(verified.get("evidence").is_none());
        assert_ne!(verified, legacy);
    }

    fn sample_task(
        id: &str,
        input: umbel_store::state::TaskInput,
    ) -> umbel_store::state::TaskRecord {
        umbel_store::state::TaskRecord {
            id: id.to_owned(),
            owner_digest: "owner-1".to_owned(),
            owner: json!({ "effectivePrincipal": "human:ada" }),
            command: "sources-sync".to_owned(),
            space: "main".to_owned(),
            readers: vec!["r1".to_owned()],
            mutation: false,
            status: umbel_store::state::TaskStatus::Working,
            status_message: None,
            created_ms: 1_000,
            updated_ms: 1_000,
            ttl_ms: 60_000,
            expires_ms: 61_000,
            poll_interval_ms: 1_000,
            cancel_requested: false,
            lease: Some(umbel_store::state::TaskLease {
                process: "runner-1".to_owned(),
                until_ms: 31_000,
            }),
            result: None,
            error: None,
            input,
        }
    }

    #[test]
    fn task_digest_value_distinguishes_absent_snapshot_from_json_null_snapshot() {
        let make = |snapshot: Option<serde_json::Value>| {
            sample_task(
                "task-digest-snap-000000000",
                umbel_store::state::TaskInput {
                    handler_started: Some(false),
                    snapshot,
                    ..umbel_store::state::TaskInput::default()
                },
            )
        };
        let absent = super::task_digest_value(&make(None));
        let non_null = super::task_digest_value(&make(Some(json!({ "space": "main" }))));
        let json_null = super::task_digest_value(&make(Some(serde_json::Value::Null)));

        // Legacy receipt compatibility: absent and non-null snapshots keep the pre-#4544 key set
        // with no `snapshotPresent` field so an interrupted `store-move --state` cleanup resumes.
        assert!(
            absent["input"].get("snapshotPresent").is_none(),
            "absent snapshot must omit snapshotPresent to preserve legacy task digests"
        );
        assert_eq!(
            absent["input"],
            json!({
                "handlerStarted": false,
                "snapshot": serde_json::Value::Null,
                "question": serde_json::Value::Null,
                "answer": serde_json::Value::Null,
                "approvalRefusal": false,
            })
        );
        assert!(
            non_null["input"].get("snapshotPresent").is_none(),
            "non-null snapshot must omit snapshotPresent to preserve legacy task digests"
        );
        assert_eq!(
            non_null["input"],
            json!({
                "handlerStarted": false,
                "snapshot": { "space": "main" },
                "question": serde_json::Value::Null,
                "answer": serde_json::Value::Null,
                "approvalRefusal": false,
            })
        );

        // Explicit JSON-null snapshot adds the discriminator and digests distinctly from `None`.
        assert_eq!(json_null["input"]["snapshotPresent"], json!(true));
        assert_eq!(json_null["input"]["snapshot"], serde_json::Value::Null);
        assert_ne!(
            absent, json_null,
            "migration task digest must distinguish None from Some(Value::Null)"
        );
        assert_ne!(non_null, absent);
        assert_ne!(non_null, json_null);
    }

    #[test]
    fn sqlite_task_digest_matches_pre_4544_cleanup_receipt_and_distinguishes_all_three_snapshot_states()
     {
        use umbel_store::state::{TaskInput, TaskLimits, TaskStore as _};
        use umbel_store_embedded::state::SqliteTasks;

        let limits = TaskLimits {
            max_per_owner: 16,
            max_total: 64,
        };
        let export_digest = |input: TaskInput| {
            let dir = tempfile::tempdir().unwrap();
            let store = SqliteTasks::new(&dir.path().join("tasks.sqlite3"), 5_000);
            store
                .create(
                    &sample_task("task-single-000000000000", input),
                    limits,
                    &|| 1_000,
                )
                .unwrap();
            let rows = store.export_all().unwrap();
            assert_eq!(rows.len(), 1);
            (
                rows[0].clone(),
                super::digest_json(&serde_json::Value::Array(
                    rows.iter().map(super::task_digest_value).collect(),
                )),
            )
        };

        // 1. Interrupted cleanup compatibility: a surviving SQLite task store whose receipt was
        //    written before #4544 (when `import_task` admitted only `TaskInput::default()`)
        //    recomputes the exact pre-#4544 SHA-256 `tasks` digest from the literal pre-#4544
        //    JSON shape (without `snapshotPresent`).
        let (_, current_cleanup_digest) = export_digest(TaskInput::default());
        let pre_4544_literal = json!([{
            "id": "task-single-000000000000",
            "ownerDigest": "owner-1",
            "owner": { "effectivePrincipal": "human:ada" },
            "command": "sources-sync",
            "space": "main",
            "readers": ["r1"],
            "mutation": false,
            "status": "working",
            "statusMessage": serde_json::Value::Null,
            "createdMs": 1_000,
            "updatedMs": 1_000,
            "ttlMs": 60_000,
            "expiresMs": 61_000,
            "pollIntervalMs": 1_000,
            "cancelRequested": false,
            "lease": { "process": "runner-1", "untilMs": 31_000 },
            "result": serde_json::Value::Null,
            "error": serde_json::Value::Null,
            "input": {
                "handlerStarted": serde_json::Value::Null,
                "snapshot": serde_json::Value::Null,
                "question": serde_json::Value::Null,
                "answer": serde_json::Value::Null,
                "approvalRefusal": false,
            },
        }]);
        let pre_4544_receipt_digest = super::digest_json(&pre_4544_literal);
        assert_eq!(current_cleanup_digest, pre_4544_receipt_digest);

        // 2. All three snapshot states (`None`, `Some(Value::Null)`, `Some(non-null)`) export from
        //    SQLite with distinct canonical SHA-256 digests so migration verification and resumed
        //    cleanup cannot confuse explicit JSON `null` with an absent snapshot.
        let with_snap = |snapshot: Option<serde_json::Value>| TaskInput {
            handler_started: Some(false),
            snapshot,
            ..TaskInput::default()
        };
        let (_, d_none) = export_digest(with_snap(None));
        let (_, d_null) = export_digest(with_snap(Some(serde_json::Value::Null)));
        let (_, d_obj) = export_digest(with_snap(Some(json!({ "space": "main" }))));
        assert_ne!(d_none, d_null);
        assert_ne!(d_none, d_obj);
        assert_ne!(d_null, d_obj);
    }
}
