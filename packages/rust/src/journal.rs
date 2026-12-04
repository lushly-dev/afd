//! The command journal: an ordered, append-only record of executed commands.
//!
//! A journal records each command call (name, input, essential context and result) so it can be
//! audited, replayed to reproduce a session, or turned into a regression test. A
//! [`JournalRecorder`] set on a registry with
//! [`CommandRegistry::set_journal`](crate::CommandRegistry::set_journal) records entries, and
//! [`replay_journal`] plays them back. On disk, a journal is JSON Lines: one [`JournalEntry`] per
//! line (`spec/journal.md`), readable and writable by every AFD implementation.
//!
//! Journals never store secrets from the command context: an entry keeps the actor, the
//! interface, the trace ID and the values of the declared context fields marked `journal: true`
//! ([`crate::context_fields`]), plus a hash over those values and the names (never the values)
//! of the other context keys.
//!
//! [`MemoryJournalSink`] keeps a journal in memory. `FileJournalSink` (the `journal-file`
//! feature, on by default) appends to a JSON Lines file.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::sync::{Mutex, PoisonError};

use crate::actor::Actor;
use crate::commands::CommandContext;
use crate::result::CommandResult;

#[cfg(feature = "journal-file")]
mod file;
#[cfg(all(feature = "native", feature = "journal-file"))]
mod file_async;
#[cfg(feature = "journal-file-shared")]
mod file_shared;
mod recorder;
mod replay;
pub(crate) mod secret_scope;

#[cfg(feature = "journal-file")]
pub use file::FileJournalSink;
#[cfg(all(feature = "native", feature = "journal-file"))]
pub use file_async::AsyncFileJournalSink;
#[cfg(feature = "journal-file-shared")]
pub use file_shared::{JournalFileLock, JournalLockError};
pub(crate) use recorder::{iso_timestamp, off_tape, JournalContextState, Taping};
pub use recorder::{JournalRecorder, JournalRedactInfo};
pub use replay::{
    replay_journal, ReplayDifference, ReplayDifferenceKind, ReplayEntryReport,
    ReplayJournalOptions, ReplayReport, ReplayStatus,
};

/// Largest integer a JavaScript number represents exactly: the largest `seq` a journal holds.
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Most bytes of UTF-8 canonical JSON (object keys sorted, no whitespace, numbers as JavaScript
/// writes them; see [`canonical_context_json`]) a journaled context field value may take
/// (`spec/journal.md`, "Declared context fields"). A larger value is left out of
/// [`JournalEntry::context`] and named in [`JournalEntry::context_omitted`].
pub const MAX_JOURNAL_CONTEXT_BYTES: usize = 4096;

// ═══════════════════════════════════════════════════════════════════════════════
// ENTRY
// ═══════════════════════════════════════════════════════════════════════════════

/// The clock readings and random numbers a command's handler took from `context.clock` and
/// `context.random`, in the order it took them. Replay feeds them back so the handler sees the
/// same time and the same random numbers.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct JournalTape {
    /// Each `context.clock().now()` reading, in epoch milliseconds. Rust clocks read whole
    /// milliseconds; a TypeScript clock may record fractions, which replay truncates.
    #[serde(serialize_with = "numbers")]
    pub clock: Vec<f64>,
    /// Each `context.random().next()` value.
    #[serde(serialize_with = "numbers")]
    pub random: Vec<f64>,
    /// Set when the handler read more values than the recorder keeps; replay cannot restore
    /// the rest. Written only when `true`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub truncated: bool,
}

impl JournalTape {
    /// Whether the handler read nothing (an entry omits such a tape).
    pub fn is_empty(&self) -> bool {
        self.clock.is_empty() && self.random.is_empty() && !self.truncated
    }
}

/// Serialize `values` the way `JSON.stringify` does (`0`, not `0.0`).
fn numbers<S: serde::Serializer>(values: &[f64], serializer: S) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeSeq;

    struct Number(f64);
    impl Serialize for Number {
        fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            crate::wire::number(&self.0, serializer)
        }
    }

    let mut seq = serializer.serialize_seq(Some(values.len()))?;
    for value in values {
        seq.serialize_element(&Number(*value))?;
    }
    seq.end()
}

/// The parts of the command context a journal keeps besides the actor and trace ID.
///
/// The allowlist is the actor ([`JournalEntry::actor`]), the interface (here), the trace ID
/// ([`JournalEntry::trace_id`]) and the declared context fields marked `journal: true`
/// ([`JournalEntry::context`]). Nothing else from the context is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalContextDigest {
    /// `sha256:` and the hex SHA-256 of the canonical JSON of the actor, the interface, the
    /// trace ID, the entry's `context` and `contextOmitted` when it has them, and the sorted
    /// names of the context's other keys. Names only, never their values, so an auth token or
    /// a session never reaches the journal, not even hashed.
    pub hash: String,
    /// The interface that invoked the command (`context.interface`), such as `mcp`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interface: Option<String>,
}

/// One executed command in a journal.
///
/// Optional fields that are not set are omitted, never `null`. The fields serialize in the
/// order of `spec/journal.md`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEntry {
    /// Position in the journal, from 1, assigned by the sink. Increasing; gaps are allowed.
    pub seq: u64,
    /// When the command started, as an ISO 8601 string from `context.clock`.
    pub timestamp: String,
    /// `context.trace_id`, when the call had one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    /// The call's idempotency key (`spec/idempotency.md`, "The journal"), when it had one: a
    /// key a batch item or pipeline step derived (K4) is recorded as derived. Replay restores it
    /// as the engine's, so K2 does not refuse a derived one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    /// The command name.
    pub command: String,
    /// The validated input the handler received.
    pub input: Value,
    /// Who called: `kind`, and `id`, `label` and `onBehalfOf` when set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub actor: Option<Actor>,
    /// The context hash and the allowlisted interface.
    pub context_digest: JournalContextDigest,
    /// The values of the declared context fields marked `journal: true` that the call had, by
    /// field name. Omitted when there are none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<Map<String, Value>>,
    /// The names of such fields whose value was larger than [`MAX_JOURNAL_CONTEXT_BYTES`],
    /// sorted. Omitted when there are none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_omitted: Option<Vec<String>>,
    /// The call's effective output budget in bytes (`spec/output-budgets.md`, B8). Omitted when
    /// the call had none. Replay restores it as the call's ask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_budget: Option<u64>,
    /// The command result, metadata included.
    pub result: CommandResult<Value>,
    /// Duration of the call through the middleware chain, from `context.clock`.
    #[serde(serialize_with = "crate::wire::number")]
    pub duration_ms: f64,
    /// The clock and random values the handler read, for replay. Omitted when it read none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tape: Option<JournalTape>,
}

/// An entry before the sink assigns its [`JournalEntry::seq`]. The fields mean the same as
/// in [`JournalEntry`].
#[derive(Debug, Clone, PartialEq)]
pub struct JournalRecord {
    /// RFC 3339 UTC timestamp when execution finished.
    pub timestamp: String,
    /// Optional caller-provided trace identifier.
    pub trace_id: Option<String>,
    /// The call's idempotency key, when it had one.
    pub idempotency_key: Option<String>,
    /// Executed command name.
    pub command: String,
    /// Validated command input payload.
    pub input: Value,
    /// Caller actor, when recorded.
    pub actor: Option<Actor>,
    /// SHA-256 digest of the canonical context fields.
    pub context_digest: JournalContextDigest,
    /// Recorded declared context fields.
    pub context: Option<Map<String, Value>>,
    /// Declared context field names omitted from `context` (for size or redaction).
    pub context_omitted: Option<Vec<String>>,
    /// Output budget requested for this call, in bytes.
    pub output_budget: Option<u64>,
    /// Recorded command result envelope.
    pub result: CommandResult<Value>,
    /// Execution duration in milliseconds.
    pub duration_ms: f64,
    /// Clock and random values read by the handler, for deterministic replay.
    pub tape: Option<JournalTape>,
}

impl JournalRecord {
    /// The entry for this record at position `seq`.
    pub fn into_entry(self, seq: u64) -> JournalEntry {
        JournalEntry {
            seq,
            timestamp: self.timestamp,
            trace_id: self.trace_id,
            idempotency_key: self.idempotency_key,
            command: self.command,
            input: self.input,
            actor: self.actor,
            context_digest: self.context_digest,
            context: self.context,
            context_omitted: self.context_omitted,
            output_budget: self.output_budget,
            result: self.result,
            duration_ms: self.duration_ms,
            tape: self.tape,
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// SINKS
// ═══════════════════════════════════════════════════════════════════════════════

/// A range of entries to read, by `seq`. Both bounds are inclusive.
///
/// Build one with [`JournalRange::new`] (or [`JournalRange::all`], [`JournalRange::between`],
/// `Default`) and the chained setters; the struct is `#[non_exhaustive]`, so a later field is
/// not a breaking change:
///
/// ```rust
/// use afd::JournalRange;
///
/// // The journal's last entry, without reading the rest.
/// let last = JournalRange::new().last(1);
/// // At most 10 of the entries from seq 5 on, the last ones, in seq order.
/// let tail = JournalRange::new().from(5).last(10);
/// assert_eq!(tail.from, Some(5));
/// assert_eq!(last.last, Some(1));
/// ```
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub struct JournalRange {
    /// First `seq` to include. `None`: the start of the journal.
    pub from: Option<u64>,
    /// Last `seq` to include. `None`: the end of the journal.
    pub to: Option<u64>,
    /// At most this many entries: the last ones between `from` and `to`, still in `seq` order.
    /// `Some(1)` reads the journal's last entry, so a caller that wants its last `seq` need not
    /// read the rest; `Some(0)` reads none. `None`: every entry in the range.
    pub last: Option<u64>,
}

impl JournalRange {
    /// The whole journal; the same as [`JournalRange::all`] and `Default`.
    pub const fn new() -> Self {
        Self {
            from: None,
            to: None,
            last: None,
        }
    }

    /// The whole journal.
    pub const fn all() -> Self {
        Self::new()
    }

    /// Entries from `from` to `to`, inclusive.
    pub const fn between(from: u64, to: u64) -> Self {
        Self::new().from(from).to(to)
    }

    /// This range starting at `seq`, inclusive.
    #[must_use]
    pub const fn from(mut self, seq: u64) -> Self {
        self.from = Some(seq);
        self
    }

    /// This range ending at `seq`, inclusive.
    #[must_use]
    pub const fn to(mut self, seq: u64) -> Self {
        self.to = Some(seq);
        self
    }

    /// At most the last `n` entries of this range, still in `seq` order.
    #[must_use]
    pub const fn last(mut self, n: u64) -> Self {
        self.last = Some(n);
        self
    }

    /// Whether `seq` is between `from` and `to`. It ignores `last`, which depends on the
    /// other entries: [`JournalRange::select`] applies it.
    pub fn contains(&self, seq: u64) -> bool {
        self.from.is_none_or(|from| seq >= from) && self.to.is_none_or(|to| seq <= to)
    }

    /// The entries of `entries` (in `seq` order) that fall in the range: those between `from`
    /// and `to`, then at most the `last` of them.
    pub fn select(&self, entries: &[JournalEntry]) -> Vec<JournalEntry> {
        let selected = entries.iter().filter(|entry| self.contains(entry.seq));
        match self.last {
            None => selected.cloned().collect(),
            Some(last) => {
                let mut tail: Vec<JournalEntry> = selected
                    .rev()
                    .take(usize::try_from(last).unwrap_or(usize::MAX))
                    .cloned()
                    .collect();
                tail.reverse();
                tail
            }
        }
    }
}

/// Why a [`JournalSink`] operation or [`parse_journal`] failed.
#[derive(Debug, Clone, PartialEq, Eq)]
#[non_exhaustive]
pub enum JournalError {
    /// A journal line was not valid JSON or not a [`JournalEntry`].
    Parse {
        /// 1-based line number of the failing line.
        line: usize,
        /// Human-readable description of the parse error.
        message: String,
    },
    /// Underlying file or storage I/O failure.
    Io(String),
    /// A shared journal lock could not be acquired or did not match the sink.
    Lock(String),
    /// Any other sink-specific failure.
    Other(String),
}

impl JournalError {
    /// Wrap a storage or I/O message as [`Self::Io`].
    pub fn io(message: impl Into<String>) -> Self {
        Self::Io(message.into())
    }

    /// Wrap a custom sink error message as [`Self::Other`].
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other(message.into())
    }
}

impl std::fmt::Display for JournalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Parse { message, .. }
            | Self::Io(message)
            | Self::Lock(message)
            | Self::Other(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for JournalError {}

/// Storage for a journal: append entries and read them back in order.
///
/// The sink assigns `seq`, so a journal reopened after a restart continues its numbering.
/// Implementations: [`MemoryJournalSink`], and `FileJournalSink` (JSON Lines, the
/// `journal-file` feature).
#[async_trait]
pub trait JournalSink: Send + Sync {
    /// Append `record` with the next `seq` and return the stored entry.
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, JournalError>;

    /// Entries in `range`, in `seq` order.
    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError>;
}

/// A journal held in memory, for tests and short-lived sessions.
///
/// ```rust
/// use afd::{CommandRegistry, JournalRecorder, MemoryJournalSink};
/// use std::sync::Arc;
///
/// let journal = Arc::new(MemoryJournalSink::new());
/// let registry = CommandRegistry::new();
/// registry.set_journal(JournalRecorder::new(journal.clone()));
/// // ... execute commands, then read `journal.entries()`.
/// ```
#[derive(Debug, Default)]
pub struct MemoryJournalSink {
    entries: Mutex<Vec<JournalEntry>>,
}

impl MemoryJournalSink {
    /// An empty journal.
    pub fn new() -> Self {
        Self::default()
    }

    /// A journal that starts from `entries`, such as one read with [`parse_journal`].
    pub fn with_entries(entries: impl IntoIterator<Item = JournalEntry>) -> Self {
        let mut entries: Vec<JournalEntry> = entries.into_iter().collect();
        entries.sort_by_key(|entry| entry.seq);
        Self {
            entries: Mutex::new(entries),
        }
    }

    /// Every entry, in `seq` order.
    pub fn entries(&self) -> Vec<JournalEntry> {
        self.lock().clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<JournalEntry>> {
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[async_trait]
impl JournalSink for MemoryJournalSink {
    async fn append(&self, record: JournalRecord) -> Result<JournalEntry, JournalError> {
        let mut entries = self.lock();
        let seq = entries.last().map_or(0, |entry| entry.seq) + 1;
        let entry = record.into_entry(seq);
        entries.push(entry.clone());
        Ok(entry)
    }

    async fn read(&self, range: JournalRange) -> Result<Vec<JournalEntry>, JournalError> {
        Ok(range.select(&self.lock()))
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONTEXT DIGEST
// ═══════════════════════════════════════════════════════════════════════════════

/// `actor` with only the four [`Actor`] fields, or `None` when it is not an actor.
///
/// Use it on an actor that arrived as JSON: fields other than `kind`, `id`, `label` and
/// `onBehalfOf` are dropped.
pub fn journal_actor(actor: &Value) -> Option<Actor> {
    if !crate::actor::is_actor(actor) {
        return None;
    }
    serde_json::from_value(actor.clone()).ok()
}

/// `value` with object keys sorted at every level, so equal values give equal text whether or
/// not serde_json keeps insertion order.
fn sort_keys(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(sort_keys).collect()),
        Value::Object(object) => {
            let mut entries: Vec<(String, Value)> = object.into_iter().collect();
            entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            Value::Object(
                entries
                    .into_iter()
                    .map(|(key, value)| (key, sort_keys(value)))
                    .collect(),
            )
        }
        other => other,
    }
}

/// The names of the context keys that have a value, besides the allowlisted actor, interface
/// and trace ID, as TypeScript names them (`approval`, `clock`, `random`, `timeout` and each
/// `extra` key that is not `null`).
fn context_key_names(context: &CommandContext) -> Vec<String> {
    let mut names = BTreeSet::new();
    if context.timeout_ms.is_some() {
        names.insert("timeout".to_string());
    }
    if context.approval.is_some() {
        names.insert("approval".to_string());
    }
    if context.clock.is_some() {
        names.insert("clock".to_string());
    }
    if context.random.is_some() {
        names.insert("random".to_string());
    }
    // A `null` is no value (`spec/journal.md`, "Context digest").
    for (key, value) in &context.extra {
        if !value.is_null() && !matches!(key.as_str(), "actor" | "interface" | "traceId") {
            names.insert(key.clone());
        }
    }
    let mut names: Vec<String> = names.into_iter().collect();
    sort_as_javascript(&mut names);
    names
}

/// Sorts `names` as JavaScript's `sort` does, by UTF-16 code units: a character beyond U+FFFF
/// sorts before U+E000 to U+FFFF, unlike in Rust's byte order.
fn sort_as_javascript(names: &mut [String]) {
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

/// What an entry keeps of a call's declared context fields marked `journal: true`
/// (`spec/journal.md`, "Declared context fields"), from [`journal_context_fields`].
#[derive(Debug, Clone, Default, PartialEq)]
pub struct JournalContextFields {
    /// The kept values, by field name ([`JournalEntry::context`]).
    pub context: Option<Map<String, Value>>,
    /// The names of the values too large to keep, sorted ([`JournalEntry::context_omitted`]).
    pub context_omitted: Option<Vec<String>>,
}

/// The values of the context fields `names` (those declared `journal: true`) that `context`
/// has in [`CommandContext::extra`], as an entry keeps them. A `null` value counts as none.
///
/// Each value is kept with its object keys sorted. A value whose canonical JSON
/// ([`canonical_context_json`]) is larger than [`MAX_JOURNAL_CONTEXT_BYTES`] is left out and its
/// name listed in `context_omitted` instead. Both members are `None` when empty.
pub fn journal_context_fields<I, S>(context: &CommandContext, names: I) -> JournalContextFields
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let names: BTreeSet<String> = names
        .into_iter()
        .map(|name| name.as_ref().to_string())
        .collect();
    let mut names: Vec<String> = names.into_iter().collect();
    // `contextOmitted` lists the names in JavaScript's order.
    sort_as_javascript(&mut names);
    let mut kept = Map::new();
    let mut omitted = Vec::new();
    for name in names {
        let Some(value) = context.extra.get(&name).filter(|value| !value.is_null()) else {
            continue;
        };
        if canonical_context_json(value).len() > MAX_JOURNAL_CONTEXT_BYTES {
            omitted.push(name);
        } else {
            kept.insert(name, sort_keys(value.clone()));
        }
    }
    JournalContextFields {
        context: (!kept.is_empty()).then_some(kept),
        context_omitted: (!omitted.is_empty()).then_some(omitted),
    }
}

/// The canonical JSON of a context field's value, whose UTF-8 length the journal compares with
/// [`MAX_JOURNAL_CONTEXT_BYTES`] (`spec/journal.md`, "Declared context fields"): object keys
/// sorted (by UTF-16 code units, as JavaScript sorts), no whitespace, and strings and numbers as
/// JavaScript's `JSON.stringify` writes them (`1.0` is `1`, `1e20` is `100000000000000000000`,
/// `-0` is `0`). An integer that a 64-bit float cannot hold exactly is written as the nearest
/// float, as JavaScript reads it (`99999999999999999` is `100000000000000000`), so every
/// language measures a value the same way.
pub fn canonical_context_json(value: &Value) -> String {
    crate::canonical::nearest(value)
}

/// The [`JournalContextDigest`] of `context`.
///
/// The hash covers the actor, the interface, the trace ID and the sorted names of every other
/// context key that has a value (`spec/journal.md`). Values outside the allowlist never enter
/// the hash or the digest. A context built like a TypeScript one (clock and random set, no
/// other key) hashes the same as in TypeScript.
///
/// For an entry that keeps declared context fields, use [`create_context_digest_with_fields`].
pub fn create_context_digest(context: &CommandContext) -> JournalContextDigest {
    create_context_digest_with_fields(context, &JournalContextFields::default())
}

/// The [`JournalContextDigest`] of `context` for an entry that keeps `journaled`.
///
/// The hashed object gains `journaled`'s `context` and `contextOmitted` members, when set, and
/// the names they hold leave the key list (`spec/journal.md`, "Context digest"). It also gains
/// `outputBudget` when the context has an effective output budget
/// ([`CommandContext::output_budget`]), and `idempotencyKey` when it carries an idempotency key
/// ([`CommandContext::idempotency_key`]). With none of them set it is [`create_context_digest`].
pub fn create_context_digest_with_fields(
    context: &CommandContext,
    journaled: &JournalContextFields,
) -> JournalContextDigest {
    let interface = context
        .interface
        .map(|interface| interface.as_str().to_string());
    let recorded: BTreeSet<&str> = journaled
        .context
        .iter()
        .flat_map(Map::keys)
        .chain(journaled.context_omitted.iter().flatten())
        .map(String::as_str)
        .collect();
    let keys: Vec<String> = context_key_names(context)
        .into_iter()
        .filter(|name| !recorded.contains(name.as_str()))
        .collect();
    let mut canonical = serde_json::json!({
        "actor": context.actor,
        "interface": interface,
        "keys": keys,
        "traceId": context.trace_id,
    });
    if let Some(values) = &journaled.context {
        canonical["context"] = Value::Object(values.clone());
    }
    if let Some(omitted) = &journaled.context_omitted {
        canonical["contextOmitted"] = serde_json::json!(omitted);
    }
    // The effective output budget (`spec/output-budgets.md`, B8). It is a field of the context,
    // not a key in `extra`, so it is never among `keys`; a call without one hashes as before.
    if let Some(budget) = context.output_budget {
        canonical["outputBudget"] = serde_json::json!(budget);
    }
    // The idempotency key is hashed as a member (`spec/journal.md`, "Context digest"). It is a
    // field of the context too, never among `keys`.
    if let Some(key) = &context.idempotency_key {
        canonical["idempotencyKey"] = serde_json::json!(key);
    }
    // Canonical JSON as TypeScript writes it: keys by UTF-16 code units, numbers as JavaScript
    // writes them.
    let text = crate::canonical::nearest(&canonical);
    let digest = Sha256::digest(text.as_bytes());
    let hex: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    JournalContextDigest {
        hash: format!("sha256:{hex}"),
        interface,
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// JSON LINES
// ═══════════════════════════════════════════════════════════════════════════════

/// `value` as an entry, when it has the shape of one.
fn entry_from_value(value: Value) -> Option<JournalEntry> {
    let entry: JournalEntry = serde_json::from_value(value).ok()?;
    (entry.seq >= 1
        && entry.seq <= MAX_SAFE_INTEGER
        && entry.duration_ms.is_finite()
        && entry
            .output_budget
            .is_none_or(|budget| (1..=MAX_SAFE_INTEGER).contains(&budget)))
    .then_some(entry)
}

/// Whether `value` has the shape of a [`JournalEntry`].
pub fn is_journal_entry(value: &Value) -> bool {
    entry_from_value(value.clone()).is_some()
}

/// One JSON Lines line for `entry`, without the trailing newline.
pub fn serialize_journal_entry(entry: &JournalEntry) -> String {
    // serde_json escapes newlines inside strings, so the line holds the whole entry.
    serde_json::to_string(entry).expect("journal entries serialize")
}

/// A JSON Lines journal for `entries`: one line each, every line ending in `\n`.
pub fn serialize_journal(entries: &[JournalEntry]) -> String {
    entries
        .iter()
        .map(|entry| serialize_journal_entry(entry) + "\n")
        .collect()
}

/// The entries of a JSON Lines journal, in file order. Blank lines are skipped; `\r\n` line
/// endings are accepted.
///
/// Entries compare with TypeScript's as JSON values. The text differs only in key order:
/// without serde_json's `preserve_order` feature, objects inside `input` and `result` are
/// written with sorted keys, and the result's fields follow [`CommandResult`]'s order.
///
/// # Errors
/// Returns a message naming the line when a line is not JSON or not a [`JournalEntry`].
pub fn parse_journal(text: &str) -> Result<Vec<JournalEntry>, JournalError> {
    let mut entries = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.trim().is_empty() {
            continue;
        }
        let line_no = index + 1;
        let value: Value = serde_json::from_str(line).map_err(|error| JournalError::Parse {
            line: line_no,
            message: format!("Journal line {line_no} is not valid JSON: {error}"),
        })?;
        let entry = entry_from_value(value).ok_or_else(|| JournalError::Parse {
            line: line_no,
            message: format!("Journal line {line_no} is not a journal entry"),
        })?;
        entries.push(entry);
    }
    Ok(entries)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod secret_tests;
