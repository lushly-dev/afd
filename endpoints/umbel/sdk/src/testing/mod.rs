//! In-memory test harness for Umbel plugins (feature `testing`, phase 7 specification section 5.1).
//!
//! [`TestCxBuilder`] builds a [`TestCx`] wrapping a [`Cx`] backed by [`TestServices`], an
//! in-memory implementation of every grant family trait ([`AllServices`](crate::AllServices)).
//! Plugin unit tests can exercise handlers, spaces, packs, configuration, a fixed clock,
//! deterministic randomness, documents, records, search indexes, graphs, and memory without
//! depending on the host crate.
//!
//! ```
//! use serde_json::json;
//! use umbel_sdk::testing::TestCx;
//! use umbel_sdk::{Cx, Outcome, Plugin, success};
//!
//! struct Greeter;
//!
//! impl Plugin for Greeter {
//!     fn manifest(&self) -> &'static str {
//!         "manifest_version = 9\nprotocol = 1\n"
//!     }
//!
//!     fn handle(&self, _name: &str, _input: serde_json::Value, cx: &mut Cx) -> Outcome {
//!         let prefix = cx.config().ok().and_then(|c| c["prefix"].as_str().map(str::to_owned));
//!         let now = cx.now_ms().unwrap_or(0);
//!         success(json!({ "prefix": prefix, "now": now }))
//!     }
//! }
//!
//! let mut cx = TestCx::builder()
//!     .space("main")
//!     .config(json!({ "prefix": "Hello" }))
//!     .clock_ms(1_700_000_000_000)
//!     .build();
//!
//! let out = Greeter.handle("greeter-say", json!({}), &mut cx);
//! assert!(out.is_success());
//! assert_eq!(out.as_value()["data"]["prefix"], "Hello");
//! assert_eq!(out.as_value()["data"]["now"], 1_700_000_000_000_i64);
//! ```

mod documents;
mod index_graph;
mod memory;
#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet};
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::{Value, json};
use umbel_store::lane::{Affirmation, Evidence, OwnCollection};
use umbel_store::memory::{MemoryChange, MemoryReceipt};
use umbel_store::{
    AccessSet, Assurance, Change, ContentHash, DocGraph, DocId, Document, Expect, IndexChunk,
    MemoryRecord, Page, ReaderFilter, Record, Rev, StoreError, check_relative_path, validate_token,
};

use crate::cx::not_granted;
use crate::{
    CallContext, ClockServices, CollectionInfo, ConfigServices, ContentEntry, ContentServices,
    ContentWriteServices, Cx, DeriveServices, EventServices, HostError, Level, LogServices,
    MaintenanceServices, PackServices, PersonDecision, RandomServices, Reader, ReaderServices,
    WalCheckpoint,
};

/// Default fixed clock value in epoch milliseconds (`2023-11-14T22:13:20.000Z`).
pub const DEFAULT_CLOCK_MS: i64 = 1_700_000_000_000;

pub(crate) fn lock_state(state: &Mutex<TestState>) -> MutexGuard<'_, TestState> {
    state
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub(crate) fn store_error_to_host(error: StoreError) -> HostError {
    match error {
        StoreError::Invalid(m) => HostError::Invalid(m),
        StoreError::NotFound => HostError::NotFound("not found".to_owned()),
        StoreError::Conflict { current } => HostError::Conflict { current },
        StoreError::TooLarge(m) => HostError::TooLarge(m),
        StoreError::Busy => HostError::Busy("store is busy".to_owned()),
        StoreError::Corrupt(m) => HostError::Corrupt(m),
        other => HostError::Io(other.to_string()),
    }
}

#[derive(Debug, Clone)]
pub(crate) struct StoredContentFile {
    pub(crate) bytes: Vec<u8>,
    pub(crate) mtime_ms: i64,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredOwnMark {
    pub(crate) content_hash: ContentHash,
    pub(crate) speaker: Option<String>,
    pub(crate) marked_at: String,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredRecord {
    pub(crate) record: Record,
    pub(crate) created_at: String,
    pub(crate) evidence: Option<Evidence>,
    pub(crate) affirmed: Option<Affirmation>,
    /// Whether a put that only a declared kind takes has written it: the host keeps such a
    /// record's access set whatever a later put says.
    pub(crate) declared: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredChange {
    pub(crate) change: Change,
    pub(crate) access: Option<AccessSet>,
}

#[derive(Debug, Clone)]
pub(crate) struct StoredMemoryChange {
    pub(crate) change: MemoryChange,
    pub(crate) access: AccessSet,
}

#[derive(Debug, Default)]
pub(crate) struct SpaceState {
    pub(crate) collections: Vec<CollectionInfo>,
    pub(crate) own_collections: Vec<OwnCollection>,
    pub(crate) content: BTreeMap<String, BTreeMap<String, StoredContentFile>>,
    pub(crate) reader_tokens: Option<Vec<String>>,
    pub(crate) principal_tokens: BTreeMap<String, Vec<String>>,
    pub(crate) rev: Rev,
    pub(crate) documents: BTreeMap<DocId, Document>,
    pub(crate) own_marks: BTreeMap<DocId, StoredOwnMark>,
    pub(crate) records: BTreeMap<(String, String), StoredRecord>,
    pub(crate) changes: Vec<StoredChange>,
    pub(crate) sealed_tokens: BTreeMap<(String, String), Rev>,
    pub(crate) sealed_by_rev: BTreeMap<(String, Rev), String>,
    pub(crate) sealed_counter: u64,
    pub(crate) index_applied: Rev,
    pub(crate) index_chunks: BTreeMap<DocId, Vec<IndexChunk>>,
    pub(crate) index_writer_held: bool,
    pub(crate) graph_applied: Rev,
    pub(crate) graph_contributions: BTreeMap<DocId, DocGraph>,
    pub(crate) memory_rev: Rev,
    pub(crate) memory_records: BTreeMap<String, Vec<MemoryRecord>>,
    pub(crate) memory_changes: Vec<StoredMemoryChange>,
    /// By owner, authority and key.
    pub(crate) memory_idempotency: BTreeMap<(String, String, String), MemoryReceipt>,
    pub(crate) events: Vec<Value>,
    pub(crate) checkpoints: u64,
    pub(crate) wal_truncations: u64,
}

#[derive(Debug)]
pub(crate) struct TestState {
    pub(crate) namespace: String,
    pub(crate) config: Value,
    pub(crate) packs: BTreeMap<String, BTreeMap<String, Vec<u8>>>,
    pub(crate) clock_ms: i64,
    pub(crate) random_values: Vec<f64>,
    pub(crate) random_index: usize,
    pub(crate) logs: Vec<(Level, String)>,
    pub(crate) allowed_grants: Option<BTreeSet<String>>,
    pub(crate) memory_writers: BTreeSet<String>,
    pub(crate) agents_may_share: bool,
    pub(crate) denied_grants: BTreeSet<String>,
    pub(crate) spaces: BTreeMap<String, SpaceState>,
}

impl Default for TestState {
    fn default() -> Self {
        Self {
            namespace: "test".to_owned(),
            config: json!({}),
            packs: BTreeMap::new(),
            clock_ms: DEFAULT_CLOCK_MS,
            random_values: Vec::new(),
            random_index: 0,
            logs: Vec::new(),
            allowed_grants: None,
            memory_writers: BTreeSet::new(),
            agents_may_share: false,
            denied_grants: BTreeSet::new(),
            spaces: BTreeMap::new(),
        }
    }
}

impl TestState {
    pub(crate) fn has_grant(&self, grant: &str) -> bool {
        !self.denied_grants.contains(grant)
            && self
                .allowed_grants
                .as_ref()
                .is_none_or(|allowed| allowed.contains(grant))
    }

    pub(crate) fn check_grant(&self, grant: &str) -> Result<(), HostError> {
        if self.has_grant(grant) {
            Ok(())
        } else {
            not_granted(grant)
        }
    }

    pub(crate) fn check_any_grant(&self, grants: &[&str], primary: &str) -> Result<(), HostError> {
        if grants.iter().any(|g| self.has_grant(g)) {
            Ok(())
        } else {
            not_granted(primary)
        }
    }

    pub(crate) fn space(&self, name: &str) -> Result<&SpaceState, HostError> {
        self.spaces
            .get(name)
            .ok_or_else(|| HostError::NotFound(format!("no space `{name}`")))
    }

    pub(crate) fn space_mut(&mut self, name: &str) -> Result<&mut SpaceState, HostError> {
        self.spaces
            .get_mut(name)
            .ok_or_else(|| HostError::NotFound(format!("no space `{name}`")))
    }

    pub(crate) fn now_instant(&self) -> String {
        umbel_store::memory::format_instant(self.clock_ms)
    }
}

/// Shared in-memory implementation of every SDK grant family trait ([`AllServices`](crate::AllServices)).
///
/// Usually constructed via [`TestCxBuilder`], or obtained from [`TestCx::services`] when passing
/// services directly to [`Cx::new`]. Reader-scoped operations filter by the caller's effective
/// [`ReaderFilter`] (derived from configured tokens or `"space"` plus `"principal:<caller>"`).
#[derive(Debug, Clone)]
pub struct TestServices {
    pub(crate) state: Arc<Mutex<TestState>>,
    pub(crate) active_space: Option<String>,
    pub(crate) allowed_spaces: Vec<String>,
    pub(crate) principal: Option<String>,
    pub(crate) actor_kind: String,
    pub(crate) agent: Option<umbel_store::Actor>,
    pub(crate) delegation_chain: Vec<umbel_store::ChainLink>,
    pub(crate) interface: String,
    pub(crate) person: bool,
    pub(crate) person_decision: Option<PersonDecision>,
    pub(crate) trace_id: Option<String>,
    pub(crate) sealed_positions: bool,
    pub(crate) is_reader_override: bool,
}

impl TestServices {
    pub(crate) fn check_space_access(&self, space: &str) -> Result<(), HostError> {
        if self.allowed_spaces.iter().any(|allowed| allowed == space) {
            Ok(())
        } else {
            Err(HostError::NotGranted(format!(
                "the space `{space}` is not one of this call's spaces ({})",
                self.allowed_spaces.join(", ")
            )))
        }
    }

    pub(crate) fn effective_principal(&self) -> String {
        self.principal
            .clone()
            .unwrap_or_else(|| "human:test".to_owned())
    }

    pub(crate) fn effective_tokens(&self, space_state: &SpaceState) -> Vec<String> {
        if self.is_reader_override {
            let principal = self.effective_principal();
            if let Some(tokens) = space_state.principal_tokens.get(&principal) {
                return tokens.clone();
            }
            let mut tokens = vec!["space".to_owned(), format!("principal:{principal}")];
            tokens.sort();
            tokens.dedup();
            return tokens;
        }
        if let Some(principal) = &self.principal
            && let Some(custom) = space_state.principal_tokens.get(principal)
        {
            return custom.clone();
        }
        if let Some(tokens) = &space_state.reader_tokens {
            return tokens.clone();
        }
        let mut tokens = vec!["space".to_owned()];
        if let Some(principal) = &self.principal {
            tokens.push(format!("principal:{principal}"));
        }
        tokens.sort();
        tokens.dedup();
        tokens
    }

    pub(crate) fn reader_filter(&self, space_state: &SpaceState) -> ReaderFilter {
        let tokens: Vec<String> = self
            .effective_tokens(space_state)
            .into_iter()
            .filter(|t| validate_token(t).is_ok())
            .collect();
        ReaderFilter::tokens(tokens).unwrap_or_else(|_| {
            ReaderFilter::tokens(std::iter::empty::<String>()).unwrap_or_else(|_| {
                // Unreachable: an empty token list always constructs a valid ReaderFilter.
                ReaderFilter::derivation()
            })
        })
    }

    pub(crate) fn require_person_decision(&self) -> Result<(String, String, Assurance), HostError> {
        if let Some(decision) = &self.person_decision {
            let assurance = match decision.level.as_str() {
                "verified" => {
                    Assurance::verified(&decision.namespace, &decision.auth_time, &decision.acr)
                }
                "declared" => {
                    let Some(ev) = &decision.evidence else {
                        return Err(HostError::Invalid(
                            "RECORD_DECISION_INVALID: declared person decision requires evidence"
                                .to_owned(),
                        ));
                    };
                    Assurance::declared(
                        &decision.namespace,
                        &decision.auth_time,
                        &decision.acr,
                        (**ev).clone(),
                    )
                }
                "local" => Assurance::local(),
                _ => Assurance::terminal(),
            };
            let by = if decision.person.is_empty() {
                self.effective_principal()
            } else {
                decision.person.clone()
            };
            let level = if decision.level.is_empty() {
                "terminal".to_owned()
            } else {
                decision.level.clone()
            };
            return Ok((by, level, assurance));
        }
        if self.person {
            return Ok((
                self.effective_principal(),
                "terminal".to_owned(),
                Assurance::terminal(),
            ));
        }
        Err(HostError::NotGranted(
            "RECORD_DECISION_NOT_GATED: this mutation requires a person decision or terminal person check"
                .to_owned(),
        ))
    }
}

/// An in-memory [`Cx`] and inspection handle for plugin unit tests.
///
/// Implements [`Deref`] and [`DerefMut`] to [`Cx`], so `&mut test_cx` can be passed straight to
/// [`Plugin::handle`](crate::Plugin::handle).
#[derive(Debug)]
pub struct TestCx {
    cx: Cx,
    state: Arc<Mutex<TestState>>,
    services: TestServices,
}

impl TestCx {
    /// Start a [`TestCxBuilder`].
    #[must_use]
    pub fn builder() -> TestCxBuilder {
        TestCxBuilder::new()
    }

    /// A default [`TestCx`] with space `"main"`, empty configuration `{}`, fixed clock
    /// [`DEFAULT_CLOCK_MS`], and all grant families enabled.
    #[must_use]
    pub fn new() -> Self {
        TestCxBuilder::new().build()
    }

    /// Borrow the underlying [`Cx`].
    #[must_use]
    pub fn cx(&self) -> &Cx {
        &self.cx
    }

    /// Mutably borrow the underlying [`Cx`].
    #[must_use]
    pub fn cx_mut(&mut self) -> &mut Cx {
        &mut self.cx
    }

    /// Consume the wrapper and return the [`Cx`].
    #[must_use]
    pub fn into_cx(self) -> Cx {
        self.cx
    }

    /// Clone a handle to the backing [`TestServices`] sharing the same in-memory state.
    #[must_use]
    pub fn services(&self) -> TestServices {
        self.services.clone()
    }

    /// Every `(level, message)` recorded through [`Cx::log`], in order.
    #[must_use]
    pub fn logs(&self) -> Vec<(Level, String)> {
        lock_state(&self.state).logs.clone()
    }

    /// The current fixed clock value in epoch milliseconds.
    #[must_use]
    pub fn clock_ms(&self) -> i64 {
        lock_state(&self.state).clock_ms
    }

    /// Set the fixed clock value in epoch milliseconds.
    pub fn set_clock_ms(&self, now_ms: i64) {
        lock_state(&self.state).clock_ms = now_ms;
    }

    /// Advance the fixed clock by `delta_ms` milliseconds (saturating).
    pub fn advance_clock_ms(&self, delta_ms: i64) {
        let mut state = lock_state(&self.state);
        state.clock_ms = state.clock_ms.saturating_add(delta_ms);
    }

    /// Number of [`Cx::checkpoint`] calls recorded for `space`.
    #[must_use]
    pub fn checkpoints(&self, space: &str) -> u64 {
        lock_state(&self.state)
            .spaces
            .get(space)
            .map_or(0, |s| s.checkpoints)
    }

    /// Number of [`Cx::truncate_wal`] calls recorded for `space`.
    #[must_use]
    pub fn wal_truncations(&self, space: &str) -> u64 {
        lock_state(&self.state)
            .spaces
            .get(space)
            .map_or(0, |s| s.wal_truncations)
    }

    /// Create another [`TestCx`] sharing the same in-memory stores, clock, config, and packs as
    /// `self`, but running under a different [`CallContext`] (for example, a second principal).
    #[must_use]
    pub fn with_call(&self, call: CallContext) -> Self {
        let services = build_services(Arc::clone(&self.state), &call);
        let cx = Cx::new(call, services.clone());
        Self {
            cx,
            state: Arc::clone(&self.state),
            services,
        }
    }
}

impl Default for TestCx {
    fn default() -> Self {
        Self::new()
    }
}

impl Deref for TestCx {
    type Target = Cx;

    fn deref(&self) -> &Self::Target {
        &self.cx
    }
}

impl DerefMut for TestCx {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.cx
    }
}

/// Builder for [`TestCx`] and [`Cx`] backed by in-memory [`TestServices`].
#[derive(Debug)]
pub struct TestCxBuilder {
    call: CallContext,
    explicit_spaces: Vec<String>,
    preserve_none_space: bool,
    state: TestState,
}

impl Default for TestCxBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl TestCxBuilder {
    /// Create a builder with default settings: space `"main"` (unless overridden with
    /// [`Self::space`] or [`Self::spaces`]), empty configuration `{}`, fixed clock
    /// [`DEFAULT_CLOCK_MS`], and all grant families enabled.
    #[must_use]
    pub fn new() -> Self {
        Self {
            call: CallContext {
                command: "test-command".to_owned(),
                trace_id: "test-trace".to_owned(),
                actor_kind: "human".to_owned(),
                actor_id: Some("test".to_owned()),
                interface: "cli".to_owned(),
                ..CallContext::default()
            },
            explicit_spaces: Vec::new(),
            preserve_none_space: false,
            state: TestState::default(),
        }
    }

    /// Add an allowed space. If no active space is set yet (and [`Self::no_active_space`] has
    /// not been called), `name` becomes `call.space`.
    #[must_use]
    pub fn space(mut self, name: impl Into<String>) -> Self {
        let name = name.into();
        if !self.explicit_spaces.contains(&name) {
            self.explicit_spaces.push(name.clone());
        }
        if self.call.space.is_none() && !self.preserve_none_space {
            self.call.space = Some(name.clone());
        }
        self.state.spaces.entry(name).or_default();
        self
    }

    /// Add several allowed spaces in order.
    #[must_use]
    pub fn spaces<I, S>(mut self, names: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        for name in names {
            self = self.space(name);
        }
        self
    }

    /// Set the active `call.space` and ensure it is in the allowed spaces.
    #[must_use]
    pub fn active_space(mut self, name: impl Into<String>) -> Self {
        let name = name.into();
        self.preserve_none_space = false;
        self.call.space = Some(name.clone());
        self.space(name)
    }

    /// Keep `call.space` as `None` (for commands that declare no `space` input).
    #[must_use]
    pub fn no_active_space(mut self) -> Self {
        self.preserve_none_space = true;
        self.call.space = None;
        self
    }

    /// Replace the [`CallContext`]. Any spaces listed in `call.spaces` or `call.space` are
    /// initialized in memory, and an explicit `call.space == None` is preserved.
    #[must_use]
    pub fn call(mut self, call: CallContext) -> Self {
        for space in &call.spaces {
            if !self.explicit_spaces.contains(space) {
                self.explicit_spaces.push(space.clone());
            }
            self.state.spaces.entry(space.clone()).or_default();
        }
        if let Some(space) = &call.space {
            if !self.explicit_spaces.contains(space) {
                self.explicit_spaces.push(space.clone());
            }
            self.state.spaces.entry(space.clone()).or_default();
        }
        self.preserve_none_space = call.space.is_none();
        self.call = call;
        self
    }

    /// Set `call.command`.
    #[must_use]
    pub fn command(mut self, name: impl Into<String>) -> Self {
        self.call.command = name.into();
        self
    }

    /// Set `call.trace_id`.
    #[must_use]
    pub fn trace_id(mut self, id: impl Into<String>) -> Self {
        self.call.trace_id = id.into();
        self
    }

    /// Set `call.actor_kind` and `call.actor_id`.
    #[must_use]
    pub fn actor(mut self, kind: impl Into<String>, id: Option<impl Into<String>>) -> Self {
        self.call.actor_kind = kind.into();
        self.call.actor_id = id.map(Into::into);
        self
    }

    /// Set `call.on_behalf_of`.
    #[must_use]
    pub fn on_behalf_of(mut self, person: impl Into<String>) -> Self {
        self.call.on_behalf_of = Some(person.into());
        self
    }

    /// Set `call.interface`.
    #[must_use]
    pub fn interface(mut self, interface: impl Into<String>) -> Self {
        self.call.interface = interface.into();
        self
    }

    /// Set `call.output_budget`.
    #[must_use]
    pub fn output_budget(mut self, bytes: u64) -> Self {
        self.call.output_budget = Some(bytes);
        self
    }

    /// Set `call.person`.
    #[must_use]
    pub fn person(mut self, is_person: bool) -> Self {
        self.call.person = is_person;
        self
    }

    /// Set `call.person_decision` (for testing person-page gated mutations).
    #[must_use]
    pub fn person_decision(mut self, decision: PersonDecision) -> Self {
        self.call.person_decision = Some(decision);
        self
    }

    /// Set `call.sealed_positions`.
    #[must_use]
    pub fn sealed_positions(mut self, sealed: bool) -> Self {
        self.call.sealed_positions = sealed;
        self
    }

    /// Set the plugin instance namespace used for records (default `"test"`).
    #[must_use]
    pub fn namespace(mut self, ns: impl Into<String>) -> Self {
        self.state.namespace = ns.into();
        self
    }

    /// Configure the memory grant's writer tokens and whether agents holding one may share.
    /// By default the list is empty and agents cannot share. A person can always share
    /// with the space or a group they belong to.
    #[must_use]
    pub fn memory_sharing(
        mut self,
        writers: impl IntoIterator<Item = impl Into<String>>,
        agents_may_share: bool,
    ) -> Self {
        self.state.memory_writers = writers.into_iter().map(Into::into).collect();
        self.state.agents_may_share = agents_may_share;
        self
    }

    /// Override the sorted reader tokens returned by [`Cx::reader_tokens`] for `space`.
    #[must_use]
    pub fn reader_tokens<I, S>(mut self, space: impl Into<String>, tokens: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let space = space.into();
        self = self.space(space.clone());
        let mut sorted: Vec<String> = tokens.into_iter().map(Into::into).collect();
        sorted.sort();
        sorted.dedup();
        self.state.spaces.entry(space).or_default().reader_tokens = Some(sorted);
        self
    }

    /// Override the sorted reader tokens held by a specific `principal` (such as `"human:bob"`)
    /// when reading `space`, including via [`Cx::as_reader`].
    #[must_use]
    pub fn principal_tokens<I, S>(
        mut self,
        space: impl Into<String>,
        principal: impl Into<String>,
        tokens: I,
    ) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let space = space.into();
        self = self.space(space.clone());
        let mut sorted: Vec<String> = tokens.into_iter().map(Into::into).collect();
        sorted.sort();
        sorted.dedup();
        self.state
            .spaces
            .entry(space)
            .or_default()
            .principal_tokens
            .insert(principal.into(), sorted);
        self
    }

    /// Set the JSON configuration returned by [`Cx::config`].
    #[must_use]
    pub fn config(mut self, value: Value) -> Self {
        self.state.config = value;
        self
    }

    /// Add a pack with its files (an empty iterator still registers the pack).
    #[must_use]
    pub fn pack<I, P, B>(mut self, pack: impl Into<String>, files: I) -> Self
    where
        I: IntoIterator<Item = (P, B)>,
        P: Into<String>,
        B: Into<Vec<u8>>,
    {
        let entry = self.state.packs.entry(pack.into()).or_default();
        for (path, bytes) in files {
            entry.insert(path.into(), bytes.into());
        }
        self
    }

    /// Add one file to a pack.
    #[must_use]
    pub fn pack_file(
        mut self,
        pack: impl Into<String>,
        path: impl Into<String>,
        bytes: impl Into<Vec<u8>>,
    ) -> Self {
        self.state
            .packs
            .entry(pack.into())
            .or_default()
            .insert(path.into(), bytes.into());
        self
    }

    /// Add one UTF-8 text file to a pack.
    #[must_use]
    pub fn pack_text(
        self,
        pack: impl Into<String>,
        path: impl Into<String>,
        text: impl AsRef<str>,
    ) -> Self {
        self.pack_file(pack, path, text.as_ref().as_bytes().to_vec())
    }

    /// Set the fixed clock value in epoch milliseconds returned by [`Cx::now_ms`].
    #[must_use]
    pub fn clock_ms(mut self, now_ms: i64) -> Self {
        self.state.clock_ms = now_ms;
        self
    }

    /// Seed deterministic values returned by [`Cx::random`], in order (cycling once exhausted).
    #[must_use]
    pub fn random_values(mut self, values: impl IntoIterator<Item = f64>) -> Self {
        self.state.random_values = values.into_iter().collect();
        self.state.random_index = 0;
        self
    }

    /// Seed one event into `space`'s event log.
    #[must_use]
    pub fn event(mut self, space: impl Into<String>, event: Value) -> Self {
        let space = space.into();
        self = self.space(space.clone());
        self.state
            .spaces
            .entry(space)
            .or_default()
            .events
            .push(event);
        self
    }

    /// Seed several events into `space`'s event log.
    #[must_use]
    pub fn events(
        mut self,
        space: impl Into<String>,
        events: impl IntoIterator<Item = Value>,
    ) -> Self {
        let space = space.into();
        self = self.space(space.clone());
        self.state
            .spaces
            .entry(space)
            .or_default()
            .events
            .extend(events);
        self
    }

    /// Declare a content collection in `space`.
    #[must_use]
    pub fn collection(mut self, space: impl Into<String>, info: CollectionInfo) -> Self {
        let space = space.into();
        self = self.space(space.clone());
        let space_state = self.state.spaces.entry(space).or_default();
        space_state.content.entry(info.id.clone()).or_default();
        if let Some(existing) = space_state.collections.iter_mut().find(|c| c.id == info.id) {
            *existing = info;
        } else {
            space_state.collections.push(info);
        }
        self
    }

    /// Mark a collection as the person's own for [`Cx::doc_own`].
    #[must_use]
    pub fn own_collection(
        mut self,
        space: impl Into<String>,
        id: impl Into<String>,
        speaker: Option<String>,
    ) -> Self {
        let space = space.into();
        let id = id.into();
        self = self.space(space.clone());
        let space_state = self.state.spaces.entry(space).or_default();
        if let Some(existing) = space_state.own_collections.iter_mut().find(|c| c.id == id) {
            existing.speaker = speaker;
        } else {
            space_state
                .own_collections
                .push(OwnCollection { id, speaker });
        }
        self
    }

    /// Seed a file under `collection` in `space`. If `collection` has not been declared yet, a
    /// default markdown collection with that id is registered automatically.
    #[must_use]
    pub fn content_file(
        mut self,
        space: impl Into<String>,
        collection: impl Into<String>,
        path: impl Into<String>,
        bytes: impl Into<Vec<u8>>,
    ) -> Self {
        let space = space.into();
        let collection = collection.into();
        let path = path.into();
        let bytes = bytes.into();
        let mtime_ms = self.state.clock_ms;
        self = self.space(space.clone());
        let space_state = self.state.spaces.entry(space).or_default();
        if !space_state.collections.iter().any(|c| c.id == collection) {
            space_state.collections.push(CollectionInfo {
                id: collection.clone(),
                kind: "markdown".to_owned(),
                include: vec!["**/*.md".to_owned()],
                exclude: Vec::new(),
                access: vec!["space".to_owned()],
                sensitivity: "internal".to_owned(),
                default_type: "note".to_owned(),
                strict: false,
                max_file_bytes: 1_048_576,
                source: "files".to_owned(),
            });
        }
        space_state
            .content
            .entry(collection)
            .or_default()
            .insert(path, StoredContentFile { bytes, mtime_ms });
        self
    }

    /// Restrict the enabled grants to exactly `grants` (by name, such as `"config"`, `"packs"`).
    #[must_use]
    pub fn grants<I, S>(mut self, grants: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        self.state.allowed_grants = Some(grants.into_iter().map(Into::into).collect());
        self
    }

    /// Remove one grant from the enabled set so calls to that family return
    /// [`HostError::NotGranted`] (or no-op for `"log"`).
    #[must_use]
    pub fn deny_grant(mut self, grant: impl Into<String>) -> Self {
        self.state.denied_grants.insert(grant.into());
        self
    }

    /// Build the [`TestCx`].
    #[must_use]
    pub fn build(mut self) -> TestCx {
        if self.explicit_spaces.is_empty() {
            self = self.space("main");
        }
        self.call.spaces = self.explicit_spaces;
        if self.call.space.is_none() && !self.preserve_none_space {
            self.call.space = self.call.spaces.first().cloned();
        }
        let state = Arc::new(Mutex::new(self.state));
        let services = build_services(Arc::clone(&state), &self.call);
        let cx = Cx::new(self.call, services.clone());
        TestCx {
            cx,
            state,
            services,
        }
    }

    /// Build directly into a [`Cx`].
    #[must_use]
    pub fn build_cx(self) -> Cx {
        self.build().into_cx()
    }
}

fn build_services(state: Arc<Mutex<TestState>>, call: &CallContext) -> TestServices {
    let principal =
        call.on_behalf_of
            .clone()
            .or_else(|| match (&call.actor_kind, &call.actor_id) {
                (kind, Some(id)) if !kind.is_empty() => Some(format!("{kind}:{id}")),
                _ => None,
            });
    let agent = match call.actor_kind.as_str() {
        "agent" => Some(umbel_store::ActorKind::Agent),
        "service" => Some(umbel_store::ActorKind::Service),
        "script" => Some(umbel_store::ActorKind::Script),
        _ => None,
    }
    .map(|kind| umbel_store::Actor {
        kind,
        id: call.actor_id.clone(),
        label: None,
        on_behalf_of: call.on_behalf_of.clone(),
    });
    let trace_id = (!call.trace_id.is_empty()).then(|| call.trace_id.clone());
    TestServices {
        state,
        active_space: call.space.clone(),
        allowed_spaces: call.spaces.clone(),
        principal,
        actor_kind: call.actor_kind.clone(),
        agent,
        delegation_chain: call.delegation_chain.clone(),
        interface: call.interface.clone(),
        person: call.person,
        person_decision: call.person_decision.clone(),
        trace_id,
        sealed_positions: call.sealed_positions,
        is_reader_override: false,
    }
}

fn parse_event_cursor(target: &str, cursor: &str) -> Result<usize, HostError> {
    if let Some(rest) = cursor.strip_prefix("v2:") {
        let Some((space, seq)) = rest.split_once(':') else {
            return Err(HostError::Invalid(format!(
                "invalid event cursor `{cursor}`"
            )));
        };
        if space != target {
            return Err(HostError::Invalid(format!(
                "event cursor `{cursor}` is not for space `{target}`"
            )));
        }
        return seq
            .parse::<usize>()
            .map_err(|_| HostError::Invalid(format!("invalid event cursor `{cursor}`")));
    }
    cursor
        .parse::<usize>()
        .map_err(|_| HostError::Invalid(format!("invalid event cursor `{cursor}`")))
}

/// Whether `reader` may read `event`, by its provenance's `access` as in the host. A fixture with
/// no `provenance` is shorthand: read by its top-level `access`, or by everyone.
fn event_admitted(reader: &ReaderFilter, event: &Value) -> bool {
    let provenance = event.get("provenance");
    let Some(tokens) = provenance
        .unwrap_or(event)
        .get("access")
        .and_then(Value::as_array)
    else {
        return provenance.is_none();
    };
    let parsed: Vec<String> = tokens
        .iter()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    AccessSet::new(parsed).is_ok_and(|set| reader.admits(&set))
}

impl ConfigServices for TestServices {
    fn config(&self) -> Result<Value, HostError> {
        let state = lock_state(&self.state);
        state.check_grant("config")?;
        Ok(state.config.clone())
    }
}

impl LogServices for TestServices {
    fn log(&self, level: Level, message: &str) {
        let mut state = lock_state(&self.state);
        if state.has_grant("log") {
            state.logs.push((level, message.to_owned()));
        }
    }
}

impl PackServices for TestServices {
    fn pack_list(&self, pack: &str) -> Result<Vec<String>, HostError> {
        let state = lock_state(&self.state);
        state.check_grant("packs")?;
        let files = state
            .packs
            .get(pack)
            .ok_or_else(|| HostError::NotFound(format!("no pack `{pack}`")))?;
        Ok(files.keys().cloned().collect())
    }

    fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
        let state = lock_state(&self.state);
        state.check_grant("packs")?;
        let files = state
            .packs
            .get(pack)
            .ok_or_else(|| HostError::NotFound(format!("no pack `{pack}`")))?;
        // The host's lexical_problem permits current-directory segments in pack paths.
        use std::path::{Component, Path};
        if path.is_empty()
            || path.contains(['\\', '\0'])
            || Path::new(path)
                .components()
                .any(|part| !matches!(part, Component::Normal(_) | Component::CurDir))
        {
            return Err(HostError::Invalid(format!(
                "`{path}` is not a path inside the pack"
            )));
        }
        let normalized = path
            .split('/')
            .filter(|p| !p.is_empty() && *p != ".")
            .collect::<Vec<_>>()
            .join("/");
        files
            .get(&normalized)
            .cloned()
            .ok_or_else(|| HostError::NotFound(format!("the pack `{pack}` has no file `{path}`")))
    }
}

impl EventServices for TestServices {
    fn events(
        &self,
        space: Option<&str>,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Value, HostError> {
        let state = lock_state(&self.state);
        state.check_grant("events")?;
        let target = match space {
            Some(name) => {
                self.check_space_access(name)?;
                name
            }
            None => self
                .active_space
                .as_deref()
                .ok_or_else(|| HostError::Invalid("no active space for events".to_owned()))?,
        };
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let start = match after {
            None => 0_usize,
            Some(cursor) => parse_event_cursor(target, cursor)?,
        };
        let space_state = state.space(target)?;
        let reader = self.reader_filter(space_state);
        let head = space_state.events.len();
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        let slice = space_state.events.get(start..).unwrap_or(&[]);
        let raw_count = slice.len().min(limit);
        let end_seq = start.saturating_add(raw_count).min(head);
        let events: Vec<Value> = slice
            .iter()
            .take(limit)
            .filter(|ev| event_admitted(&reader, ev))
            .cloned()
            .collect();
        Ok(json!({
            "space": target,
            "consumer": "default",
            "events": events,
            "cursor": format!("v2:{target}:{end_seq}"),
            "acknowledged": format!("v2:{target}:0"),
            "head": format!("v2:{target}:{head}"),
            "hasMore": end_seq < head,
        }))
    }
}

impl ClockServices for TestServices {
    fn now_ms(&self) -> Result<i64, HostError> {
        let state = lock_state(&self.state);
        state.check_grant("clock")?;
        Ok(state.clock_ms)
    }
}

impl RandomServices for TestServices {
    fn random(&self) -> Result<f64, HostError> {
        let mut state = lock_state(&self.state);
        state.check_grant("random")?;
        let idx = state.random_index;
        state.random_index = state.random_index.wrapping_add(1);
        if state.random_values.is_empty() {
            // Deterministic Weyl sequence in [0, 1).
            Ok((((idx as f64) + 1.0) * 0.618_033_988_749_894_9).fract())
        } else {
            let value = state.random_values[idx % state.random_values.len()];
            Ok(value)
        }
    }
}

impl ContentServices for TestServices {
    fn content_list(
        &self,
        space: &str,
        collection: &str,
        after: Option<&str>,
        limit: u32,
    ) -> Result<Page<ContentEntry>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("content")?;
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let space_state = state.space(space)?;
        let files = space_state.content.get(collection).ok_or_else(|| {
            HostError::NotFound(format!("no collection `{collection}` in space `{space}`"))
        })?;
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        let mut items = Vec::new();
        let mut has_more = false;
        for (path, file) in files {
            if after.is_some_and(|cursor| path.as_str() <= cursor) {
                continue;
            }
            if items.len() == limit {
                has_more = true;
                break;
            }
            items.push(ContentEntry {
                path: path.clone(),
                size: file.bytes.len() as u64,
                mtime_ms: file.mtime_ms,
            });
        }
        let next = if has_more {
            items.last().map(|entry| entry.path.clone())
        } else {
            None
        };
        Ok(Page { items, next })
    }

    fn content_collections(&self, space: &str) -> Result<Vec<CollectionInfo>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("content")?;
        Ok(state.space(space)?.collections.clone())
    }

    fn content_read(
        &self,
        space: &str,
        collection: &str,
        path: &str,
    ) -> Result<Vec<u8>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_grant("content")?;
        if check_relative_path(path).is_err() {
            return Err(HostError::Invalid(format!(
                "`{path}` is not a valid collection path"
            )));
        }
        let space_state = state.space(space)?;
        let files = space_state.content.get(collection).ok_or_else(|| {
            HostError::NotFound(format!("no collection `{collection}` in space `{space}`"))
        })?;
        files.get(path).map(|f| f.bytes.clone()).ok_or_else(|| {
            HostError::NotFound(format!("no file `{path}` in collection `{collection}`"))
        })
    }
}

impl ContentWriteServices for TestServices {
    fn content_replace(
        &self,
        space: &str,
        collection: &str,
        path: &str,
        bytes: &[u8],
        expect: Expect,
    ) -> Result<ContentHash, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_grant("content_write")?;
        if check_relative_path(path).is_err() {
            return Err(HostError::Invalid(format!(
                "`{path}` is not a valid collection path"
            )));
        }
        let now_ms = state.clock_ms;
        let space_state = state.space_mut(space)?;
        let files = space_state.content.get_mut(collection).ok_or_else(|| {
            HostError::NotFound(format!("no collection `{collection}` in space `{space}`"))
        })?;
        let current_hash = files.get(path).map(|f| ContentHash::of(&f.bytes));
        match expect {
            Expect::Any => {}
            Expect::Absent => {
                if let Some(current) = current_hash {
                    return Err(HostError::Conflict {
                        current: Some(current.as_str().to_owned()),
                    });
                }
            }
            Expect::Hash(expected) => match current_hash {
                Some(current) if current == expected => {}
                other => {
                    return Err(HostError::Conflict {
                        current: other.map(|h| h.as_str().to_owned()),
                    });
                }
            },
            Expect::Rev(_) => {
                return Err(HostError::Invalid(
                    "content_replace does not support Expect::Rev".to_owned(),
                ));
            }
        }
        let hash = ContentHash::of(bytes);
        files.insert(
            path.to_owned(),
            StoredContentFile {
                bytes: bytes.to_vec(),
                mtime_ms: now_ms,
            },
        );
        Ok(hash)
    }
}

impl DeriveServices for TestServices {
    fn derive_changes(
        &self,
        space: &str,
        after: Rev,
        limit: u32,
    ) -> Result<Vec<Change>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_any_grant(&["index_write", "graph_write"], "index_write")?;
        if limit == 0 {
            return Err(HostError::Invalid("limit must be at least 1".to_owned()));
        }
        let space_state = state.space(space)?;
        let limit = usize::try_from(limit).unwrap_or(usize::MAX);
        Ok(space_state
            .changes
            .iter()
            .filter(|c| c.change.rev > after)
            .take(limit)
            .map(|c| c.change.clone())
            .collect())
    }

    fn derive_document(&self, space: &str, id: &str) -> Result<Option<Document>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_any_grant(&["index_write", "graph_write"], "index_write")?;
        Ok(state.space(space)?.documents.get(id).cloned())
    }

    fn derive_documents_exist(
        &self,
        space: &str,
        ids: &[String],
    ) -> Result<BTreeSet<String>, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_any_grant(&["index_write", "graph_write"], "index_write")?;
        if ids.len() > umbel_store::MAX_DOC_EXISTS_LOOKUP {
            return Err(HostError::Invalid(format!(
                "documents_exist takes at most {} ids",
                umbel_store::MAX_DOC_EXISTS_LOOKUP
            )));
        }
        let space_state = state.space(space)?;
        let mut found = BTreeSet::new();
        for id in ids {
            if space_state.documents.contains_key(id) {
                found.insert(id.clone());
            }
        }
        Ok(found)
    }

    fn derive_head(&self, space: &str) -> Result<Rev, HostError> {
        self.check_space_access(space)?;
        let state = lock_state(&self.state);
        state.check_any_grant(&["index_write", "graph_write"], "index_write")?;
        Ok(state.space(space)?.rev)
    }
}

impl MaintenanceServices for TestServices {
    fn checkpoint(&self, space: &str) -> Result<(), HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_any_grant(
            &[
                "documents_write",
                "records_write",
                "index_write",
                "graph_write",
            ],
            "index_write",
        )?;
        let space_state = state.space_mut(space)?;
        space_state.checkpoints = space_state.checkpoints.saturating_add(1);
        Ok(())
    }

    fn truncate_wal(&self, space: &str) -> Result<WalCheckpoint, HostError> {
        self.check_space_access(space)?;
        let mut state = lock_state(&self.state);
        state.check_any_grant(
            &[
                "documents_write",
                "records_write",
                "index_write",
                "graph_write",
            ],
            "records_write",
        )?;
        let space_state = state.space_mut(space)?;
        space_state.wal_truncations = space_state.wal_truncations.saturating_add(1);
        Ok(WalCheckpoint::Clean)
    }
}

impl ReaderServices for TestServices {
    fn as_reader(&self, principal: &str) -> Result<Reader, HostError> {
        if self.actor_kind != "human" || self.interface != "cli" {
            return Err(HostError::NotGranted(
                "STORE_WRITE_NOT_ALLOWED: as_reader works only in a command exposed to the CLI alone, for a human"
                    .to_owned(),
            ));
        }
        validate_token(&format!("principal:{principal}")).map_err(store_error_to_host)?;
        Ok(Reader::new(Box::new(Self {
            state: Arc::clone(&self.state),
            active_space: self.active_space.clone(),
            allowed_spaces: self.allowed_spaces.clone(),
            principal: Some(principal.to_owned()),
            actor_kind: self.actor_kind.clone(),
            agent: self.agent.clone(),
            delegation_chain: self.delegation_chain.clone(),
            interface: self.interface.clone(),
            person: false,
            person_decision: None,
            trace_id: self.trace_id.clone(),
            sealed_positions: self.sealed_positions,
            is_reader_override: true,
        })))
    }
}
