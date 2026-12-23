//! Content-level key-echo guard for streamed `200` model SSE responses (phase 5 specification, 4.2 and
//! 10.2.3 step 6; #3440). Mirrors `endpoints/loam/packages/host/src/copilot-stream-guard.ts` and passes the
//! shared cross-language fixture `endpoints/loam/packages/manifest/test/fixtures/model-stream-redaction-cases.json`.
//!
//! When a provider key is configured, raw SSE frames are held in a FIFO queue until every channel they
//! contributed to (raw wire, raw JSON-unescaped wire, decoded SSE comments, per-block / per-choice / per-tool
//! decoded deltas, consumer-aligned index-agnostic Anthropic and `choices[0]` OpenAI channels, the Responses channels
//! its event grammar (`model_stream_guard/responses.rs`) names, incrementally
//! unescaped tool JSON deltas, and cross-field `all_deltas`) has advanced at least `key.chars - 1` Unicode
//! scalar values past the frame's end offset (including any pending `\uXXXX` escape length up to 5) or is
//! closed with no live key prefix. Terminal completion frames (`[DONE]`, `message_stop`, `response.completed`) stay
//! held until guarded EOF. On any match or uninspectable JSON `data:` payload, the entire held queue is dropped and the
//! stream fails closed with `MODEL_STREAM_REFUSED`, guaranteeing zero prefix leakage. Exceeding the
//! incremental `1 MiB` hold-back byte cap, `4,096` queued-frame cap, `1,024` tracked-state cap, or `64`-level
//! JSON depth cap fails closed with `MODEL_STREAM_LIMIT`. Keyless providers pass through verbatim.
//!
//! Two joins reach past one block, call or stream (#5545; `model_stream_guard/calls.rs`): a run's reply joins the
//! text of its requests, so an answer's text is also matched from where the request's own earlier replies left the
//! key (`run:*`), and the runtime joins a call's arguments where it places them, and the panel by id (`call:*`). Both
//! follow only what the runtime reads: a value of the wrong type that it would join is refused.

mod calls;
mod matcher;
mod responses;

pub use calls::earlier_reply;
use matcher::{JsonEscapeDecoder, KmpMatcher};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};

/// Default cap on unreleased raw buffered UTF-8 bytes (partial frame + FIFO queue).
pub const HOLD_BACK_MAX_BYTES: usize = 1_048_576;

/// Maximum combined tracked channels + sealed block/choice/metadata IDs per stream.
const MAX_CHANNELS: usize = 1_024;

/// Maximum distinct queued frames held simultaneously.
const MAX_QUEUED_FRAMES: usize = 4_096;

/// Maximum JSON nesting depth enforced identically across Rust and TypeScript.
const MAX_JSON_DEPTH: usize = 64;

/// Maximum safe JS integer (`2^53 - 1`), matching `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

const RAW_WIRE: &str = "raw:wire";
const RAW_UNESC: &str = "raw:unesc";
const SSE_COMMENT: &str = "sse:comment";
const SSE_COMMENT_UNESC: &str = "sse:comment:unesc";
const ALL_DELTAS: &str = "all:deltas";
const ALL_DELTAS_UNESC: &str = "all:deltas_unesc";

/// Channels whose frames clear as soon as no live key prefix covers them, since nothing ever closes the channel.
const CLEARS_WHEN_IDLE: [&str; 5] = ["anth:all:", "oai:pos0:", "resp:", "run:", "call:"];

/// The joined channels whose text the runtime sends as a reply's, so a run's reply joins it to earlier requests'.
/// Anthropic's is `run:text`, which `StreamCalls` names itself: `anth:all:text` holds text the runtime drops.
const REPLY_TEXT: [&str; 2] = ["oai:pos0:content", "resp:all:text"];

/// Channels that follow what the runtime joins beyond a call or a request, capped apart from the rest (#5545).
fn joined_beyond(name: &str) -> bool {
    name.starts_with("run:") || name.starts_with("call:")
}

#[derive(Debug, PartialEq, Eq)]
pub enum StreamGuardStep {
    Emit(String),
    Refused,
    Limit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IngestOutcome {
    Ok,
    Refused,
    Limit,
}

struct ChannelState {
    kmp_state: usize,
    offset: usize,
    closed: bool,
    clear_when_idle: bool,
    unescaper: Option<JsonEscapeDecoder>,
}

struct QueuedFrame {
    raw: String,
    bytes: usize,
    deps: HashMap<String, usize>,
    hold_until_eof: bool,
}

struct ParsedSseFrame<'a> {
    /// The frame's last `event:` name.
    event: Option<&'a str>,
    data: Option<String>,
    comments: Vec<&'a str>,
    blank_only: bool,
}

/// Extracts SSE `data:` payload and comment text from one raw SSE frame per WHATWG EventSource framing.
fn parse_sse_frame(frame: &str, strip_leading_bom: bool) -> ParsedSseFrame<'_> {
    let mut data_lines: Vec<&str> = Vec::new();
    let mut comments: Vec<&str> = Vec::new();
    let mut event = None;
    let mut saw_field_or_comment = false;
    let mut first_line = true;
    let bytes = frame.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len {
        let mut line_end = i;
        while line_end < len && bytes[line_end] != b'\n' && bytes[line_end] != b'\r' {
            line_end += 1;
        }
        let mut line = &frame[i..line_end];
        if first_line {
            first_line = false;
            if strip_leading_bom && let Some(stripped) = line.strip_prefix('\u{FEFF}') {
                line = stripped;
            }
        }
        if line_end < len {
            i = if bytes[line_end] == b'\r' && line_end + 1 < len && bytes[line_end + 1] == b'\n' {
                line_end + 2
            } else {
                line_end + 1
            };
        } else {
            i = len;
        }
        if line.is_empty() {
            continue;
        }
        saw_field_or_comment = true;
        if let Some(rest) = line.strip_prefix(':') {
            comments.push(rest.strip_prefix(' ').unwrap_or(rest));
        } else if line == "data" {
            data_lines.push("");
        } else if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        } else if line == "event" {
            event = Some("");
        } else if let Some(rest) = line.strip_prefix("event:") {
            event = Some(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    ParsedSseFrame {
        event,
        data: if data_lines.is_empty() {
            None
        } else {
            Some(data_lines.join("\n"))
        },
        comments,
        blank_only: !saw_field_or_comment,
    }
}

/// Whether a value the runtime reads as a list is one, or is left out.
fn list_or_nothing(value: Option<&Value>) -> bool {
    matches!(value, None | Some(Value::Null | Value::Array(_)))
}

/// Checks JSON bracket nesting depth in O(N) before invoking `serde_json`, matching TS `MAX_JSON_DEPTH`.
fn json_depth_exceeds(text: &str, max_depth: usize) -> bool {
    let mut depth = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    for b in text.bytes() {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
        } else if b == b'"' {
            in_string = true;
        } else if b == b'{' || b == b'[' {
            depth += 1;
            if depth > max_depth {
                return true;
            }
        } else if b == b'}' || b == b']' {
            depth = depth.saturating_sub(1);
        }
    }
    false
}

fn is_canonical_int_str(s: &str) -> bool {
    if s == "0" {
        return true;
    }
    let digits = s.strip_prefix('-').unwrap_or(s);
    let mut chars = digits.bytes();
    matches!(chars.next(), Some(b'1'..=b'9')) && chars.all(|b| b.is_ascii_digit())
}

/// Canonicalizes a JS safe integer or canonical safe-integer string (`"0"` === `0` === `0.0` === `-0.0`).
fn canonical_safe_index(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::Number(num)) => {
            if let Some(i) = num.as_i64() {
                if (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&i) {
                    return Some(i.to_string());
                }
                return None;
            }
            if let Some(u) = num.as_u64() {
                if u <= MAX_SAFE_INT as u64 {
                    return Some(u.to_string());
                }
                return None;
            }
            if let Some(f) = num.as_f64()
                && f.is_finite()
                && f.fract() == 0.0
                && f >= -(MAX_SAFE_INT as f64)
                && f <= (MAX_SAFE_INT as f64)
            {
                let i = f as i64;
                return Some(i.to_string());
            }
            None
        }
        Some(Value::String(s)) if is_canonical_int_str(s) => s
            .parse::<i64>()
            .ok()
            .filter(|i| (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(i))
            .map(|i| i.to_string()),
        _ => None,
    }
}

fn index_token(value: Option<&Value>, fallback: &str) -> String {
    canonical_safe_index(value).unwrap_or_else(|| fallback.to_owned())
}

/// Where a request's earlier replies left the key, raw and unescaped.
#[derive(Default)]
struct Earlier {
    state: usize,
    unesc_state: usize,
    unescaper: JsonEscapeDecoder,
}

impl Earlier {
    /// Whether the replies end within the key: if not, the answer's own channels cover the join.
    fn within_key(&self) -> bool {
        self.state > 0 || self.unesc_state > 0 || self.unescaper.pending_len() > 0
    }
}

/// Streaming SSE key-echo guard: holds raw SSE frames in a FIFO queue until cleared across raw wire,
/// JSON string leaves, SSE comments, per-channel and consumer-aligned deltas (including double-escaped
/// tool JSON), and `all_deltas`.
pub struct ModelStreamGuard {
    kmp: Option<KmpMatcher>,
    hold_chars: usize,
    max_hold_bytes: usize,
    terminated: bool,
    saw_any_frame: bool,

    // Fast pre-scan across raw chunks so an unterminated frame containing the key aborts immediately.
    chunk_raw_state: usize,
    chunk_unesc_state: usize,
    chunk_unescaper: JsonEscapeDecoder,

    // Incremental SSE frame accumulator.
    partial: String,
    line_start: usize,
    scan_pos: usize,

    // Per-frame channels, prefix index, consumer tool-index trackers, & FIFO release queue.
    channels: HashMap<String, ChannelState>,
    prefix_channels: HashMap<String, Vec<String>>,
    closed_blocks: HashSet<String>,
    closed_choices: HashSet<String>,
    closed_metadata: HashSet<String>,
    /// The Responses event grammar a stream's `response.` events must follow.
    responses: responses::ResponsesGrammar,
    last_tool_by_choice: HashMap<String, String>,
    last_pos0_tool: Option<String>,
    /// Where the runtime puts the stream's text and tool calls.
    calls: calls::StreamCalls,
    /// Where the request's earlier replies left the key, when they end within it.
    earlier: Earlier,
    joined_beyond: usize,
    queue: VecDeque<QueuedFrame>,
    queued_bytes: usize,
}

impl ModelStreamGuard {
    pub fn new(key: Option<&str>) -> Self {
        Self::with_max_hold_bytes(key, HOLD_BACK_MAX_BYTES)
    }

    /// A guard for an answer whose text follows `earlier`, the model's text already in the request
    /// (`earlier_reply`). A whole key in that is history, already sent, and refuses nothing.
    pub fn after(key: Option<&str>, earlier: &str) -> Self {
        let mut guard = Self::new(key);
        if let Some(kmp) = &guard.kmp {
            let Earlier {
                state,
                unesc_state,
                unescaper,
            } = &mut guard.earlier;
            for ch in earlier.chars() {
                *state = kmp.step(*state, ch).0;
            }
            unescaper.feed(earlier, &mut |ch| {
                *unesc_state = kmp.step(*unesc_state, ch).0;
                false
            });
        }
        guard
    }

    pub fn with_max_hold_bytes(key: Option<&str>, max_hold_bytes: usize) -> Self {
        let mut channels = HashMap::new();
        let (kmp, hold_chars) = match key {
            Some(k) if !k.is_empty() => {
                let matcher = KmpMatcher::new(k);
                let hold = matcher.pattern.len().saturating_sub(1);
                channels.insert(
                    RAW_WIRE.to_owned(),
                    ChannelState {
                        kmp_state: 0,
                        offset: 0,
                        closed: false,
                        clear_when_idle: false,
                        unescaper: None,
                    },
                );
                channels.insert(
                    RAW_UNESC.to_owned(),
                    ChannelState {
                        kmp_state: 0,
                        offset: 0,
                        closed: false,
                        clear_when_idle: false,
                        unescaper: Some(JsonEscapeDecoder::default()),
                    },
                );
                channels.insert(
                    SSE_COMMENT.to_owned(),
                    ChannelState {
                        kmp_state: 0,
                        offset: 0,
                        closed: false,
                        clear_when_idle: true,
                        unescaper: None,
                    },
                );
                channels.insert(
                    SSE_COMMENT_UNESC.to_owned(),
                    ChannelState {
                        kmp_state: 0,
                        offset: 0,
                        closed: false,
                        clear_when_idle: true,
                        unescaper: Some(JsonEscapeDecoder::default()),
                    },
                );
                channels.insert(
                    ALL_DELTAS.to_owned(),
                    ChannelState {
                        kmp_state: 0,
                        offset: 0,
                        closed: false,
                        clear_when_idle: false,
                        unescaper: None,
                    },
                );
                channels.insert(
                    ALL_DELTAS_UNESC.to_owned(),
                    ChannelState {
                        kmp_state: 0,
                        offset: 0,
                        closed: false,
                        clear_when_idle: false,
                        unescaper: Some(JsonEscapeDecoder::default()),
                    },
                );
                (Some(matcher), hold)
            }
            _ => (None, 0),
        };
        Self {
            kmp,
            hold_chars,
            max_hold_bytes,
            terminated: false,
            saw_any_frame: false,
            chunk_raw_state: 0,
            chunk_unesc_state: 0,
            chunk_unescaper: JsonEscapeDecoder::default(),
            partial: String::new(),
            line_start: 0,
            scan_pos: 0,
            channels,
            prefix_channels: HashMap::new(),
            closed_blocks: HashSet::new(),
            closed_choices: HashSet::new(),
            closed_metadata: HashSet::new(),
            responses: responses::ResponsesGrammar::default(),
            last_tool_by_choice: HashMap::new(),
            last_pos0_tool: None,
            calls: calls::StreamCalls::default(),
            earlier: Earlier::default(),
            joined_beyond: 0,
            queue: VecDeque::new(),
            queued_bytes: 0,
        }
    }

    /// Ingests one UTF-8 chunk incrementally and returns cleared frames to emit, or a terminal refusal/limit.
    pub fn take(&mut self, chunk: &str) -> StreamGuardStep {
        if self.kmp.is_none() {
            return StreamGuardStep::Emit(chunk.to_owned());
        }
        if self.terminated {
            return StreamGuardStep::Refused;
        }
        if chunk.is_empty() {
            return StreamGuardStep::Emit(String::new());
        }

        if self.prescan_chunk(chunk) {
            return self.fail_refused();
        }
        self.process_chunk_incremental(chunk, false)
    }

    /// Flushes any trailing bytes and remaining held frames at clean EOF.
    pub fn finish(&mut self, tail: &str) -> StreamGuardStep {
        if self.kmp.is_none() {
            return StreamGuardStep::Emit(tail.to_owned());
        }
        if self.terminated {
            return StreamGuardStep::Refused;
        }

        if !tail.is_empty() && self.prescan_chunk(tail) {
            return self.fail_refused();
        }
        if self.flush_prescan() {
            return self.fail_refused();
        }

        let mut out = match self.process_chunk_incremental(tail, true) {
            StreamGuardStep::Emit(text) => text,
            other => return other,
        };

        // Flush any trailing incomplete JSON escapes on all unescaped channels before releasing EOF frames.
        let kmp = self.kmp.as_ref().expect("kmp present");
        for state in self.channels.values_mut() {
            if let Some(unescaper) = state.unescaper.as_mut() {
                let mut kmp_state = state.kmp_state;
                let mut offset = state.offset;
                let matched = unescaper.flush(&mut |ch| {
                    let (next, hit) = kmp.step(kmp_state, ch);
                    kmp_state = next;
                    offset += 1;
                    hit
                });
                state.kmp_state = kmp_state;
                state.offset = offset;
                if matched {
                    return self.fail_refused();
                }
            }
        }

        while let Some(entry) = self.queue.pop_front() {
            self.queued_bytes -= entry.bytes;
            out.push_str(&entry.raw);
        }
        StreamGuardStep::Emit(out)
    }

    fn process_chunk_incremental(&mut self, chunk: &str, eof: bool) -> StreamGuardStep {
        let mut out = String::new();
        let bytes = chunk.as_bytes();
        let len = bytes.len();
        let mut cursor = 0usize;

        while cursor < len {
            let end_of_piece = next_feed_boundary(bytes, cursor);
            let piece = &chunk[cursor..end_of_piece];
            cursor = end_of_piece;

            self.partial.push_str(piece);

            if let Some(frame) = self.extract_one_frame(false) {
                if self.queued_bytes + frame.len() + self.partial.len() > self.max_hold_bytes {
                    return self.fail_limit();
                }
                match self.ingest_frame(frame) {
                    IngestOutcome::Ok => out.push_str(&self.release_ready()),
                    IngestOutcome::Refused => return self.fail_refused(),
                    IngestOutcome::Limit => return self.fail_limit(),
                }
            } else if self.partial.len() + self.queued_bytes > self.max_hold_bytes {
                return self.fail_limit();
            }
        }

        if eof {
            while let Some(frame) = self.extract_one_frame(true) {
                if self.queued_bytes + frame.len() + self.partial.len() > self.max_hold_bytes {
                    return self.fail_limit();
                }
                match self.ingest_frame(frame) {
                    IngestOutcome::Ok => out.push_str(&self.release_ready()),
                    IngestOutcome::Refused => return self.fail_refused(),
                    IngestOutcome::Limit => return self.fail_limit(),
                }
            }
            if self.partial.len() + self.queued_bytes > self.max_hold_bytes {
                return self.fail_limit();
            }
        }

        StreamGuardStep::Emit(out)
    }

    fn extract_one_frame(&mut self, eof: bool) -> Option<String> {
        let bytes = self.partial.as_bytes();
        let len = bytes.len();
        let mut line_start = self.line_start;
        let mut i = self.scan_pos;

        while i < len {
            let b = bytes[i];
            if b == b'\n' {
                let next = i + 1;
                if line_start == i {
                    let raw = self.partial[..next].to_owned();
                    self.partial.drain(..next);
                    self.line_start = 0;
                    self.scan_pos = 0;
                    return Some(raw);
                }
                line_start = next;
                i = next;
            } else if b == b'\r' {
                if i + 1 == len && !eof {
                    break;
                }
                let next = if i + 1 < len && bytes[i + 1] == b'\n' {
                    i + 2
                } else {
                    i + 1
                };
                if line_start == i {
                    let raw = self.partial[..next].to_owned();
                    self.partial.drain(..next);
                    self.line_start = 0;
                    self.scan_pos = 0;
                    return Some(raw);
                }
                line_start = next;
                i = next;
            } else {
                i += 1;
            }
        }

        if eof && len > 0 {
            let raw = std::mem::take(&mut self.partial);
            self.line_start = 0;
            self.scan_pos = 0;
            return Some(raw);
        }

        self.line_start = line_start;
        self.scan_pos = i;
        None
    }

    fn fail_refused(&mut self) -> StreamGuardStep {
        self.terminated = true;
        self.partial.clear();
        self.queue.clear();
        self.queued_bytes = 0;
        StreamGuardStep::Refused
    }

    fn fail_limit(&mut self) -> StreamGuardStep {
        self.terminated = true;
        self.partial.clear();
        self.queue.clear();
        self.queued_bytes = 0;
        StreamGuardStep::Limit
    }

    fn prescan_chunk(&mut self, text: &str) -> bool {
        let kmp = self.kmp.as_ref().expect("kmp present");
        for ch in text.chars() {
            let (next, matched) = kmp.step(self.chunk_raw_state, ch);
            if matched {
                return true;
            }
            self.chunk_raw_state = next;
        }
        let mut unesc_state = self.chunk_unesc_state;
        let hit = self.chunk_unescaper.feed(text, &mut |ch| {
            let (next, matched) = kmp.step(unesc_state, ch);
            unesc_state = next;
            matched
        });
        self.chunk_unesc_state = unesc_state;
        hit
    }

    fn flush_prescan(&mut self) -> bool {
        let kmp = self.kmp.as_ref().expect("kmp present");
        let mut unesc_state = self.chunk_unesc_state;
        let hit = self.chunk_unescaper.flush(&mut |ch| {
            let (next, matched) = kmp.step(unesc_state, ch);
            unesc_state = next;
            matched
        });
        self.chunk_unesc_state = unesc_state;
        hit
    }

    fn state_budget_count(&self) -> usize {
        self.channels.len() - self.joined_beyond
            + self.closed_blocks.len()
            + self.closed_choices.len()
            + self.closed_metadata.len()
            + self.last_tool_by_choice.len()
            + self.responses.size()
    }

    fn register_prefix(&mut self, name: &str) {
        let prefix = if let Some(rest) = name.strip_prefix("anth:") {
            if rest.starts_with("all:") {
                None
            } else {
                rest.find(':').map(|pos| &name[..5 + pos + 1])
            }
        } else if let Some(rest) = name.strip_prefix("oai:") {
            if rest.starts_with("pos0:") {
                None
            } else {
                rest.find(':').map(|pos| &name[..4 + pos + 1])
            }
        } else {
            None
        };
        if let Some(prefix) = prefix {
            self.prefix_channels
                .entry(prefix.to_owned())
                .or_default()
                .push(name.to_owned());
        }
    }

    fn close_channel(&mut self, name: &str) -> IngestOutcome {
        if let Some(state) = self.channels.get_mut(name) {
            state.closed = true;
        }
        if !self.closed_metadata.contains(name) {
            if self.state_budget_count() >= MAX_CHANNELS {
                return IngestOutcome::Limit;
            }
            self.closed_metadata.insert(name.to_owned());
        }
        IngestOutcome::Ok
    }

    fn seal_block(&mut self, idx: &str) -> IngestOutcome {
        if self.closed_blocks.contains(idx) {
            return IngestOutcome::Ok;
        }
        if self.state_budget_count() >= MAX_CHANNELS {
            return IngestOutcome::Limit;
        }
        self.closed_blocks.insert(idx.to_owned());
        let prefix = format!("anth:{idx}:");
        self.close_indexed_prefix(&prefix);
        IngestOutcome::Ok
    }

    fn seal_choice(&mut self, c_idx: &str) -> IngestOutcome {
        if self.closed_choices.contains(c_idx) {
            return IngestOutcome::Ok;
        }
        if self.state_budget_count() >= MAX_CHANNELS {
            return IngestOutcome::Limit;
        }
        self.closed_choices.insert(c_idx.to_owned());
        let prefix = format!("oai:{c_idx}:");
        self.close_indexed_prefix(&prefix);
        IngestOutcome::Ok
    }

    fn close_indexed_prefix(&mut self, prefix: &str) {
        if let Some(names) = self.prefix_channels.get(prefix) {
            for name in names {
                if let Some(state) = self.channels.get_mut(name) {
                    state.closed = true;
                }
            }
        }
    }

    fn feed_channel(
        &mut self,
        name: &str,
        text: &str,
        unescaped: bool,
        deps: &mut HashMap<String, usize>,
    ) -> IngestOutcome {
        if !text.is_empty() && self.closed_metadata.contains(name) {
            return IngestOutcome::Refused;
        }
        if !self.channels.contains_key(name) {
            let count = if joined_beyond(name) {
                self.joined_beyond
            } else {
                self.state_budget_count()
            };
            if count >= MAX_CHANNELS {
                return IngestOutcome::Limit;
            }
            self.joined_beyond += usize::from(joined_beyond(name));
            let mut state = ChannelState {
                kmp_state: 0,
                offset: 0,
                closed: false,
                clear_when_idle: CLEARS_WHEN_IDLE
                    .iter()
                    .any(|prefix| name.starts_with(prefix)),
                unescaper: unescaped.then(JsonEscapeDecoder::default),
            };
            if name.starts_with("run:") {
                if unescaped {
                    state.kmp_state = self.earlier.unesc_state;
                    state.unescaper = Some(self.earlier.unescaper.clone());
                } else {
                    state.kmp_state = self.earlier.state;
                }
            }
            self.channels.insert(name.to_owned(), state);
            self.register_prefix(name);
        }
        let kmp = self.kmp.as_ref().expect("kmp present");
        let state = self.channels.get_mut(name).expect("channel present");
        if state.closed && !text.is_empty() {
            return IngestOutcome::Refused;
        }
        if let Some(unescaper) = state.unescaper.as_mut() {
            let mut kmp_state = state.kmp_state;
            let mut offset = state.offset;
            let matched = unescaper.feed(text, &mut |ch| {
                let (next, hit) = kmp.step(kmp_state, ch);
                kmp_state = next;
                offset += 1;
                hit
            });
            state.kmp_state = kmp_state;
            state.offset = offset;
            if matched {
                return IngestOutcome::Refused;
            }
            deps.insert(name.to_owned(), state.offset + unescaper.pending_len());
        } else {
            for ch in text.chars() {
                let (next, matched) = kmp.step(state.kmp_state, ch);
                state.kmp_state = next;
                state.offset += 1;
                if matched {
                    return IngestOutcome::Refused;
                }
            }
            deps.insert(name.to_owned(), state.offset);
        }
        if REPLY_TEXT.contains(&name) && self.earlier.within_key() {
            return self.feed_pair(&format!("run:{name}"), text, deps);
        }
        IngestOutcome::Ok
    }

    fn feed_delta(
        &mut self,
        channel: &str,
        text: &str,
        double_escaped: bool,
        deps: &mut HashMap<String, usize>,
        aggregate_channel: Option<&str>,
    ) -> IngestOutcome {
        if text.is_empty() {
            return IngestOutcome::Ok;
        }
        let res = self.feed_channel(channel, text, false, deps);
        if res != IngestOutcome::Ok {
            return res;
        }
        if double_escaped {
            let unesc_name = format!("{channel}:unesc");
            let res = self.feed_channel(&unesc_name, text, true, deps);
            if res != IngestOutcome::Ok {
                return res;
            }
        }
        if let Some(agg) = aggregate_channel {
            let res = self.feed_channel(agg, text, false, deps);
            if res != IngestOutcome::Ok {
                return res;
            }
            if double_escaped {
                let unesc_name = format!("{agg}:unesc");
                let res = self.feed_channel(&unesc_name, text, true, deps);
                if res != IngestOutcome::Ok {
                    return res;
                }
            }
        }
        let res = self.feed_channel(ALL_DELTAS, text, false, deps);
        if res != IngestOutcome::Ok {
            return res;
        }
        self.feed_channel(ALL_DELTAS_UNESC, text, true, deps)
    }

    fn scan_json_value(&self, root: &Value) -> IngestOutcome {
        let kmp = self.kmp.as_ref().expect("kmp present");
        let mut stack: Vec<&Value> = vec![root];
        while let Some(current) = stack.pop() {
            match current {
                Value::String(s) => {
                    if string_matches(kmp, s) {
                        return IngestOutcome::Refused;
                    }
                }
                Value::Array(items) => {
                    for item in items.iter().rev() {
                        stack.push(item);
                    }
                }
                Value::Object(map) => {
                    for (key, val) in map {
                        if string_matches(kmp, key) {
                            return IngestOutcome::Refused;
                        }
                        stack.push(val);
                    }
                }
                _ => {}
            }
        }
        IngestOutcome::Ok
    }

    fn ingest_frame(&mut self, raw: String) -> IngestOutcome {
        let is_first_frame = !self.saw_any_frame;
        self.saw_any_frame = true;
        // Each decoder on the way to the runtime drops one byte order mark and the guard reads past one, so behind a
        // second it could miss a frame that the runtime reads.
        if is_first_frame && raw.starts_with("\u{FEFF}\u{FEFF}") {
            return IngestOutcome::Refused;
        }
        let bytes = raw.len();
        let mut deps = HashMap::new();

        // 1. Raw wire and raw JSON-unescaped wire.
        let res = self.feed_channel(RAW_WIRE, &raw, false, &mut deps);
        if res != IngestOutcome::Ok {
            return res;
        }
        let res = self.feed_channel(RAW_UNESC, &raw, true, &mut deps);
        if res != IngestOutcome::Ok {
            return res;
        }

        let (event, data, comments, blank_only) = {
            let parsed_sse = parse_sse_frame(&raw, is_first_frame);
            (
                parsed_sse.event.map(str::to_owned),
                parsed_sse.data,
                parsed_sse
                    .comments
                    .into_iter()
                    .map(str::to_owned)
                    .collect::<Vec<_>>(),
                parsed_sse.blank_only,
            )
        };

        // Coalesce blank-only frames onto the tail queue entry so 1-byte blank lines cannot multiply metadata heap.
        if blank_only && let Some(tail) = self.queue.back_mut() {
            tail.raw.push_str(&raw);
            tail.bytes += bytes;
            for (ch, end) in deps {
                tail.deps.insert(ch, end);
            }
            self.queued_bytes += bytes;
            return IngestOutcome::Ok;
        }

        // 2. Decoded SSE comment channels (catches keys split across `: ...` comment frames).
        for comment in &comments {
            if comment.is_empty() {
                continue;
            }
            let res = self.feed_channel(SSE_COMMENT, comment, false, &mut deps);
            if res != IngestOutcome::Ok {
                return res;
            }
            let res = self.feed_channel(SSE_COMMENT_UNESC, comment, true, &mut deps);
            if res != IngestOutcome::Ok {
                return res;
            }
        }

        // 3-4. SSE `data:` JSON inspection + per-channel and consumer-aligned delta buffers + `all_deltas`.
        let mut hold_until_eof = false;
        if let Some(data) = data {
            // The whitespace JSON allows: `trim()` alone also drops characters that the hosted relay's keeps.
            let trimmed = data.trim_matches([' ', '\t', '\r', '\n']);
            if !trimmed.is_empty() {
                if trimmed == "[DONE]" {
                    hold_until_eof = true;
                } else {
                    if json_depth_exceeds(&data, MAX_JSON_DEPTH) {
                        return IngestOutcome::Limit;
                    }
                    let Ok(parsed) = serde_json::from_str::<Value>(&data) else {
                        // Fail closed on uninspectable keyed `data:` payloads (closes Rust/browser parser differentials).
                        return IngestOutcome::Refused;
                    };
                    if self.scan_json_value(&parsed) != IngestOutcome::Ok {
                        return IngestOutcome::Refused;
                    }
                    let res = self.feed_block_event(event.as_deref(), &parsed, &mut deps);
                    if res != IngestOutcome::Ok {
                        return res;
                    }
                    let (outcome, hold) = self.ingest_parsed_event(&parsed, &mut deps);
                    if outcome != IngestOutcome::Ok {
                        return outcome;
                    }
                    if hold {
                        hold_until_eof = true;
                    }
                }
            }
        }

        if self.queue.len() >= MAX_QUEUED_FRAMES {
            return IngestOutcome::Limit;
        }
        self.queue.push_back(QueuedFrame {
            raw,
            bytes,
            deps,
            hold_until_eof,
        });
        self.queued_bytes += bytes;
        IngestOutcome::Ok
    }

    fn ingest_parsed_event(
        &mut self,
        parsed: &Value,
        deps: &mut HashMap<String, usize>,
    ) -> (IngestOutcome, bool) {
        let Some(obj) = parsed.as_object() else {
            return (IngestOutcome::Ok, false);
        };
        let mut hold_until_eof = false;

        // Anthropic streaming events.
        match obj.get("type").and_then(Value::as_str) {
            Some("message_stop") => {
                hold_until_eof = true;
            }
            Some("content_block_start") => {
                let idx = index_token(obj.get("index"), "_");
                if let Some(block) = obj.get("content_block").and_then(Value::as_object) {
                    let fields: [(&str, Option<&str>, Option<&str>, bool); 4] = [
                        (
                            "text",
                            Some("anth:all:text"),
                            block.get("text").and_then(Value::as_str),
                            false,
                        ),
                        (
                            "thinking",
                            Some("anth:all:thinking"),
                            block.get("thinking").and_then(Value::as_str),
                            false,
                        ),
                        (
                            "tool_name",
                            None,
                            block.get("name").and_then(Value::as_str),
                            false,
                        ),
                        (
                            "json",
                            Some("anth:all:json"),
                            block.get("input").and_then(Value::as_str),
                            true,
                        ),
                    ];
                    for (suffix, agg, val, dbl) in fields {
                        if let Some(text) = val
                            && !text.is_empty()
                        {
                            if self.closed_blocks.contains(&idx) {
                                return (IngestOutcome::Refused, false);
                            }
                            let ch = format!("anth:{idx}:{suffix}");
                            let res = self.feed_delta(&ch, text, dbl, deps, agg);
                            if res != IngestOutcome::Ok {
                                return (res, false);
                            }
                        }
                    }
                }
            }
            Some("content_block_delta") => {
                let idx = index_token(obj.get("index"), "_");
                let tool_name_ch = format!("anth:{idx}:tool_name");
                if self.channels.contains_key(&tool_name_ch) {
                    let closed = self.close_channel(&tool_name_ch);
                    if closed != IngestOutcome::Ok {
                        return (closed, false);
                    }
                }
                if let Some(delta) = obj.get("delta").and_then(Value::as_object) {
                    let fields: [(&str, &str, Option<&str>, bool); 4] = [
                        (
                            "text",
                            "anth:all:text",
                            delta.get("text").and_then(Value::as_str),
                            false,
                        ),
                        (
                            "thinking",
                            "anth:all:thinking",
                            delta.get("thinking").and_then(Value::as_str),
                            false,
                        ),
                        (
                            "sig",
                            "anth:all:sig",
                            delta.get("signature").and_then(Value::as_str),
                            false,
                        ),
                        (
                            "json",
                            "anth:all:json",
                            delta.get("partial_json").and_then(Value::as_str),
                            true,
                        ),
                    ];
                    for (suffix, agg, val, dbl) in fields {
                        if let Some(text) = val
                            && !text.is_empty()
                        {
                            if self.closed_blocks.contains(&idx) {
                                return (IngestOutcome::Refused, false);
                            }
                            let ch = format!("anth:{idx}:{suffix}");
                            let res = self.feed_delta(&ch, text, dbl, deps, Some(agg));
                            if res != IngestOutcome::Ok {
                                return (res, false);
                            }
                        }
                    }
                }
            }
            Some("content_block_stop") => {
                let idx = index_token(obj.get("index"), "_");
                let sealed = self.seal_block(&idx);
                if sealed != IngestOutcome::Ok {
                    return (sealed, false);
                }
            }
            _ => {}
        }

        // OpenAI Responses API events, each named `response.…`.
        if let Some(kind) = obj.get("type").and_then(Value::as_str)
            && kind.starts_with("response.")
        {
            if matches!(
                kind,
                "response.completed" | "response.incomplete" | "response.failed"
            ) {
                hold_until_eof = true;
            }
            let room = MAX_CHANNELS.saturating_sub(self.state_budget_count());
            match self.responses.event(kind, obj, room) {
                Err(outcome) => return (outcome, false),
                Ok(feeds) => {
                    for (name, text) in feeds {
                        let res = self.feed_pair(&name, &text, deps);
                        if res != IngestOutcome::Ok {
                            return (res, false);
                        }
                    }
                }
            }
        }

        // Generic top-level string `delta` (e.g. OpenAI Responses API or custom SSE deltas).
        if let Some(delta_text) = obj.get("delta").and_then(Value::as_str)
            && !delta_text.is_empty()
        {
            let res = self.feed_delta("generic:delta", delta_text, true, deps, None);
            if res != IngestOutcome::Ok {
                return (res, false);
            }
        }

        // OpenAI / OpenAI-compatible Chat Completions `choices[]`. The runtime also reads an object with a `0` key.
        if !list_or_nothing(obj.get("choices")) {
            return (IngestOutcome::Refused, false);
        }
        if let Some(choices) = obj.get("choices").and_then(Value::as_array) {
            for (pos, item) in choices.iter().enumerate() {
                let Some(choice) = item.as_object() else {
                    continue;
                };
                let c_idx = index_token(choice.get("index"), &pos.to_string());
                let is_pos0 = pos == 0;

                if let Some(text) = choice.get("text").and_then(Value::as_str)
                    && !text.is_empty()
                {
                    if self.closed_choices.contains(&c_idx) {
                        return (IngestOutcome::Refused, false);
                    }
                    let ch = format!("oai:{c_idx}:text");
                    let res =
                        self.feed_delta(&ch, text, false, deps, is_pos0.then_some("oai:pos0:text"));
                    if res != IngestOutcome::Ok {
                        return (res, false);
                    }
                }

                if let Some(delta) = choice.get("delta").and_then(Value::as_object) {
                    let simple: [(&str, Option<&str>, Option<&str>); 4] = [
                        (
                            "content",
                            is_pos0.then_some("oai:pos0:content"),
                            delta.get("content").and_then(Value::as_str),
                        ),
                        (
                            "refusal",
                            is_pos0.then_some("oai:pos0:refusal"),
                            delta.get("refusal").and_then(Value::as_str),
                        ),
                        (
                            "reasoning_content",
                            is_pos0.then_some("oai:pos0:reasoning_content"),
                            delta.get("reasoning_content").and_then(Value::as_str),
                        ),
                        (
                            "reasoning",
                            is_pos0.then_some("oai:pos0:reasoning"),
                            delta.get("reasoning").and_then(Value::as_str),
                        ),
                    ];
                    for (suffix, agg, val) in simple {
                        if let Some(text) = val
                            && !text.is_empty()
                        {
                            if self.closed_choices.contains(&c_idx) {
                                return (IngestOutcome::Refused, false);
                            }
                            let ch = format!("oai:{c_idx}:{suffix}");
                            let res = self.feed_delta(&ch, text, false, deps, agg);
                            if res != IngestOutcome::Ok {
                                return (res, false);
                            }
                        }
                    }

                    if is_pos0 && !list_or_nothing(delta.get("tool_calls")) {
                        return (IngestOutcome::Refused, false);
                    }
                    if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                        for (t_pos, tc_item) in tool_calls.iter().enumerate() {
                            if is_pos0 {
                                let placed = self.calls.chat_entry(tc_item);
                                let res = self.feed_placed(placed, deps);
                                if res != IngestOutcome::Ok {
                                    return (res, false);
                                }
                            }
                            let Some(tc) = tc_item.as_object() else {
                                continue;
                            };
                            let explicit_tool_idx = canonical_safe_index(tc.get("index"));
                            let t_idx = explicit_tool_idx
                                .clone()
                                .or_else(|| self.last_tool_by_choice.get(&c_idx).cloned())
                                .unwrap_or_else(|| t_pos.to_string());
                            if let Some(explicit) = &explicit_tool_idx {
                                if !self.last_tool_by_choice.contains_key(&c_idx)
                                    && self.state_budget_count() >= MAX_CHANNELS
                                {
                                    return (IngestOutcome::Limit, false);
                                }
                                self.last_tool_by_choice
                                    .insert(c_idx.clone(), explicit.clone());
                            }
                            let pos0_tool_idx = if is_pos0 {
                                let resolved = explicit_tool_idx
                                    .clone()
                                    .or_else(|| self.last_pos0_tool.clone())
                                    .unwrap_or_else(|| t_pos.to_string());
                                if let Some(explicit) = explicit_tool_idx {
                                    self.last_pos0_tool = Some(explicit);
                                }
                                Some(resolved)
                            } else {
                                None
                            };

                            let id_ch = format!("oai:{c_idx}:tool:{t_idx}:id");
                            let name_ch = format!("oai:{c_idx}:tool:{t_idx}:name");
                            let pos0_id_ch = pos0_tool_idx
                                .as_ref()
                                .map(|ti| format!("oai:pos0:tool:{ti}:id"));
                            let pos0_name_ch = pos0_tool_idx
                                .as_ref()
                                .map(|ti| format!("oai:pos0:tool:{ti}:name"));

                            if let Some(id_text) = tc.get("id").and_then(Value::as_str)
                                && !id_text.is_empty()
                            {
                                if self.closed_choices.contains(&c_idx) {
                                    return (IngestOutcome::Refused, false);
                                }
                                let res = self.feed_delta(
                                    &id_ch,
                                    id_text,
                                    false,
                                    deps,
                                    pos0_id_ch.as_deref(),
                                );
                                if res != IngestOutcome::Ok {
                                    return (res, false);
                                }
                            }
                            if let Some(func) = tc.get("function").and_then(Value::as_object) {
                                if let Some(name) = func.get("name").and_then(Value::as_str)
                                    && !name.is_empty()
                                {
                                    if self.closed_choices.contains(&c_idx) {
                                        return (IngestOutcome::Refused, false);
                                    }
                                    let res = self.feed_delta(
                                        &name_ch,
                                        name,
                                        false,
                                        deps,
                                        pos0_name_ch.as_deref(),
                                    );
                                    if res != IngestOutcome::Ok {
                                        return (res, false);
                                    }
                                }
                                if let Some(args) = func.get("arguments").and_then(Value::as_str)
                                    && !args.is_empty()
                                {
                                    if self.closed_choices.contains(&c_idx) {
                                        return (IngestOutcome::Refused, false);
                                    }
                                    for meta in [
                                        Some(id_ch.as_str()),
                                        Some(name_ch.as_str()),
                                        pos0_id_ch.as_deref(),
                                        pos0_name_ch.as_deref(),
                                    ]
                                    .into_iter()
                                    .flatten()
                                    {
                                        if self.channels.contains_key(meta) {
                                            let closed = self.close_channel(meta);
                                            if closed != IngestOutcome::Ok {
                                                return (closed, false);
                                            }
                                        }
                                    }
                                    let args_ch = format!("oai:{c_idx}:tool:{t_idx}:args");
                                    let pos0_args_ch = pos0_tool_idx
                                        .as_ref()
                                        .map(|ti| format!("oai:pos0:tool:{ti}:args"));
                                    let res = self.feed_delta(
                                        &args_ch,
                                        args,
                                        true,
                                        deps,
                                        pos0_args_ch.as_deref(),
                                    );
                                    if res != IngestOutcome::Ok {
                                        return (res, false);
                                    }
                                }
                            }
                        }
                    }

                    if let Some(legacy_fn) = delta.get("function_call").and_then(Value::as_object) {
                        let fn_name_ch = format!("oai:{c_idx}:fn:name");
                        let pos0_fn_name_ch = is_pos0.then_some("oai:pos0:fn:name");
                        if let Some(name) = legacy_fn.get("name").and_then(Value::as_str)
                            && !name.is_empty()
                        {
                            if self.closed_choices.contains(&c_idx) {
                                return (IngestOutcome::Refused, false);
                            }
                            let res =
                                self.feed_delta(&fn_name_ch, name, false, deps, pos0_fn_name_ch);
                            if res != IngestOutcome::Ok {
                                return (res, false);
                            }
                        }
                        if let Some(args) = legacy_fn.get("arguments").and_then(Value::as_str)
                            && !args.is_empty()
                        {
                            if self.closed_choices.contains(&c_idx) {
                                return (IngestOutcome::Refused, false);
                            }
                            for meta in [Some(fn_name_ch.as_str()), pos0_fn_name_ch]
                                .into_iter()
                                .flatten()
                            {
                                if self.channels.contains_key(meta) {
                                    let closed = self.close_channel(meta);
                                    if closed != IngestOutcome::Ok {
                                        return (closed, false);
                                    }
                                }
                            }
                            let ch = format!("oai:{c_idx}:fn:args");
                            let res = self.feed_delta(
                                &ch,
                                args,
                                true,
                                deps,
                                is_pos0.then_some("oai:pos0:fn:args"),
                            );
                            if res != IngestOutcome::Ok {
                                return (res, false);
                            }
                        }
                    }
                }

                // The runtime ends the calls on any value it finds true, so another type is refused.
                if is_pos0
                    && !matches!(
                        choice.get("finish_reason"),
                        None | Some(Value::Null | Value::String(_))
                    )
                {
                    return (IngestOutcome::Refused, false);
                }
                if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str)
                    && !reason.is_empty()
                {
                    if is_pos0 {
                        self.calls.finish();
                    }
                    let sealed = self.seal_choice(&c_idx);
                    if sealed != IngestOutcome::Ok {
                        return (sealed, false);
                    }
                }
            }
        }

        (IngestOutcome::Ok, hold_until_eof)
    }

    fn release_ready(&mut self) -> String {
        let mut out = String::new();
        while let Some(entry) = self.queue.front() {
            if entry.hold_until_eof {
                break;
            }
            let ready = entry.deps.iter().all(|(ch, end)| {
                self.channels.get(ch).is_none_or(|state| {
                    let pending_len = state
                        .unescaper
                        .as_ref()
                        .map_or(0, JsonEscapeDecoder::pending_len);
                    let cleared_by_distance = state.offset >= end + self.hold_chars;
                    let cleared_by_close = state.closed && state.kmp_state == 0 && pending_len == 0;
                    let cleared_by_idle = state.clear_when_idle
                        && state.offset.saturating_sub(state.kmp_state) >= *end
                        && pending_len == 0;
                    cleared_by_distance || cleared_by_close || cleared_by_idle
                })
            });
            if !ready {
                break;
            }
            let released = self.queue.pop_front().expect("front exists");
            self.queued_bytes -= released.bytes;
            out.push_str(&released.raw);
        }
        out
    }
}

fn next_feed_boundary(bytes: &[u8], start: usize) -> usize {
    let len = bytes.len();
    let mut i = start;
    while i < len {
        if bytes[i] == b'\n' {
            return i + 1;
        }
        if bytes[i] == b'\r' {
            if i + 1 < len && bytes[i + 1] == b'\n' {
                return i + 2;
            }
            return i + 1;
        }
        i += 1;
    }
    len
}

fn string_matches(kmp: &KmpMatcher, text: &str) -> bool {
    if kmp.contains(text) {
        return true;
    }
    if !text.contains('\\') {
        return false;
    }
    let mut dec = JsonEscapeDecoder::default();
    let mut q = 0usize;
    let hit = dec.feed(text, &mut |ch| {
        let (next, matched) = kmp.step(q, ch);
        q = next;
        matched
    });
    if hit {
        return true;
    }
    dec.flush(&mut |ch| {
        let (next, matched) = kmp.step(q, ch);
        q = next;
        matched
    })
}
