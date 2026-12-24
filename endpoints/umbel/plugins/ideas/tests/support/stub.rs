//! A stub of the host's services for calling the plugin's handler directly, where a host cannot
//! be made to fail on purpose: records kept in memory, finds by kind and key, every wording a
//! seed, and a match that answers what the test says. It is not the host: the integration tests
//! run against the real one, and this only shows how the plugin answers a host refusal.
#![allow(dead_code, unreachable_pub, clippy::unwrap_used, clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, Mutex};

use serde_json::Value;
use umbel_sdk::umbel_store::lane::{
    Affirmation, Decision, FindPage, LaneRecord, MatchHit, MatchPage, MatchResult, MeaningState,
    RecordFind, RecordMatch, Standing, StandingLabel,
};
use umbel_sdk::umbel_store::{ContentHash, Envelope, Expect, Record, RecordMeta};
use umbel_sdk::{
    CallContext, ClockServices, ConfigServices, ContentServices, ContentWriteServices, Cx,
    DeriveServices, DocumentServices, DocumentWriteServices, EventServices, GraphServices,
    GraphWriteServices, HostError, IndexServices, IndexWriteServices, Level, LogServices,
    MaintenanceServices, MemoryServices, MemoryWriteServices, PackServices, PersonDecision, Plugin,
    RandomServices, ReaderServices, RecordPut, RecordPutOptions, RecordServices,
    RecordWriteServices,
};

/// What the stub holds and answers.
#[derive(Default)]
pub struct State {
    /// `(kind, id)` to body.
    pub records: BTreeMap<(String, String), Value>,
    /// The error `record_match` answers.
    pub match_error: Option<HostError>,
    /// With no `match_error`, `record_match` answers each text with the wordings whose statement
    /// is that text, as identical, and nothing nearest.
    pub match_identical: bool,
    /// The error a find answers when it asks for the total of a whole kind, as a capture's
    /// count of wordings does (#4534).
    pub count_error: Option<HostError>,
    /// Every log line.
    pub logs: Vec<String>,
    /// Draws so far.
    pub draws: u64,
    /// The wordings that read affirmed.
    pub affirmed: BTreeSet<String>,
    /// Optional standing proof returned by a wording read after a decision.
    pub proofs: BTreeMap<String, Affirmation>,
    /// Every `record_decide` the plugin made, in order: the wording's id and the decision.
    pub decides: Vec<(String, Decision)>,
    /// Run inside each `record_decide`, to change the store in the middle of a call.
    pub on_decide: Option<fn(&mut State)>,
    /// Every call that put records, as the number it put: one for `record_put` and
    /// `record_put_with`, the batch's length for `record_put_many`, which the host commits as
    /// one transaction (#4534).
    pub writes: Vec<usize>,
    /// Interrupt a final proposal write after this many recorded decisions.
    pub fail_mark: Option<usize>,
    /// Interrupt the sighting change on this kept idea once.
    pub fail_keep: Option<String>,
    /// Interrupt just before the nth change to the kept idea or nth undone mark.
    pub stop_keep: Option<(String, usize)>,
    pub stop_undone: Option<usize>,
    pub stop_write: Option<usize>,
    pub revisions: BTreeMap<(String, String), u64>,
    pub pause_subtract: Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>,
    /// Stop before this zero-based decision or put batch, once.
    pub fail_decision: Option<usize>,
    pub fail_batch: Option<usize>,
    /// Simulate a page-size update between confirmations.
    pub smaller_pages: bool,
    pub refuse_decision: bool,
    /// Principal on the last write, for tests of host-sealed attribution.
    pub proposal_writer: Option<String>,
    /// Run at the start of each `record_put_many`, to change the store before its batch.
    pub on_put_many: Option<fn(&mut State)>,
    /// Run at the start of each `record_find`, to change the store mid-export.
    pub on_find: Option<fn(&mut State, &RecordFind)>,
    /// The put of the next `record_put_many`'s batch at this place is refused with this error
    /// and writes nothing; the puts after it go on, as the host's batch does (#4534). Taken once.
    pub refuse_in_batch: Option<(usize, HostError)>,
}

#[derive(Clone, Default)]
pub struct Stub {
    pub state: Arc<Mutex<State>>,
}

fn lane(kind: &str, id: &str, body: &Value, affirmed: bool) -> LaneRecord {
    let envelope = Envelope::from_value(serde_json::json!({
        "version": 5, "origin": "agent-inferred", "space": "main", "plugin": "ideas",
        "agent": null, "principal": "human:ada", "session": null, "traceId": "t",
        "observedAt": "2026-01-01T00:00:00.000Z", "validFrom": null, "validUntil": null,
        "confidence": null, "authority": null, "sources": null, "generated": null,
        "contentHash": null, "derivedFrom": null, "access": ["space"],
        "sensitivity": "internal"
    }))
    .unwrap();
    LaneRecord {
        record: Record {
            ns: "ideas".to_owned(),
            kind: kind.to_owned(),
            id: id.to_owned(),
            rev: 1,
            content_hash: ContentHash::of(body.to_string().as_bytes()),
            body: body.clone(),
            envelope,
        },
        created_at: "2026-01-01T00:00:00.000Z".to_owned(),
        flags: Vec::new(),
        label: (kind == "wording").then_some(StandingLabel {
            standing: if affirmed {
                Standing::Affirmed
            } else {
                Standing::Unverified
            },
            affirmed: None,
            source: None,
        }),
    }
}

impl ConfigServices for Stub {
    fn config(&self) -> Result<Value, HostError> {
        Ok(Value::Null)
    }
}

impl LogServices for Stub {
    fn log(&self, _level: Level, message: &str) {
        self.state.lock().unwrap().logs.push(message.to_owned());
    }
}

impl PackServices for Stub {
    fn pack_list(&self, _pack: &str) -> Result<Vec<String>, HostError> {
        Ok(Vec::new())
    }

    fn pack_read(&self, pack: &str, path: &str) -> Result<Vec<u8>, HostError> {
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("packs")
            .join(pack)
            .join(path);
        if path.ends_with("limits.toml") && self.state.lock().unwrap().smaller_pages {
            return Ok(std::fs::read_to_string(file)
                .unwrap()
                .replace("page_items = 20", "page_items = 19")
                .into_bytes());
        }
        std::fs::read(file).map_err(|error| HostError::NotFound(error.to_string()))
    }
}

impl EventServices for Stub {
    fn events(
        &self,
        _space: Option<&str>,
        _after: Option<&str>,
        _limit: u32,
    ) -> Result<Value, HostError> {
        Ok(Value::Null)
    }
}

impl ClockServices for Stub {
    fn now_ms(&self) -> Result<i64, HostError> {
        Ok(super::NOW)
    }
}

impl RandomServices for Stub {
    fn random(&self) -> Result<f64, HostError> {
        let mut state = self.state.lock().unwrap();
        state.draws += 1;
        Ok((state.draws as f64 * 0.618_033_988_75) % 1.0)
    }
}

impl Stub {
    /// One put, uncounted.
    fn put_one(
        &self,
        kind: &str,
        id: &str,
        body: Value,
        expect: Expect,
        options: &RecordPutOptions,
    ) -> Result<RecordMeta, HostError> {
        let mut state = self.state.lock().unwrap();
        if let Some(n) = &mut state.stop_write {
            if *n == 0 {
                state.stop_write = None;
                return Err(HostError::Busy("write interrupted".into()));
            }
            *n -= 1;
        }
        let subtract = kind == "idea"
            && state
                .records
                .get(&(kind.to_owned(), id.to_owned()))
                .is_some_and(|old| old["sightings"].as_u64() > body["sightings"].as_u64());
        if subtract && let Some((tx, rx)) = state.pause_subtract.take() {
            drop(state);
            tx.send(()).unwrap();
            rx.recv_timeout(std::time::Duration::from_secs(10)).unwrap();
            state = self.state.lock().unwrap();
        }
        if subtract
            && let Some((keep, left)) = &mut state.stop_keep
            && keep == id
        {
            *left -= 1;
            if *left == 0 {
                state.stop_keep = None;
                return Err(HostError::Busy("before subtract".into()));
            }
        }
        if kind == "proposal"
            && body["state"] == "undone"
            && let Some(left) = &mut state.stop_undone
        {
            *left -= 1;
            if *left == 0 {
                state.stop_undone = None;
                return Err(HostError::Busy("before undone mark".into()));
            }
        }
        if kind == "idea" && state.fail_keep.as_deref() == Some(id) {
            state.fail_keep = None;
            return Err(HostError::Busy("interrupted".into()));
        }
        if kind == "proposal"
            && body["state"] == "applied"
            && state.fail_mark == Some(state.decides.len())
        {
            state.fail_mark = None;
            return Err(HostError::Busy("interrupted".into()));
        }
        // The expectation first, then the access targets, as the embedded store checks them.
        let key = (kind.to_owned(), id.to_owned());
        match &expect {
            Expect::Absent if state.records.contains_key(&key) => {
                return Err(HostError::Conflict { current: None });
            }
            Expect::Hash(hash)
                if state
                    .records
                    .get(&key)
                    .is_none_or(|body| ContentHash::of(body.to_string().as_bytes()) != *hash) =>
            {
                return Err(HostError::Conflict { current: None });
            }
            Expect::Rev(rev)
                if !state.records.contains_key(&key)
                    || *rev != *state.revisions.get(&key).unwrap_or(&1) =>
            {
                return Err(HostError::Conflict {
                    current: state.records.contains_key(&key).then(|| "1".to_owned()),
                });
            }
            _ => {}
        }
        for target in &options.inherit_access_from {
            if !state
                .records
                .contains_key(&(target.kind.clone(), target.id.clone()))
            {
                return Err(HostError::Invalid(
                    "RECORD_ACCESS_TARGET_INVALID: target record does not exist".to_owned(),
                ));
            }
        }
        let hash = ContentHash::of(body.to_string().as_bytes());
        let rev = state
            .revisions
            .get(&key)
            .copied()
            .unwrap_or(u64::from(state.records.contains_key(&key)))
            + 1;
        state.revisions.insert(key.clone(), rev);
        state.records.insert(key, body);
        Ok(RecordMeta {
            ns: "ideas".to_owned(),
            kind: kind.to_owned(),
            id: id.to_owned(),
            rev,
            content_hash: hash,
        })
    }
}

impl RecordWriteServices for Stub {
    fn record_put(
        &self,
        _space: &str,
        kind: &str,
        id: &str,
        body: Value,
        _envelope: Envelope,
        expect: Expect,
    ) -> Result<RecordMeta, HostError> {
        self.state.lock().unwrap().writes.push(1);
        self.put_one(kind, id, body, expect, &RecordPutOptions::default())
    }

    fn record_put_with(
        &self,
        _space: &str,
        kind: &str,
        id: &str,
        body: Value,
        _envelope: Envelope,
        expect: Expect,
        options: RecordPutOptions,
    ) -> Result<RecordMeta, HostError> {
        self.state.lock().unwrap().writes.push(1);
        self.put_one(kind, id, body, expect, &options)
    }

    fn record_put_many(
        &self,
        _space: &str,
        puts: Vec<RecordPut>,
    ) -> Result<Vec<Result<RecordMeta, HostError>>, HostError> {
        let refused = {
            let mut state = self.state.lock().unwrap();
            if state.fail_batch == Some(state.writes.len()) {
                state.fail_batch = None;
                return Err(HostError::Busy("stopped before batch".into()));
            }
            state.writes.push(puts.len());
            if let Some(hook) = state.on_put_many {
                hook(&mut state);
            }
            state.refuse_in_batch.take()
        };
        Ok(puts
            .into_iter()
            .enumerate()
            .map(|(at, put)| match &refused {
                Some((place, error)) if *place == at => Err(error.clone()),
                _ => self.put_one(&put.kind, &put.id, put.body, put.expect, &put.options),
            })
            .collect())
    }

    fn record_decide(
        &self,
        _space: &str,
        kind: &str,
        id: &str,
        decision: Decision,
    ) -> Result<StandingLabel, HostError> {
        let mut state = self.state.lock().unwrap();
        if !state
            .records
            .contains_key(&(kind.to_owned(), id.to_owned()))
        {
            return Err(HostError::NotFound(id.to_owned()));
        }
        if state.refuse_decision {
            return Err(HostError::NotGranted(
                "RECORD_DECISION_NOT_THE_PERSON".into(),
            ));
        }
        if state.fail_decision == Some(state.decides.len()) {
            state.fail_decision = None;
            return Err(HostError::Busy("stopped before decision".into()));
        }
        state.decides.push((id.to_owned(), decision));
        if let Some(hook) = state.on_decide {
            hook(&mut state);
        }
        let standing = match decision {
            Decision::Affirm => {
                state.affirmed.insert(id.to_owned());
                Standing::Affirmed
            }
            Decision::Withdraw => {
                state.affirmed.remove(id);
                Standing::Unverified
            }
        };
        Ok(StandingLabel {
            standing,
            affirmed: None,
            source: None,
        })
    }
}

impl RecordServices for Stub {
    fn record_read(
        &self,
        _space: &str,
        kind: &str,
        id: &str,
        _standings: &[Standing],
        _verified_only: bool,
    ) -> Result<Option<LaneRecord>, HostError> {
        let state = self.state.lock().unwrap();
        Ok(state
            .records
            .get(&(kind.to_owned(), id.to_owned()))
            .map(|body| {
                let mut row = lane(kind, id, body, state.affirmed.contains(id));
                row.record.rev = *state
                    .revisions
                    .get(&(kind.to_owned(), id.to_owned()))
                    .unwrap_or(&1);
                if let Some(label) = &mut row.label {
                    label.affirmed = state.proofs.get(id).cloned();
                }
                row
            }))
    }

    fn record_find(&self, _space: &str, query: &RecordFind) -> Result<FindPage, HostError> {
        let mut state = self.state.lock().unwrap();
        if let Some(hook) = state.on_find {
            hook(&mut state, query);
        }
        if query.total
            && query.keys.is_empty()
            && let Some(error) = &state.count_error
        {
            return Err(error.clone());
        }
        let passes = |body: &Value| {
            query.keys.iter().all(|filter| {
                let value = body.pointer(filter.key.as_str());
                match value {
                    Some(Value::String(text)) => filter.any.contains(text),
                    Some(Value::Array(items)) => items.iter().any(|item| {
                        item.as_str()
                            .is_some_and(|text| filter.any.contains(&text.to_owned()))
                    }),
                    _ => false,
                }
            }) && (query.standings.is_empty() || query.standings.contains(&Standing::Unverified))
        };
        let items: Vec<LaneRecord> = state
            .records
            .iter()
            .filter(|((kind, _), body)| *kind == query.kind && passes(body))
            .map(|((kind, id), body)| {
                let mut row = lane(kind, id, body, state.affirmed.contains(id));
                if kind == "proposal"
                    && let Some(writer) = &state.proposal_writer
                {
                    row.record.envelope.principal = Some(writer.clone());
                }
                row
            })
            .collect();
        let total = items.len() as u64;
        // In id order, from after the cursor, which is the last id of the page before.
        let rest: Vec<LaneRecord> = items
            .into_iter()
            .filter(|item| {
                query
                    .after
                    .as_deref()
                    .is_none_or(|after| item.record.id.as_str() > after)
            })
            .collect();
        let more = rest.len() > query.limit as usize;
        let page: Vec<LaneRecord> = rest.into_iter().take(query.limit as usize).collect();
        let next = more
            .then(|| page.last().map(|item| item.record.id.clone()))
            .flatten();
        Ok(FindPage {
            items: page,
            next,
            total: query.total.then_some(total),
            admitted: vec![Standing::Unverified, Standing::Attested, Standing::Affirmed],
            cut: false,
        })
    }

    fn record_match(&self, _space: &str, query: &RecordMatch) -> Result<MatchPage, HostError> {
        let state = self.state.lock().unwrap();
        if state.match_identical && state.match_error.is_none() {
            let results = query
                .texts
                .iter()
                .map(|text| MatchResult {
                    identical: state
                        .records
                        .iter()
                        .filter(|((kind, _), body)| kind == "wording" && body["statement"] == *text)
                        .map(|((_, id), _)| MatchHit {
                            id: id.clone(),
                            rev: 1,
                            text: text.clone(),
                            flags: Vec::new(),
                            label: None,
                            words: None,
                            meaning: None,
                            fused: None,
                        })
                        .collect(),
                    nearest: Vec::new(),
                    cut: false,
                })
                .collect();
            return Ok(MatchPage {
                results,
                admitted: Vec::new(),
                meaning: MeaningState::Off,
            });
        }
        Err(state
            .match_error
            .clone()
            .unwrap_or_else(|| HostError::Io("no match in the stub".to_owned())))
    }
}

impl ContentServices for Stub {}
impl ContentWriteServices for Stub {}
impl DeriveServices for Stub {}
impl DocumentServices for Stub {}
impl DocumentWriteServices for Stub {}
impl GraphServices for Stub {}
impl GraphWriteServices for Stub {}
impl IndexServices for Stub {}
impl IndexWriteServices for Stub {}
impl MaintenanceServices for Stub {}
impl MemoryServices for Stub {}
impl MemoryWriteServices for Stub {}
impl ReaderServices for Stub {}

impl Stub {
    /// Call `command` of the plugin with `input`, as an agent acting for `ada` in `main`.
    pub fn call(&self, command: &str, input: Value) -> Value {
        let call = CallContext {
            command: command.to_owned(),
            trace_id: "t".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "agent".to_owned(),
            actor_id: Some("gardener-bot".to_owned()),
            on_behalf_of: Some("ada".to_owned()),
            interface: "mcp".to_owned(),
            ..CallContext::default()
        };
        self.run(call, input)
    }

    /// Call `command` as the space's person at a terminal: the host counts the caller a person.
    pub fn person(&self, command: &str, input: Value) -> Value {
        self.run(self.person_context(command), input)
    }

    /// Call `command` over CLI as the operator with an explicit output budget.
    pub fn call_with_budget(&self, command: &str, input: Value, budget: u64) -> Value {
        let mut call = self.person_context(command);
        call.person = false;
        call.output_budget = Some(budget);
        self.run(call, input)
    }

    /// Call `command` as the space's person deciding on the page at `level`, pulling `excluded`
    /// out.
    pub fn page(&self, command: &str, input: Value, level: &str, excluded: &[&str]) -> Value {
        let mut call = self.person_context(command);
        call.person = false;
        call.interface = "mcp".to_owned();
        call.person_decision = Some(PersonDecision {
            surface: "mcp".to_owned(),
            person: "local/ada".to_owned(),
            level: level.to_owned(),
            excluded: excluded.iter().map(|id| (*id).to_owned()).collect(),
            ..PersonDecision::default()
        });
        self.run(call, input)
    }

    /// Call `command` as the person page renders page `page` of a preview: the stdio caller
    /// acting for `ada`, with `CallContext.preview_page` set.
    pub fn paged(&self, command: &str, input: Value, page: u32) -> Value {
        let call = CallContext {
            command: command.to_owned(),
            trace_id: "t".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "agent".to_owned(),
            actor_id: Some("gardener-bot".to_owned()),
            on_behalf_of: Some("ada".to_owned()),
            preview_page: Some(page),
            ..CallContext::default()
        };
        self.run(call, input)
    }

    pub fn person_context(&self, command: &str) -> CallContext {
        CallContext {
            command: command.to_owned(),
            trace_id: "t".to_owned(),
            space: Some("main".to_owned()),
            spaces: vec!["main".to_owned()],
            actor_kind: "human".to_owned(),
            actor_id: Some("ada".to_owned()),
            on_behalf_of: Some("ada".to_owned()),
            interface: "cli".to_owned(),
            person: true,
            ..CallContext::default()
        }
    }

    pub fn run(&self, call: CallContext, input: Value) -> Value {
        let command = call.command.clone();
        let mut cx = Cx::new(call, self.clone());
        umbel_plugin_ideas::plugin()
            .handle(&command, input, &mut cx)
            .into_value()
    }

    /// The decisions recorded so far, as `(wording id, "affirm" | "withdraw")`.
    pub fn decided(&self) -> Vec<(String, &'static str)> {
        self.state
            .lock()
            .unwrap()
            .decides
            .iter()
            .map(|(id, decision)| {
                let name = match decision {
                    Decision::Affirm => "affirm",
                    Decision::Withdraw => "withdraw",
                };
                (id.clone(), name)
            })
            .collect()
    }

    /// A record's body.
    pub fn body(&self, kind: &str, id: &str) -> Option<Value> {
        self.state
            .lock()
            .unwrap()
            .records
            .get(&(kind.to_owned(), id.to_owned()))
            .cloned()
    }
}
