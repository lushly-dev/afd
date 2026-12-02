//! How a LongMemEval question becomes `memory-capture` and `memory-recall` calls, and how the
//! recall's hits become ranked sessions (issue #3697, the approach's "Mapping onto Umbel").
//!
//! Everything here is pure: it builds the calls' inputs and reads their results, and starts
//! nothing. [`crate::driver`] sends the calls.
//!
//! - One haystack session is one captured window (contract version 1) whose episodes are the
//!   session's parts: its user and assistant turns in order, `<role>: <text>`, split at turn
//!   boundaries so each part stays under the 64 KiB entry cap ([`PART_BYTES`]). A turn longer than
//!   a part is cut at character boundaries and counted. The parts go in as few calls as the 1 MiB
//!   and 256-entry caps allow, usually one.
//! - `startedAt` is the session's `haystack_dates` entry, read as UTC.
//! - The idempotency key is `bench:<question>:<position>:<session>:c<call>`: 13 haystacks repeat a
//!   session id, so the session's position in its haystack is part of the key.
//! - The receipt's record ids map to the session on the client side, so recall stays `concise`.
//! - The query is the question's distinct words, at most 32, as plain terms ([`query_terms`]).
//! - The hits are collapsed to sessions in rank order, each session at its first hit
//!   ([`collapse`]).

use std::collections::{BTreeMap, HashSet};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::BenchError;
use crate::longmemeval::Turn;

/// The `harness.name` every capture names.
pub const HARNESS: &str = "umbel-bench";
/// The most bytes of text one part holds: under `memory-capture`'s 64 KiB entry cap, with room
/// for secret masking, which can lengthen a match it replaces.
pub const PART_BYTES: usize = 60 * 1024;
/// The most bytes one capture call's input holds, as JSON: under the 1 MiB call cap.
pub const CALL_BYTES: usize = 1000 * 1024;
/// The most entries one capture call holds, `memory-capture`'s cap.
pub const CALL_ENTRIES: usize = 256;
/// The most terms a memory query holds.
pub const QUERY_TERMS: usize = 32;
/// The most characters a memory query holds.
pub const QUERY_CHARS: usize = 1024;
/// Every episode's subject. It is indexed and ranked, so it says nothing of the session.
pub const SUBJECT: &str = "Haystack session";
/// The hits one recall asks for.
pub const RECALL_LIMIT: u32 = 20;
/// The output budget one recall asks for, in bytes: `memory-recall`'s declared maximum, so twenty
/// concise hits fit and fewer are dropped (`RESULTS_LIMITED` is still counted).
pub const RECALL_BUDGET_BYTES: u64 = 64_000;

/// One part of a session: its text and the first and last turn it holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Part {
    /// The turns' text, `<role>: <text>`, separated by a blank line.
    pub text: String,
    /// The first and last turn, counting from 0.
    pub turns: [usize; 2],
}

/// A session split into parts.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Parts {
    /// The parts, in turn order. Empty for a session with no turns.
    pub parts: Vec<Part>,
    /// How many turns were longer than a part and were cut inside the turn.
    pub turns_cut: usize,
}

/// Splits a session's turns into parts of at most `cap` bytes, at turn boundaries where it can.
pub fn split_session(turns: &[Turn], cap: usize) -> Parts {
    let mut out = Parts::default();
    let mut text = String::new();
    let mut first = 0;
    let flush = |text: &mut String, first: usize, last: usize, out: &mut Parts| {
        if !text.is_empty() {
            out.parts.push(Part {
                text: std::mem::take(text),
                turns: [first, last],
            });
        }
    };
    for (index, turn) in turns.iter().enumerate() {
        let line = format!("{}: {}", turn.role, turn.content);
        if line.len() > cap {
            flush(&mut text, first, index.saturating_sub(1), &mut out);
            out.turns_cut += 1;
            for chunk in chunks(&line, cap) {
                out.parts.push(Part {
                    text: chunk.to_owned(),
                    turns: [index, index],
                });
            }
            first = index + 1;
            continue;
        }
        let joined = if text.is_empty() {
            line.len()
        } else {
            text.len() + 2 + line.len()
        };
        if joined > cap {
            flush(&mut text, first, index - 1, &mut out);
        }
        if text.is_empty() {
            first = index;
        } else {
            text.push_str("\n\n");
        }
        text.push_str(&line);
    }
    flush(&mut text, first, turns.len().saturating_sub(1), &mut out);
    out
}

/// `text` cut into pieces of at most `cap` bytes, at character boundaries.
fn chunks(text: &str, cap: usize) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let mut end = rest.len().min(cap.max(4));
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let (head, tail) = rest.split_at(end);
        out.push(head);
        rest = tail;
    }
    out
}

/// A `haystack_dates` entry, `2023/05/20 (Sat) 02:21`, as RFC 3339 in UTC: `2023-05-20T02:21:00Z`.
/// The dataset gives no zone; UTC is assumed, which shifts no session against another.
pub fn started_at(date: &str) -> Result<String, BenchError> {
    let invalid = || {
        BenchError::new(
            "DATASET_INVALID",
            format!("a haystack date is not `YYYY/MM/DD (Day) HH:MM`: `{date}`"),
            "Check that the file is the pinned longmemeval_s_cleaned.json",
        )
    };
    let mut fields = date.split_whitespace();
    let (Some(day), Some(weekday), Some(time), None) =
        (fields.next(), fields.next(), fields.next(), fields.next())
    else {
        return Err(invalid());
    };
    let numbers = |text: &str, sep: char, widths: &[usize]| -> Option<Vec<u32>> {
        let parts: Vec<&str> = text.split(sep).collect();
        (parts.len() == widths.len()
            && parts.iter().zip(widths).all(|(part, width)| {
                part.len() == *width && part.bytes().all(|b| b.is_ascii_digit())
            }))
        .then(|| parts.iter().filter_map(|part| part.parse().ok()).collect())
    };
    let ymd = numbers(day, '/', &[4, 2, 2]).ok_or_else(invalid)?;
    let hm = numbers(time, ':', &[2, 2]).ok_or_else(invalid)?;
    let weekday_ok = weekday.len() == 5 && weekday.starts_with('(') && weekday.ends_with(')');
    if !weekday_ok
        || !(1..=12).contains(&ymd[1])
        || !(1..=31).contains(&ymd[2])
        || hm[0] > 23
        || hm[1] > 59
    {
        return Err(invalid());
    }
    Ok(format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:00Z",
        ymd[0], ymd[1], ymd[2], hm[0], hm[1]
    ))
}

/// The capture's `session` label: the dataset's session id when it matches the contract's
/// pattern, `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, and otherwise `d-` and the first 32 hex digits
/// of its SHA-256. Every id in the pinned file matches.
pub fn session_label(session: &str) -> String {
    let mut bytes = session.bytes();
    let fits = session.len() <= 128
        && bytes.next().is_some_and(|b| b.is_ascii_alphanumeric())
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'));
    if fits {
        session.to_owned()
    } else {
        format!(
            "d-{}",
            &crate::hex(&Sha256::digest(session.as_bytes()))[..32]
        )
    }
}

/// One haystack session's place: its question, its position in the haystack and its id.
#[derive(Debug, Clone, Copy)]
pub struct SessionRef<'a> {
    /// The question's id.
    pub question: &'a str,
    /// The session's position in the haystack, from 0.
    pub position: usize,
    /// The dataset's session id.
    pub session: &'a str,
    /// The session's `haystack_dates` entry.
    pub date: &'a str,
}

/// The `memory-capture` inputs for one session's parts: one call, or more when the parts pass
/// the 1 MiB or 256-entry cap. Each input is one window of contract version 1.
pub fn capture_calls(at: SessionRef<'_>, parts: &[Part]) -> Result<Vec<Value>, BenchError> {
    let started = started_at(at.date)?;
    let label = session_label(at.session);
    // A constant subject: every evidence session id in longmemeval_s starts with `answer_` and no
    // distractor's does, so a subject that named the session would put the label in ranked text.
    let subject = SUBJECT;
    let envelope = |call: usize, episodes: Vec<Value>| {
        json!({
            "version": 1,
            "harness": { "name": HARNESS },
            "event": "manual",
            "session": label,
            "window": 0,
            "idempotencyKey": format!("bench:{}:{}:{label}:c{call}", at.question, at.position),
            "episodes": episodes,
        })
    };
    let mut calls = Vec::new();
    let mut episodes: Vec<Value> = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        let episode = json!({
            "subject": subject,
            "text": part.text,
            "startedAt": started,
            "part": index,
            "turns": part.turns,
        });
        episodes.push(episode);
        let size = serde_json::to_vec(&envelope(calls.len(), episodes.clone()))
            .map_or(usize::MAX, |bytes| bytes.len());
        if (size > CALL_BYTES || episodes.len() > CALL_ENTRIES) && episodes.len() > 1 {
            let last = episodes.pop().into_iter();
            calls.push(envelope(calls.len(), std::mem::take(&mut episodes)));
            episodes.extend(last);
        }
    }
    if !episodes.is_empty() {
        calls.push(envelope(calls.len(), episodes));
    }
    Ok(calls)
}

/// A question as a memory query: its distinct words, in order, at most [`QUERY_TERMS`] and
/// [`QUERY_CHARS`] characters, as plain terms. A word is a run of letters and digits, so no
/// character of the question is read as query syntax (`"`, `*`, `+`, `-` or a field prefix). The
/// second value says whether words were left out for either cap. `None` when the question has no
/// word that fits.
pub fn query_terms(question: &str) -> Option<(String, bool)> {
    let mut seen = HashSet::new();
    let mut words = Vec::new();
    let mut truncated = false;
    let mut used = 0;
    for word in question
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
    {
        if !seen.insert(word.to_lowercase()) {
            continue;
        }
        if words.len() == QUERY_TERMS {
            truncated = true;
            break;
        }
        // A word that would pass the character cap is left out, and a shorter one may follow.
        let chars = word.chars().count();
        if used + usize::from(used > 0) + chars > QUERY_CHARS {
            truncated = true;
            continue;
        }
        used += usize::from(used > 0) + chars;
        words.push(word);
    }
    (!words.is_empty()).then(|| (words.join(" "), truncated))
}

/// The `memory-recall` input for `query`.
pub fn recall_input(query: &str) -> Value {
    json!({ "query": query, "limit": RECALL_LIMIT })
}

/// The record ids a capture's receipt returned, read from its `data.records`.
pub fn receipt_records(data: &Value) -> Vec<String> {
    data.get("records")
        .and_then(Value::as_array)
        .map(|records| {
            records
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// Which sessions each record belongs to. A record id can belong to more than one session when
/// two sessions hold the same text, which the host stores once.
#[derive(Debug, Clone, Default)]
pub struct RecordSessions {
    sessions: BTreeMap<String, Vec<String>>,
}

impl RecordSessions {
    /// Records that `record` holds text of `session`.
    pub fn add(&mut self, record: &str, session: &str) {
        let sessions = self.sessions.entry(record.to_owned()).or_default();
        if !sessions.iter().any(|known| known == session) {
            sessions.push(session.to_owned());
        }
    }

    /// The sessions `record` holds text of, if any.
    pub fn get(&self, record: &str) -> Option<&[String]> {
        self.sessions.get(record).map(Vec::as_slice)
    }

    /// How many records are known.
    pub fn len(&self) -> usize {
        self.sessions.len()
    }

    /// Whether no record is known.
    pub fn is_empty(&self) -> bool {
        self.sessions.is_empty()
    }
}

/// A recall's hits collapsed to sessions.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Collapsed {
    /// The sessions in rank order, each at its first hit.
    pub sessions: Vec<String>,
    /// Hits whose record id no capture returned.
    pub unmapped: usize,
}

/// Collapses a recall's `data.hits` to sessions, in rank order.
pub fn collapse(data: &Value, records: &RecordSessions) -> Collapsed {
    let mut hits: Vec<(u64, &str)> = data
        .get("hits")
        .and_then(Value::as_array)
        .map(|hits| {
            hits.iter()
                .enumerate()
                .filter_map(|(index, hit)| {
                    let id = hit.get("id")?.as_str()?;
                    let rank = hit
                        .get("rank")
                        .and_then(Value::as_u64)
                        .unwrap_or(index as u64 + 1);
                    Some((rank, id))
                })
                .collect()
        })
        .unwrap_or_default();
    hits.sort_by_key(|(rank, _)| *rank);
    let mut out = Collapsed::default();
    let mut seen = HashSet::new();
    for (_, id) in hits {
        match records.get(id) {
            Some(sessions) => {
                for session in sessions {
                    if seen.insert(session.clone()) {
                        out.sessions.push(session.clone());
                    }
                }
            }
            None => out.unmapped += 1,
        }
    }
    out
}
