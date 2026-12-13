//! The event, version 5 (`schemas/event.v5.json`; the phase 7 specification, section 1; D259): a
//! projection of one journal entry, carrying a provenance envelope version 5. Versions 0 to 4
//! collapsed into it. An entry projects only when the host that journaled it stamped version 5;
//! one stamped with an older version, or unstamped (version 0), is refused naming `umbel
//! workspace migrate`, which moves the journal and the event streams to version 5.

use super::cursor::Cursor;
use crate::middleware::{EVENT_VERSION_KEY, MUTATION_KEY, SPACE_KEY};
use crate::provenance::Envelope;
use crate::workspace::SpaceId;
use afd::{Actor, JournalEntry};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use umbel_store::state::LineError;

pub use crate::versions::EVENT_VERSION;

/// The `result.metadata` key a command sets to name the record it wrote.
pub const RECORD_KEY: &str = "dev.umbel/record";

/// The record a command wrote.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordRef {
    /// What kind of record.
    pub kind: String,
    /// The record's id.
    pub id: String,
    /// The record's version, when the command reported one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<Value>,
}

impl RecordRef {
    /// `{ kind, id, version? }` from a command's metadata value; anything else is `None`.
    fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let text = |name: &str| {
            object
                .get(name)
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
                .map(str::to_owned)
        };
        let version = object
            .get("version")
            .filter(|version| version.is_string() || version.is_i64() || version.is_u64())
            .cloned();
        Some(Self {
            kind: text("kind")?,
            id: text("id")?,
            version,
        })
    }
}

/// The `result.metadata` key the plugin gate sets to the store revisions a call wrote (phase 2
/// specification, section 3.3 rule 6).
pub(crate) const CHANGES_KEY: &str = "dev.umbel/changes";

/// The store a `changes` range belongs to. Absent means the document store; memory revisions are a
/// sequence of their own.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangesStore {
    /// The memory store (phase 3).
    Memory,
}

/// The store revisions one call wrote: the lowest and highest, and how many.
/// Other processes may write between them, so `to_rev - from_rev + 1` can exceed `count`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    /// The store, when it is not the document store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store: Option<ChangesStore>,
    /// The lowest revision the call wrote.
    pub from_rev: u64,
    /// The highest.
    pub to_rev: u64,
    /// How many revisions the call wrote.
    pub count: u64,
}

impl Changes {
    /// `{ store?, fromRev, toRev, count }` from the gate's stamp; a `store` other than `memory`
    /// makes the range unreadable.
    fn from_value(value: &Value) -> Option<Self> {
        let object = value.as_object()?;
        let number = |name: &str| object.get(name)?.as_u64().filter(|n| *n >= 1);
        let store = match object.get("store") {
            Some(store) => match store.as_str() {
                Some("memory") => Some(ChangesStore::Memory),
                _ => return None,
            },
            _ => None,
        };
        let changes = Self {
            store,
            from_rev: number("fromRev")?,
            to_rev: number("toRev")?,
            count: number("count")?,
        };
        (changes.from_rev <= changes.to_rev).then_some(changes)
    }
}

/// One line of a space's event stream.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    /// [`EVENT_VERSION`].
    pub version: u32,
    /// `<space>:<seq>`, unique in the deployment.
    pub id: String,
    /// The space.
    pub space: String,
    /// Per space, from 1, increasing by 1.
    pub seq: u64,
    /// The cursor that resumes after this event.
    pub cursor: String,
    /// The journal entry's `seq`.
    pub journal_seq: u64,
    /// The command, copied from the journal entry.
    pub command: String,
    /// When the command started, copied from the journal entry.
    pub timestamp: String,
    /// The call's trace id, when it had one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    /// Who called, when the entry has an actor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<Actor>,
    /// The record the command named, or `null`.
    pub record: Option<RecordRef>,
    /// The store revisions the call wrote, when it wrote any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<Changes>,
    /// Where the record came from.
    pub provenance: Envelope,
}

impl Event {
    /// The event for journal entry `entry`, number `seq` of `space`, or why it cannot be one: an
    /// entry the journaling host stamped with another event version than [`EVENT_VERSION`], or
    /// left unstamped, is refused, naming the migrator for an older one and the upgrade for a
    /// newer one.
    ///
    /// # Errors
    /// The problem, worded to follow "journal entry N cannot be event M: ": an entry of a retired
    /// version is [`LineError::MigrationRequired`] and one of a newer version [`LineError::UpgradeRequired`].
    pub fn from_entry(entry: &JournalEntry, space: &SpaceId, seq: u64) -> Result<Self, LineError> {
        let extra = entry
            .result
            .metadata
            .as_ref()
            .map(|metadata| &metadata.extra);
        let stamped = extra
            .and_then(|extra| extra.get(EVENT_VERSION_KEY))
            .and_then(Value::as_u64)
            .unwrap_or(0);
        if stamped != u64::from(EVENT_VERSION) {
            return Err(if stamped < u64::from(EVENT_VERSION) {
                LineError::MigrationRequired(format!(
                    "it is event version {stamped}, which this umbel no longer reads; run `umbel workspace migrate backup=<dir>` to move the journal to event version {EVENT_VERSION}"
                ))
            } else {
                LineError::UpgradeRequired(format!(
                    "it is event version {stamped}, newer than this umbel reads ({EVENT_VERSION}); upgrade umbel"
                ))
            });
        }
        let changes = extra
            .and_then(|extra| extra.get(CHANGES_KEY))
            .and_then(Changes::from_value);
        let record = extra
            .and_then(|extra| extra.get(RECORD_KEY))
            .and_then(RecordRef::from_value);
        Ok(Self {
            version: EVENT_VERSION,
            id: format!("{space}:{seq}"),
            space: space.to_string(),
            seq,
            cursor: Cursor::new(space.clone(), seq).to_string(),
            journal_seq: entry.seq,
            command: entry.command.clone(),
            timestamp: entry.timestamp.clone(),
            trace_id: entry.trace_id.clone(),
            actor: entry.actor.clone(),
            record,
            changes,
            provenance: Envelope::from_entry(entry, space.as_str()),
        })
    }

    /// The line this event is stored as, without the newline.
    pub fn to_line(&self) -> String {
        // Plain data with string keys: serialization cannot fail.
        serde_json::to_string(self).unwrap_or_default()
    }
}

/// The space of a journal entry that becomes an event, or `None`: a success whose result the
/// event stamp marked `dev.umbel/mutation = true`, in a space the stamp named.
pub(crate) fn candidate_space(result: &afd::CommandResult<Value>) -> Option<SpaceId> {
    if !result.success {
        return None;
    }
    let extra = &result.metadata.as_ref()?.extra;
    if extra.get(MUTATION_KEY) != Some(&Value::Bool(true)) {
        return None;
    }
    SpaceId::parse(extra.get(SPACE_KEY)?.as_str()?).ok()
}
