//! A projection for this module's unit tests: an entry is `{ "seq", "ms"?, "space"?, "access"?,
//! ... }` and its event `{ "version": 1, "seq", "journalSeq", "space", "access"? }`; an event of
//! `version` above 1 is one this "host" cannot read. The host's real projection is AFD's journal
//! entry and the host's event.

use std::any::Any;
use std::sync::Arc;

use serde_json::{Value, json};
use umbel_store::state::{EventView, JournalAppend, JournalEntryView, LineError, Projection};

pub(crate) struct TestProjection;

pub(crate) struct TestEntry(pub(crate) Value);

pub(crate) struct TestEvent {
    pub(crate) value: Value,
    access: Option<Vec<String>>,
}

fn number(value: &Value, name: &str) -> Option<u64> {
    value.get(name).and_then(Value::as_u64)
}

impl JournalEntryView for TestEntry {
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

    fn event(&self, space: &str, seq: u64) -> Result<String, String> {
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

impl EventView for TestEvent {
    fn seq(&self) -> u64 {
        number(&self.value, "seq").unwrap_or(0)
    }

    fn journal_seq(&self) -> u64 {
        number(&self.value, "journalSeq").unwrap_or(0)
    }

    fn access(&self) -> Option<&[String]> {
        self.access.as_deref()
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any + Send> {
        self
    }
}

impl Projection for TestProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        let value: Value =
            serde_json::from_slice(line).map_err(|error| format!("is not valid JSON: {error}"))?;
        if number(&value, "seq").is_none() {
            return Err("is not a journal entry".to_owned());
        }
        Ok(Box::new(TestEntry(value)))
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
        match number(&value, "version") {
            Some(0 | 1) => {}
            other => {
                return Err(LineError::Unreadable(format!(
                    "is event version {}; upgrade to read it.",
                    other.map_or_else(|| "unknown".to_owned(), |version| version.to_string())
                )));
            }
        }
        if number(&value, "seq").is_none() || number(&value, "journalSeq").is_none() {
            return Err(LineError::Damaged(
                "is not an event: no seq or journalSeq".to_owned(),
            ));
        }
        let access = value.get("access").and_then(Value::as_array).map(|tokens| {
            tokens
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        });
        Ok(Box::new(TestEvent { value, access }))
    }
}

/// The projection, shared.
pub(crate) fn projection() -> Arc<dyn Projection> {
    Arc::new(TestProjection)
}

/// An entry with `payload`, projecting into `space` when it is `Some`.
pub(crate) fn entry(payload: &str, space: Option<&str>) -> JournalAppend {
    let payload = payload.to_owned();
    let named = space.map(str::to_owned);
    JournalAppend::new(
        move |seq| {
            let mut value = json!({ "seq": seq, "ms": 1_767_225_600_000_i64, "payload": payload });
            if let Some(space) = &named {
                value["space"] = Value::String(space.clone());
            }
            value.to_string()
        },
        space.map(str::to_owned),
    )
}

/// [`TestProjection`] reading every event a `space` token admits as `principal:human:ada`'s
/// alone: another rule for the same lines, under epoch `narrowed` (#3415).
pub(crate) struct NarrowedProjection;

impl Projection for NarrowedProjection {
    fn entry(&self, line: &[u8]) -> Result<Box<dyn JournalEntryView>, String> {
        TestProjection.entry(line)
    }

    fn event(&self, line: &[u8]) -> Result<Box<dyn EventView>, LineError> {
        let mut event = TestProjection
            .event(line)?
            .into_any()
            .downcast::<TestEvent>()
            .map_err(|_| LineError::Damaged("not a test event".to_owned()))?;
        if event
            .access
            .as_ref()
            .is_some_and(|tokens| tokens.iter().any(|token| token == "space"))
        {
            event.access = Some(vec!["principal:human:ada".to_owned()]);
        }
        Ok(event)
    }

    fn epoch(&self) -> &str {
        "narrowed"
    }
}
