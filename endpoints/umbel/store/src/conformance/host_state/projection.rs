//! The suite's own [`Projection`]: a journal entry is `{ "seq", "ms", "space"?, "access"?,
//! "payload" }` and its event `{ "version": 1, "seq", "journalSeq", "space", "access"? }`, so the
//! `state_events` cases know what every line says without the host's journal entries.

use std::any::Any;
use std::sync::Arc;

use serde_json::{Value, json};

use crate::state::{EventView, JournalAppend, JournalEntryView, LineError, Projection};

/// The journal `seq` at which a state child's projection stops, building that entry's event,
/// until it is killed.
pub(super) const ENV_PAUSE_AT: &str = "UMBEL_SUITE_PAUSE_AT";
/// What a projection stopped there says.
pub(super) const PAUSED_LINE: &str = "UMBEL-PAUSED";

/// The entries' time.
pub(super) const ENTRY_MS: i64 = 1_795_946_400_000;

struct SuiteProjection;

/// A stored entry as the suite reads it.
pub(super) struct SuiteEntry(pub(super) Value);

/// A stored event as the suite reads it, with its line.
pub(super) struct SuiteEvent {
    pub(super) line: String,
    seq: u64,
    journal_seq: u64,
    space: Option<String>,
    access: Option<Vec<String>>,
}

fn number(value: &Value, name: &str) -> Option<u64> {
    value.get(name).and_then(Value::as_u64)
}

impl JournalEntryView for SuiteEntry {
    fn seq(&self) -> u64 {
        number(&self.0, "seq").unwrap_or(0)
    }

    fn timestamp_ms(&self) -> Option<i64> {
        self.0.get("ms").and_then(Value::as_i64)
    }

    fn trace_id(&self) -> Option<&str> {
        self.0.get("traceId").and_then(Value::as_str)
    }

    fn space(&self) -> Option<String> {
        self.0
            .get("space")
            .and_then(Value::as_str)
            .map(str::to_owned)
    }

    fn event(&self, space: &str, seq: u64) -> Result<String, LineError> {
        // A catch-up child stops here, mid-projection, at the entry the parent names.
        if std::env::var(ENV_PAUSE_AT)
            .ok()
            .and_then(|n| n.parse::<u64>().ok())
            == Some(self.seq())
        {
            let _ = crate::conformance::v4::say(&format!("{PAUSED_LINE} {}", self.seq()));
            std::thread::sleep(std::time::Duration::from_secs(600));
        }
        let mut event = json!({
            "version": 1,
            "seq": seq,
            "journalSeq": self.seq(),
            "space": space,
        });
        if let Some(access) = self.0.get("access") {
            event["access"] = access.clone();
        }
        Ok(event.to_string())
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

impl EventView for SuiteEvent {
    fn seq(&self) -> u64 {
        self.seq
    }

    fn journal_seq(&self) -> u64 {
        self.journal_seq
    }

    fn access(&self) -> Option<&[String]> {
        self.access.as_deref()
    }

    fn space(&self) -> Option<&str> {
        self.space.as_deref()
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

impl Projection for SuiteProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        let value: Value =
            serde_json::from_slice(line).map_err(|error| format!("is not valid JSON: {error}"))?;
        if number(&value, "seq").is_none() {
            return Err("is not a journal entry".to_owned());
        }
        Ok(Box::new(SuiteEntry(value)))
    }

    fn timestamp_ms(&self, line: &[u8]) -> Option<i64> {
        serde_json::from_slice::<Value>(line)
            .ok()?
            .get("ms")
            .and_then(Value::as_i64)
    }

    fn event(&self, line: &[u8]) -> Result<Box<dyn EventView>, LineError> {
        let value: Value = serde_json::from_slice(line)
            .map_err(|error| LineError::Damaged(format!("is not JSON: {error}")))?;
        if number(&value, "version") != Some(1) {
            return Err(LineError::UpgradeRequired(
                "is not a version 1 event; upgrade to read it.".to_owned(),
            ));
        }
        let (Some(seq), Some(journal_seq)) = (number(&value, "seq"), number(&value, "journalSeq"))
        else {
            return Err(LineError::Damaged(
                "is not an event: no seq or journalSeq".to_owned(),
            ));
        };
        let space = value
            .get("space")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let access = value.get("access").and_then(Value::as_array).map(|tokens| {
            tokens
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
        Ok(Box::new(SuiteEvent {
            line: String::from_utf8_lossy(line).into_owned(),
            seq,
            journal_seq,
            space,
            access,
        }))
    }
}

/// The projection every state factory is given.
#[must_use]
pub fn suite_projection() -> Arc<dyn Projection> {
    Arc::new(SuiteProjection)
}

/// An entry with `payload`, projecting into `space` when it is `Some`, readable by `access`
/// when it is `Some` (every reader of the space otherwise).
pub(super) fn entry(payload: &str, space: Option<&str>, access: Option<&[&str]>) -> JournalAppend {
    let payload = payload.to_owned();
    let named = space.map(str::to_owned);
    let access: Option<Vec<String>> = access.map(|a| a.iter().map(|t| (*t).to_owned()).collect());
    JournalAppend::new(
        move |seq| {
            let mut value = json!({ "seq": seq, "ms": ENTRY_MS, "payload": payload });
            if let Some(space) = &named {
                value["space"] = Value::String(space.clone());
            }
            if let Some(access) = &access {
                value["access"] = json!(access);
            }
            value.to_string()
        },
        space.map(str::to_owned),
    )
}

/// An event's line, as the log stored it.
pub(super) fn line_of(event: Box<dyn EventView>) -> String {
    event
        .into_any()
        .downcast::<SuiteEvent>()
        .map_or_else(|_| "<not the suite's event>".to_owned(), |e| e.line)
}

/// An entry's payload.
pub(super) fn payload_of(entry: Box<dyn JournalEntryView>) -> (u64, Option<String>, String) {
    let seq = entry.seq();
    let space = entry.space();
    let payload = entry
        .into_any()
        .downcast::<SuiteEntry>()
        .ok()
        .and_then(|e| {
            e.0.get("payload")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_default();
    (seq, space, payload)
}
