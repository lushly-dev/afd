/**
 * @fileoverview Content-level key-echo guard for streamed `200` model SSE responses (phase 5 specification, 4.2 and
 * 10.2.3 step 6; #3440). Mirrors `endpoints/loam/packages/desktop/src-tauri/src/model_stream_guard.rs` and passes the
 * shared cross-language fixture `endpoints/loam/packages/manifest/test/fixtures/model-stream-redaction-cases.json`.
 *
 * When a provider key is configured, raw SSE frames are held in a FIFO queue until every channel they contributed to
 * (raw wire, raw JSON-unescaped wire, decoded SSE comments, per-block / per-choice / per-tool decoded deltas,
 * consumer-aligned index-agnostic Anthropic and `choices[0]` OpenAI channels, the Responses channels its event
 * grammar (`copilot-stream-responses.ts`) names, incrementally unescaped tool JSON deltas, and cross-field `all_deltas`) has advanced at least
 * `key.chars - 1` Unicode scalar values past the frame's end offset (including any pending `\uXXXX` escape length up to
 * 5) or is closed with no live key prefix. Terminal completion frames (`[DONE]`, `message_stop`, `response.completed`)
 * stay held until guarded EOF. On any match or uninspectable JSON `data:`
 * payload, the entire held queue is dropped and the stream fails closed with `MODEL_STREAM_REFUSED`, guaranteeing zero
 * prefix leakage. Exceeding the incremental `1 MiB` hold-back byte cap, `4,096` queued-frame cap, `1,024` tracked-state
 * cap, or `64`-level JSON depth cap fails closed with `MODEL_STREAM_LIMIT`. Keyless providers pass through verbatim.
 *
 * Two joins reach past one block, call or stream (#5545; `copilot-stream-calls.ts`): a run's reply joins the text of
 * its requests, so an answer's text is also matched from where the request's own earlier replies left the key
 * (`run:*`), and the runtime joins a call's arguments where it places them, and the panel by id (`call:*`). Both
 * follow only what the runtime reads: a value of the wrong type that it would join is refused.
 */

import { type Placed, record, StreamCalls } from './copilot-stream-calls.js';
import { RESPONSES_ENDS, ResponsesGrammar } from './copilot-stream-responses.js';

/** Default cap on unreleased raw buffered UTF-8 bytes (partial frame + FIFO queue). */
export const HOLD_BACK_MAX_BYTES = 1_048_576;

/** Maximum combined tracked channels + sealed block/choice IDs per stream. */
const MAX_CHANNELS = 1_024;

/** Maximum distinct queued frames held simultaneously. */
const MAX_QUEUED_FRAMES = 4_096;

/** Maximum JSON nesting depth enforced identically across Rust and TypeScript. */
const MAX_JSON_DEPTH = 64;

/** Canonical base-10 integer string pattern (matching JS safe integers). */
const INT_STR = /^(?:0|-?[1-9][0-9]*)$/;

/** Channels whose frames clear as soon as no live key prefix covers them, since nothing ever closes the channel. */
const CLEARS_WHEN_IDLE = /^(?:anth:all:|oai:pos0:|resp:|run:|call:)/;

/**
 * The joined channels whose text the runtime sends as a reply's, so a run's reply joins it to earlier requests'.
 * Anthropic's is `run:text`, which `StreamCalls` names itself: `anth:all:text` holds text the runtime drops.
 */
const REPLY_TEXT = ['oai:pos0:content', 'resp:all:text'];

/** Channels that follow what the runtime joins beyond a call or a request, capped apart from the rest (#5545). */
const JOINED_BEYOND = /^(?:run|call):/;

/** The Anthropic events that carry a reply's text and its calls' arguments. */
const BLOCK_EVENTS = ['content_block_start', 'content_block_delta', 'content_block_stop'];

/** Whether a value the runtime reads as a list is one, or is left out. */
const listOrNothing = (value: unknown): boolean =>
	value === undefined || value === null || Array.isArray(value);

export type StreamGuardStep =
	| { readonly kind: 'emit'; readonly text: string }
	| { readonly kind: 'refused' }
	| { readonly kind: 'limit' };

interface KmpMatcher {
	readonly pattern: readonly number[];
	readonly lps: readonly number[];
}

function buildKmp(key: string): KmpMatcher {
	const pattern: number[] = [];
	for (const ch of key) pattern.push(ch.codePointAt(0) as number);
	const lps = new Array<number>(pattern.length).fill(0);
	let len = 0;
	for (let i = 1; i < pattern.length; ) {
		if (pattern[i] === pattern[len]) {
			len += 1;
			lps[i] = len;
			i += 1;
		} else if (len > 0) {
			len = lps[len - 1] ?? 0;
		} else {
			lps[i] = 0;
			i += 1;
		}
	}
	return { pattern, lps };
}

function kmpStep(kmp: KmpMatcher, state: number, cp: number): { state: number; matched: boolean } {
	let q = state;
	while (q > 0 && kmp.pattern[q] !== cp) q = kmp.lps[q - 1] ?? 0;
	if (kmp.pattern[q] === cp) q += 1;
	if (q === kmp.pattern.length) return { state: kmp.lps[q - 1] ?? 0, matched: true };
	return { state: q, matched: false };
}

function kmpContains(kmp: KmpMatcher, text: string): boolean {
	let q = 0;
	for (const ch of text) {
		const next = kmpStep(kmp, q, ch.codePointAt(0) as number);
		if (next.matched) return true;
		q = next.state;
	}
	return false;
}

const isHex = (code: number): boolean =>
	(code >= 0x30 && code <= 0x39) ||
	(code >= 0x41 && code <= 0x46) ||
	(code >= 0x61 && code <= 0x66);

/**
 * Stateful incremental JSON-string escape decoder (`\/`, `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`).
 * Lone or paired surrogates (`0xD800..0xDFFF`) map immediately to `U+FFFD` so a high surrogate never swallows a
 * following `\uXXXX` escape and pending state is bounded to at most 5 characters (`\uXXX`).
 */
class JsonEscapeDecoder {
	constructor(private pending = '') {}

	get pendingLength(): number {
		return this.pending.length;
	}

	/** A decoder that goes on from here. */
	copy(): JsonEscapeDecoder {
		return new JsonEscapeDecoder(this.pending);
	}

	feed(text: string, onCodePoint: (cp: number) => boolean): boolean {
		for (const ch of text) {
			if (this.feedChar(ch, onCodePoint)) return true;
		}
		return false;
	}

	flush(onCodePoint: (cp: number) => boolean): boolean {
		if (!this.pending) return false;
		const rest = this.pending;
		this.pending = '';
		for (const ch of rest) {
			if (onCodePoint(ch.codePointAt(0) as number)) return true;
		}
		return false;
	}

	private feedChar(ch: string, onCodePoint: (cp: number) => boolean): boolean {
		if (this.pending === '') {
			if (ch === '\\') {
				this.pending = '\\';
				return false;
			}
			return onCodePoint(ch.codePointAt(0) as number);
		}
		if (this.pending === '\\') {
			this.pending = '';
			switch (ch) {
				case '"':
					return onCodePoint(0x22);
				case '\\':
					return onCodePoint(0x5c);
				case '/':
					return onCodePoint(0x2f);
				case 'b':
					return onCodePoint(0x08);
				case 'f':
					return onCodePoint(0x0c);
				case 'n':
					return onCodePoint(0x0a);
				case 'r':
					return onCodePoint(0x0d);
				case 't':
					return onCodePoint(0x09);
				case 'u':
					this.pending = '\\u';
					return false;
				default:
					if (onCodePoint(0x5c)) return true;
					return this.feedChar(ch, onCodePoint);
			}
		}
		// `pending` is `\\u` + 0..3 hex digits.
		const code = ch.codePointAt(0) as number;
		if (isHex(code)) {
			this.pending += ch;
			if (this.pending.length === 6) {
				const value = Number.parseInt(this.pending.slice(2), 16);
				this.pending = '';
				const scalar = value >= 0xd800 && value <= 0xdfff ? 0xfffd : value;
				return onCodePoint(scalar);
			}
			return false;
		}
		const literal = this.pending;
		this.pending = '';
		for (const c of literal) {
			if (onCodePoint(c.codePointAt(0) as number)) return true;
		}
		return this.feedChar(ch, onCodePoint);
	}
}

interface ChannelState {
	kmpState: number;
	offset: number;
	closed: boolean;
	/** Comment channels clear as soon as no live KMP prefix or pending escape remains, so keepalive pings never pin the queue. */
	clearWhenIdle: boolean;
	unescaper?: JsonEscapeDecoder;
}

interface QueuedFrame {
	raw: string;
	bytes: number;
	deps: Map<string, number>;
	holdUntilEof: boolean;
}

const RAW_WIRE = 'raw:wire';
const RAW_UNESC = 'raw:unesc';
const SSE_COMMENT = 'sse:comment';
const SSE_COMMENT_UNESC = 'sse:comment:unesc';
const ALL_DELTAS = 'all:deltas';
const ALL_DELTAS_UNESC = 'all:deltas_unesc';

interface ParsedSseFrame {
	/** The frame's last `event:` name. */
	readonly event: string | undefined;
	readonly data: string | undefined;
	readonly comments: readonly string[];
	readonly blankOnly: boolean;
}

/** Extracts SSE `data:` payload and comment text from one raw SSE frame per WHATWG EventSource framing. */
function parseSseFrame(frame: string, stripLeadingBom: boolean): ParsedSseFrame {
	const dataLines: string[] = [];
	const comments: string[] = [];
	let event: string | undefined;
	let sawFieldOrComment = false;
	let firstLine = true;
	let i = 0;
	const len = frame.length;
	while (i < len) {
		let lineEnd = i;
		while (lineEnd < len) {
			const c = frame.charCodeAt(lineEnd);
			if (c === 0x0a || c === 0x0d) break;
			lineEnd += 1;
		}
		let line = frame.slice(i, lineEnd);
		if (firstLine) {
			firstLine = false;
			if (stripLeadingBom && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
		}
		if (lineEnd < len) {
			i =
				frame.charCodeAt(lineEnd) === 0x0d &&
				lineEnd + 1 < len &&
				frame.charCodeAt(lineEnd + 1) === 0x0a
					? lineEnd + 2
					: lineEnd + 1;
		} else {
			i = len;
		}
		if (line.length === 0) continue;
		sawFieldOrComment = true;
		if (line.charCodeAt(0) === 0x3a) {
			const rest = line.slice(1);
			comments.push(rest.startsWith(' ') ? rest.slice(1) : rest);
		} else if (line === 'data') {
			dataLines.push('');
		} else if (line.startsWith('data:')) {
			const rest = line.slice(5);
			dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
		} else if (line === 'event') {
			event = '';
		} else if (line.startsWith('event:')) {
			const rest = line.slice(6);
			event = rest.startsWith(' ') ? rest.slice(1) : rest;
		}
	}
	return {
		event,
		data: dataLines.length === 0 ? undefined : dataLines.join('\n'),
		comments,
		blankOnly: !sawFieldOrComment,
	};
}

const isJsonSpace = (code: number): boolean =>
	code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

/** Trims the whitespace JSON allows around a value: `trim()` also drops characters that the desktop relay's keeps. */
function trimJson(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && isJsonSpace(text.charCodeAt(start))) start += 1;
	while (end > start && isJsonSpace(text.charCodeAt(end - 1))) end -= 1;
	return text.slice(start, end);
}

/** Checks JSON bracket nesting depth in O(N) before invoking `JSON.parse`, matching Rust's `MAX_JSON_DEPTH`. */
function jsonDepthExceeds(text: string, maxDepth: number): boolean {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (inString) {
			if (escaped) escaped = false;
			else if (c === 0x5c) escaped = true;
			else if (c === 0x22) inString = false;
		} else if (c === 0x22) {
			inString = true;
		} else if (c === 0x7b || c === 0x5b) {
			depth += 1;
			if (depth > maxDepth) return true;
		} else if (c === 0x7d || c === 0x5d) {
			if (depth > 0) depth -= 1;
		}
	}
	return false;
}

/** Returns true when `text` contains any lone UTF-16 surrogate code unit (rejected by `serde_json`). */
function hasLoneSurrogate(text: string): boolean {
	for (let i = 0; i < text.length; i += 1) {
		const c = text.charCodeAt(i);
		if (c >= 0xd800 && c <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) i += 1;
			else return true;
		} else if (c >= 0xdc00 && c <= 0xdfff) {
			return true;
		}
	}
	return false;
}

/** Canonicalizes a JS safe integer or canonical safe-integer string (`"0"` === `0` === `0.0` === `-0.0`). */
function canonicalSafeIndex(value: unknown): string | undefined {
	if (typeof value === 'number') {
		if (!Number.isSafeInteger(value)) return undefined;
		return String(value === 0 ? 0 : value);
	}
	if (typeof value === 'string' && INT_STR.test(value)) {
		const n = Number(value);
		if (Number.isSafeInteger(n)) return String(n === 0 ? 0 : n);
	}
	return undefined;
}

function indexToken(value: unknown, fallback: string): string {
	return canonicalSafeIndex(value) ?? fallback;
}

/**
 * Streaming SSE key-echo guard: holds raw SSE frames in a FIFO queue until cleared across raw wire, JSON string
 * leaves, SSE comments, per-channel and consumer-aligned deltas (including double-escaped tool JSON), and `all_deltas`.
 */
export class ModelStreamGuard {
	private readonly kmp: KmpMatcher | undefined;
	private readonly holdChars: number;
	private readonly maxHoldBytes: number;
	private terminated = false;
	private sawAnyFrame = false;

	// Fast pre-scan across raw chunks so an unterminated frame containing the key aborts immediately.
	private chunkRawState = 0;
	private chunkUnescState = 0;
	private readonly chunkUnescaper = new JsonEscapeDecoder();

	// Incremental SSE frame accumulator.
	private partial = '';
	private partialBytes = 0;
	private lineStart = 0;
	private scanPos = 0;

	// Per-frame channels, prefix index, consumer tool-index trackers, & FIFO release queue.
	private readonly channels = new Map<string, ChannelState>();
	private readonly prefixChannels = new Map<string, Set<string>>();
	private readonly closedBlocks = new Set<string>();
	private readonly closedChoices = new Set<string>();
	private readonly closedMetadata = new Set<string>();
	/** The Responses event grammar a stream's `response.` events must follow. */
	private readonly responses = new ResponsesGrammar(canonicalSafeIndex);
	private readonly lastToolByChoice = new Map<string, string>();
	private lastPos0Tool: string | undefined;
	/** Where the runtime puts the stream's text and tool calls. */
	private readonly calls = new StreamCalls(MAX_CHANNELS, HOLD_BACK_MAX_BYTES);
	/** Where the request's earlier replies left the key, raw and unescaped, when they end within it. */
	private readonly earlier: { state: number; unescState: number; unescaper: JsonEscapeDecoder };
	private joinedBeyond = 0;
	private readonly queue: QueuedFrame[] = [];
	private queueHead = 0;
	private queuedBytes = 0;

	/** `earlierText` is the model's text already in the request (`earlierReply`), which the answer's text follows. */
	constructor(
		key: string | undefined,
		maxHoldBytes: number = HOLD_BACK_MAX_BYTES,
		earlierText = ''
	) {
		this.maxHoldBytes = maxHoldBytes;
		this.earlier = { state: 0, unescState: 0, unescaper: new JsonEscapeDecoder() };
		if (key && key.length > 0) {
			this.kmp = buildKmp(key);
			this.holdChars = Math.max(0, this.kmp.pattern.length - 1);
			this.initBuiltinChannels();
			this.readEarlier(this.kmp, earlierText);
		} else {
			this.holdChars = 0;
		}
	}

	private initBuiltinChannels(): void {
		this.channels.set(RAW_WIRE, {
			kmpState: 0,
			offset: 0,
			closed: false,
			clearWhenIdle: false,
		});
		this.channels.set(RAW_UNESC, {
			kmpState: 0,
			offset: 0,
			closed: false,
			clearWhenIdle: false,
			unescaper: new JsonEscapeDecoder(),
		});
		this.channels.set(SSE_COMMENT, {
			kmpState: 0,
			offset: 0,
			closed: false,
			clearWhenIdle: true,
		});
		this.channels.set(SSE_COMMENT_UNESC, {
			kmpState: 0,
			offset: 0,
			closed: false,
			clearWhenIdle: true,
			unescaper: new JsonEscapeDecoder(),
		});
		this.channels.set(ALL_DELTAS, {
			kmpState: 0,
			offset: 0,
			closed: false,
			clearWhenIdle: false,
		});
		this.channels.set(ALL_DELTAS_UNESC, {
			kmpState: 0,
			offset: 0,
			closed: false,
			clearWhenIdle: false,
			unescaper: new JsonEscapeDecoder(),
		});
	}

	/** Follows the key through the earlier text. A whole key in it is history, already sent, and refuses nothing. */
	private readEarlier(kmp: KmpMatcher, text: string): void {
		const { earlier } = this;
		for (const ch of text)
			earlier.state = kmpStep(kmp, earlier.state, ch.codePointAt(0) as number).state;
		earlier.unescaper.feed(text, (cp) => {
			earlier.unescState = kmpStep(kmp, earlier.unescState, cp).state;
			return false;
		});
	}

	/** Ingests one UTF-8 chunk incrementally and returns cleared frames to emit, or a terminal refusal/limit. */
	take(chunk: string): StreamGuardStep {
		if (!this.kmp) return { kind: 'emit', text: chunk };
		if (this.terminated) return { kind: 'refused' };
		if (chunk.length === 0) return { kind: 'emit', text: '' };

		if (this.prescanChunk(chunk)) return this.failRefused();
		return this.processChunkIncremental(chunk, false);
	}

	/** Flushes any trailing bytes and remaining held frames at clean EOF. */
	finish(tail = ''): StreamGuardStep {
		if (!this.kmp) return { kind: 'emit', text: tail };
		if (this.terminated) return { kind: 'refused' };

		if (tail.length > 0 && this.prescanChunk(tail)) return this.failRefused();
		if (this.flushPrescan()) return this.failRefused();

		const pre = this.processChunkIncremental(tail, true);
		if (pre.kind !== 'emit') return pre;

		// Flush any trailing incomplete JSON escapes on all unescaped channels before releasing EOF frames.
		for (const state of this.channels.values()) {
			if (!state.unescaper) continue;
			const matched = state.unescaper.flush((cp) => {
				const next = kmpStep(this.kmp as KmpMatcher, state.kmpState, cp);
				state.kmpState = next.state;
				state.offset += 1;
				return next.matched;
			});
			if (matched) return this.failRefused();
		}

		let out = pre.text;
		while (this.queueHead < this.queue.length) {
			const entry = this.queue[this.queueHead] as QueuedFrame;
			this.queueHead += 1;
			this.queuedBytes -= entry.bytes;
			out += entry.raw;
		}
		this.compactQueue();
		return { kind: 'emit', text: out };
	}

	/**
	 * Processes `chunk` frame-by-frame so the hold-back byte cap is strictly invariant to network chunk boundaries.
	 * Each frame is ingested, checked against `maxHoldBytes` (along with current partial bytes), and released before
	 * the next frame's bytes are added to `partial`.
	 */
	private processChunkIncremental(chunk: string, eof: boolean): StreamGuardStep {
		let out = '';
		let cursor = 0;

		while (cursor < chunk.length) {
			// Scan forward in `chunk` until the next line-ending boundary or end of `chunk`, feeding `partial`
			// incrementally while enforcing `maxHoldBytes`.
			const endOfPiece = this.nextFeedBoundary(chunk, cursor);
			const piece = chunk.slice(cursor, endOfPiece);
			cursor = endOfPiece;

			this.partial += piece;
			this.partialBytes += Buffer.byteLength(piece, 'utf8');

			const frame = this.extractOneFrame(false);
			if (frame !== undefined) {
				if (this.queuedBytes + frame.bytes + this.partialBytes > this.maxHoldBytes) {
					return this.failLimit();
				}
				const step = this.ingestFrame(frame.raw, frame.bytes);
				if (step !== 'ok') return step === 'refused' ? this.failRefused() : this.failLimit();
				out += this.releaseReady();
			} else if (this.partialBytes + this.queuedBytes > this.maxHoldBytes) {
				return this.failLimit();
			}
		}

		if (eof) {
			for (;;) {
				const frame = this.extractOneFrame(true);
				if (frame === undefined) break;
				if (this.queuedBytes + frame.bytes + this.partialBytes > this.maxHoldBytes) {
					return this.failLimit();
				}
				const step = this.ingestFrame(frame.raw, frame.bytes);
				if (step !== 'ok') return step === 'refused' ? this.failRefused() : this.failLimit();
				out += this.releaseReady();
			}
			if (this.partialBytes + this.queuedBytes > this.maxHoldBytes) return this.failLimit();
		}

		return { kind: 'emit', text: out };
	}

	/** Advances `cursor` in `chunk` to just past the next line terminator (`\r\n`, `\n`, or `\r`), or end of `chunk`. */
	private nextFeedBoundary(chunk: string, start: number): number {
		const len = chunk.length;
		for (let i = start; i < len; i += 1) {
			const c = chunk.charCodeAt(i);
			if (c === 0x0a) return i + 1;
			if (c === 0x0d) {
				if (i + 1 < len && chunk.charCodeAt(i + 1) === 0x0a) return i + 2;
				return i + 1;
			}
		}
		return len;
	}

	/** Extracts at most one completed SSE frame from `partial` (or the trailing unterminated frame at `eof`). */
	private extractOneFrame(eof: boolean): { raw: string; bytes: number } | undefined {
		const s = this.partial;
		const len = s.length;
		let lineStart = this.lineStart;
		let i = this.scanPos;

		while (i < len) {
			const code = s.charCodeAt(i);
			if (code === 0x0a) {
				const next = i + 1;
				if (lineStart === i) {
					const raw = s.slice(0, next);
					this.partial = s.slice(next);
					const bytes = Buffer.byteLength(raw, 'utf8');
					this.partialBytes -= bytes;
					this.lineStart = 0;
					this.scanPos = 0;
					return { raw, bytes };
				}
				lineStart = next;
				i = next;
			} else if (code === 0x0d) {
				if (i + 1 === len && !eof) break;
				const next = i + 1 < len && s.charCodeAt(i + 1) === 0x0a ? i + 2 : i + 1;
				if (lineStart === i) {
					const raw = s.slice(0, next);
					this.partial = s.slice(next);
					const bytes = Buffer.byteLength(raw, 'utf8');
					this.partialBytes -= bytes;
					this.lineStart = 0;
					this.scanPos = 0;
					return { raw, bytes };
				}
				lineStart = next;
				i = next;
			} else {
				i += 1;
			}
		}

		if (eof && len > 0) {
			const raw = this.partial;
			const bytes = this.partialBytes;
			this.partial = '';
			this.partialBytes = 0;
			this.lineStart = 0;
			this.scanPos = 0;
			return { raw, bytes };
		}

		this.lineStart = lineStart;
		this.scanPos = i;
		return undefined;
	}

	private failRefused(): StreamGuardStep {
		this.terminated = true;
		this.partial = '';
		this.partialBytes = 0;
		this.queue.length = 0;
		this.queueHead = 0;
		this.queuedBytes = 0;
		return { kind: 'refused' };
	}

	private failLimit(): StreamGuardStep {
		this.terminated = true;
		this.partial = '';
		this.partialBytes = 0;
		this.queue.length = 0;
		this.queueHead = 0;
		this.queuedBytes = 0;
		return { kind: 'limit' };
	}

	private prescanChunk(text: string): boolean {
		const kmp = this.kmp as KmpMatcher;
		for (const ch of text) {
			const next = kmpStep(kmp, this.chunkRawState, ch.codePointAt(0) as number);
			if (next.matched) return true;
			this.chunkRawState = next.state;
		}
		return this.chunkUnescaper.feed(text, (cp) => {
			const next = kmpStep(kmp, this.chunkUnescState, cp);
			this.chunkUnescState = next.state;
			return next.matched;
		});
	}

	private flushPrescan(): boolean {
		const kmp = this.kmp as KmpMatcher;
		return this.chunkUnescaper.flush((cp) => {
			const next = kmpStep(kmp, this.chunkUnescState, cp);
			this.chunkUnescState = next.state;
			return next.matched;
		});
	}

	private stateBudgetCount(): number {
		return (
			this.channels.size -
			this.joinedBeyond +
			this.closedBlocks.size +
			this.closedChoices.size +
			this.closedMetadata.size +
			this.lastToolByChoice.size +
			this.responses.size()
		);
	}

	private registerPrefix(name: string): void {
		let prefix: string | undefined;
		if (name.startsWith('anth:') && !name.startsWith('anth:all:')) {
			const second = name.indexOf(':', 5);
			if (second > 5) prefix = name.slice(0, second + 1);
		} else if (name.startsWith('oai:') && !name.startsWith('oai:pos0:')) {
			const second = name.indexOf(':', 4);
			if (second > 4) prefix = name.slice(0, second + 1);
		}
		if (!prefix) return;
		let set = this.prefixChannels.get(prefix);
		if (!set) {
			set = new Set();
			this.prefixChannels.set(prefix, set);
		}
		set.add(name);
	}

	private getOrCreateChannel(name: string, unescaped: boolean): ChannelState | undefined {
		let state = this.channels.get(name);
		if (state) return state;
		if (JOINED_BEYOND.test(name)) {
			if (this.joinedBeyond >= MAX_CHANNELS) return undefined;
			this.joinedBeyond += 1;
		} else if (this.stateBudgetCount() >= MAX_CHANNELS) return undefined;
		const earlier = name.startsWith('run:') ? this.earlier : undefined;
		state = {
			kmpState: (unescaped ? earlier?.unescState : earlier?.state) ?? 0,
			offset: 0,
			closed: false,
			clearWhenIdle: CLEARS_WHEN_IDLE.test(name),
			...(unescaped ? { unescaper: earlier?.unescaper.copy() ?? new JsonEscapeDecoder() } : {}),
		};
		this.channels.set(name, state);
		this.registerPrefix(name);
		return state;
	}

	private closeChannel(name: string): 'ok' | 'limit' {
		const existing = this.channels.get(name);
		if (existing) {
			existing.closed = true;
		}
		if (!this.closedMetadata.has(name)) {
			if (this.stateBudgetCount() >= MAX_CHANNELS) return 'limit';
			this.closedMetadata.add(name);
		}
		return 'ok';
	}

	private sealBlock(idx: string): 'ok' | 'limit' {
		if (this.closedBlocks.has(idx)) return 'ok';
		if (this.stateBudgetCount() >= MAX_CHANNELS) return 'limit';
		this.closedBlocks.add(idx);
		this.closeIndexedPrefix(`anth:${idx}:`);
		return 'ok';
	}

	private sealChoice(cIdx: string): 'ok' | 'limit' {
		if (this.closedChoices.has(cIdx)) return 'ok';
		if (this.stateBudgetCount() >= MAX_CHANNELS) return 'limit';
		this.closedChoices.add(cIdx);
		this.closeIndexedPrefix(`oai:${cIdx}:`);
		return 'ok';
	}

	private closeIndexedPrefix(prefix: string): void {
		const names = this.prefixChannels.get(prefix);
		if (!names) return;
		for (const name of names) {
			const state = this.channels.get(name);
			if (state) state.closed = true;
		}
	}

	private feedChannel(
		name: string,
		text: string,
		unescaped: boolean,
		deps: Map<string, number>
	): 'ok' | 'refused' | 'limit' {
		const kmp = this.kmp as KmpMatcher;
		if (text.length > 0 && this.closedMetadata.has(name)) return 'refused';
		const state = this.getOrCreateChannel(name, unescaped);
		if (!state) return 'limit';
		if (state.closed && text.length > 0) return 'refused';
		if (state.unescaper) {
			const matched = state.unescaper.feed(text, (cp) => {
				const next = kmpStep(kmp, state.kmpState, cp);
				state.kmpState = next.state;
				state.offset += 1;
				return next.matched;
			});
			if (matched) return 'refused';
			deps.set(name, state.offset + state.unescaper.pendingLength);
		} else {
			for (const ch of text) {
				const next = kmpStep(kmp, state.kmpState, ch.codePointAt(0) as number);
				state.kmpState = next.state;
				state.offset += 1;
				if (next.matched) return 'refused';
			}
			deps.set(name, state.offset);
		}
		if (REPLY_TEXT.includes(name) && this.endsWithinKey())
			return this.feedPair(`run:${name}`, text, deps);
		return 'ok';
	}

	/** Whether the earlier replies end within the key: if not, the answer's own channels cover the join. */
	private endsWithinKey(): boolean {
		const { state, unescState, unescaper } = this.earlier;
		return state > 0 || unescState > 0 || unescaper.pendingLength > 0;
	}

	private feedDelta(
		channel: string,
		text: string,
		doubleEscaped: boolean,
		deps: Map<string, number>,
		aggregateChannel?: string
	): 'ok' | 'refused' | 'limit' {
		if (text.length === 0) return 'ok';
		let res = this.feedChannel(channel, text, false, deps);
		if (res !== 'ok') return res;
		if (doubleEscaped) {
			res = this.feedChannel(`${channel}:unesc`, text, true, deps);
			if (res !== 'ok') return res;
		}
		if (aggregateChannel) {
			res = this.feedChannel(aggregateChannel, text, false, deps);
			if (res !== 'ok') return res;
			if (doubleEscaped) {
				res = this.feedChannel(`${aggregateChannel}:unesc`, text, true, deps);
				if (res !== 'ok') return res;
			}
		}
		res = this.feedChannel(ALL_DELTAS, text, false, deps);
		if (res !== 'ok') return res;
		return this.feedChannel(ALL_DELTAS_UNESC, text, true, deps);
	}

	private scanJsonValue(root: unknown): 'ok' | 'refused' {
		const kmp = this.kmp as KmpMatcher;
		const stack: unknown[] = [root];
		while (stack.length > 0) {
			const current = stack.pop();
			if (typeof current === 'string') {
				if (hasLoneSurrogate(current)) return 'refused';
				if (this.stringMatches(kmp, current)) return 'refused';
			} else if (typeof current === 'number') {
				// Reject overflow floats (`1e400` -> Infinity) to match Rust `serde_json` strictly.
				if (!Number.isFinite(current)) return 'refused';
			} else if (Array.isArray(current)) {
				for (let i = current.length - 1; i >= 0; i -= 1) stack.push(current[i]);
			} else if (typeof current === 'object' && current !== null) {
				for (const [key, val] of Object.entries(current as Record<string, unknown>)) {
					if (hasLoneSurrogate(key)) return 'refused';
					if (this.stringMatches(kmp, key)) return 'refused';
					stack.push(val);
				}
			}
		}
		return 'ok';
	}

	private stringMatches(kmp: KmpMatcher, text: string): boolean {
		if (kmpContains(kmp, text)) return true;
		if (!text.includes('\\')) return false;
		const dec = new JsonEscapeDecoder();
		let q = 0;
		const hit = dec.feed(text, (cp) => {
			const next = kmpStep(kmp, q, cp);
			q = next.state;
			return next.matched;
		});
		if (hit) return true;
		return dec.flush((cp) => {
			const next = kmpStep(kmp, q, cp);
			q = next.state;
			return next.matched;
		});
	}

	private ingestFrame(raw: string, bytes: number): 'ok' | 'refused' | 'limit' {
		const isFirstFrame = !this.sawAnyFrame;
		this.sawAnyFrame = true;
		// Each decoder on the way to the runtime drops one byte order mark and the guard reads past one, so behind a
		// second it could miss a frame that the runtime reads.
		if (isFirstFrame && raw.startsWith('\u{feff}\u{feff}')) return 'refused';
		const deps = new Map<string, number>();

		// 1. Raw wire and raw JSON-unescaped wire.
		let res = this.feedChannel(RAW_WIRE, raw, false, deps);
		if (res !== 'ok') return res;
		res = this.feedChannel(RAW_UNESC, raw, true, deps);
		if (res !== 'ok') return res;

		const parsedSse = parseSseFrame(raw, isFirstFrame);

		// Coalesce blank-only frames onto the tail queue entry so 1-byte blank lines cannot multiply metadata heap.
		if (parsedSse.blankOnly && this.queueHead < this.queue.length) {
			const tail = this.queue[this.queue.length - 1] as QueuedFrame;
			tail.raw += raw;
			tail.bytes += bytes;
			for (const [ch, end] of deps) tail.deps.set(ch, end);
			this.queuedBytes += bytes;
			return 'ok';
		}

		// 2. Decoded SSE comment channels (catches keys split across `: ...` comment frames).
		for (const comment of parsedSse.comments) {
			if (comment.length === 0) continue;
			res = this.feedChannel(SSE_COMMENT, comment, false, deps);
			if (res !== 'ok') return res;
			res = this.feedChannel(SSE_COMMENT_UNESC, comment, true, deps);
			if (res !== 'ok') return res;
		}

		// 3-4. SSE `data:` JSON inspection + per-channel and consumer-aligned delta buffers + `all_deltas`.
		let holdUntilEof = false;
		const data = parsedSse.data;
		const trimmed = trimJson(data ?? '');
		if (data !== undefined && trimmed.length > 0) {
			if (trimmed === '[DONE]') {
				holdUntilEof = true;
			} else {
				if (jsonDepthExceeds(data, MAX_JSON_DEPTH)) return 'limit';
				let parsed: unknown;
				try {
					parsed = JSON.parse(data);
				} catch {
					// Fail closed on uninspectable keyed `data:` payloads (closes Rust/browser parser differentials).
					return 'refused';
				}
				if (this.scanJsonValue(parsed) !== 'ok') return 'refused';
				res = this.feedBlockEvent(parsedSse.event, parsed, deps);
				if (res !== 'ok') return res;
				const ev = this.ingestParsedEvent(parsed, deps);
				if (ev.outcome !== 'ok') return ev.outcome;
				if (ev.holdUntilEof) holdUntilEof = true;
			}
		}

		if (this.queue.length - this.queueHead >= MAX_QUEUED_FRAMES) return 'limit';
		this.queue.push({ raw, bytes, deps, holdUntilEof });
		this.queuedBytes += bytes;
		return 'ok';
	}

	private ingestParsedEvent(
		parsed: unknown,
		deps: Map<string, number>
	): { outcome: 'ok' | 'refused' | 'limit'; holdUntilEof: boolean } {
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			return { outcome: 'ok', holdUntilEof: false };
		}
		const obj = parsed as Record<string, unknown>;
		let holdUntilEof = false;

		// Anthropic streaming events.
		if (obj.type === 'message_stop') {
			holdUntilEof = true;
		} else if (obj.type === 'content_block_start') {
			const idx = indexToken(obj.index, '_');
			const block = obj.content_block;
			if (typeof block === 'object' && block !== null && !Array.isArray(block)) {
				const b = block as Record<string, unknown>;
				const fields: Array<[string, string | undefined, unknown, boolean]> = [
					[`anth:${idx}:text`, 'anth:all:text', b.text, false],
					[`anth:${idx}:thinking`, 'anth:all:thinking', b.thinking, false],
					[`anth:${idx}:tool_name`, undefined, b.name, false],
					[`anth:${idx}:json`, 'anth:all:json', b.input, true],
				];
				for (const [ch, agg, val, dbl] of fields) {
					if (typeof val === 'string' && val.length > 0) {
						if (this.closedBlocks.has(idx)) return { outcome: 'refused', holdUntilEof: false };
						const res = this.feedDelta(ch, val, dbl, deps, agg);
						if (res !== 'ok') return { outcome: res, holdUntilEof: false };
					}
				}
			}
		} else if (obj.type === 'content_block_delta') {
			const idx = indexToken(obj.index, '_');
			// Once deltas arrive for `idx`, its one-shot `tool_name` from `content_block_start` is complete.
			if (this.channels.has(`anth:${idx}:tool_name`)) {
				const closed = this.closeChannel(`anth:${idx}:tool_name`);
				if (closed !== 'ok') return { outcome: closed, holdUntilEof: false };
			}
			const delta = obj.delta;
			if (typeof delta === 'object' && delta !== null && !Array.isArray(delta)) {
				const d = delta as Record<string, unknown>;
				const fields: Array<[string, string, unknown, boolean]> = [
					[`anth:${idx}:text`, 'anth:all:text', d.text, false],
					[`anth:${idx}:thinking`, 'anth:all:thinking', d.thinking, false],
					[`anth:${idx}:sig`, 'anth:all:sig', d.signature, false],
					[`anth:${idx}:json`, 'anth:all:json', d.partial_json, true],
				];
				for (const [ch, agg, val, dbl] of fields) {
					if (typeof val === 'string' && val.length > 0) {
						if (this.closedBlocks.has(idx)) return { outcome: 'refused', holdUntilEof: false };
						const res = this.feedDelta(ch, val, dbl, deps, agg);
						if (res !== 'ok') return { outcome: res, holdUntilEof: false };
					}
				}
			}
		} else if (obj.type === 'content_block_stop') {
			const idx = indexToken(obj.index, '_');
			const sealed = this.sealBlock(idx);
			if (sealed !== 'ok') return { outcome: sealed, holdUntilEof: false };
		}

		// OpenAI Responses API events, each named `response.…`.
		if (typeof obj.type === 'string' && obj.type.startsWith('response.')) {
			if (RESPONSES_ENDS.includes(obj.type)) holdUntilEof = true;
			const step = this.responses.event(obj.type, obj, MAX_CHANNELS - this.stateBudgetCount());
			if (step.outcome !== 'ok') return { outcome: step.outcome, holdUntilEof: false };
			for (const [name, text] of step.feeds) {
				const res = this.feedPair(name, text, deps);
				if (res !== 'ok') return { outcome: res, holdUntilEof: false };
			}
		}

		// Generic top-level string `delta` (e.g. OpenAI Responses API or custom SSE deltas).
		if (typeof obj.delta === 'string' && obj.delta.length > 0) {
			const res = this.feedDelta('generic:delta', obj.delta, true, deps);
			if (res !== 'ok') return { outcome: res, holdUntilEof: false };
		}

		// OpenAI / OpenAI-compatible Chat Completions `choices[]`. The runtime also reads an object with a `0` key.
		if (!listOrNothing(obj.choices)) return { outcome: 'refused', holdUntilEof: false };
		if (Array.isArray(obj.choices)) {
			for (let pos = 0; pos < obj.choices.length; pos += 1) {
				const item = obj.choices[pos];
				if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
				const choice = item as Record<string, unknown>;
				const cIdx = indexToken(choice.index, String(pos));
				const isPos0 = pos === 0;

				if (typeof choice.text === 'string' && choice.text.length > 0) {
					if (this.closedChoices.has(cIdx)) {
						return { outcome: 'refused', holdUntilEof: false };
					}
					const res = this.feedDelta(
						`oai:${cIdx}:text`,
						choice.text,
						false,
						deps,
						isPos0 ? 'oai:pos0:text' : undefined
					);
					if (res !== 'ok') return { outcome: res, holdUntilEof: false };
				}

				const delta = choice.delta;
				if (typeof delta === 'object' && delta !== null && !Array.isArray(delta)) {
					const d = delta as Record<string, unknown>;
					const simple: Array<[string, string | undefined, unknown]> = [
						[`oai:${cIdx}:content`, isPos0 ? 'oai:pos0:content' : undefined, d.content],
						[`oai:${cIdx}:refusal`, isPos0 ? 'oai:pos0:refusal' : undefined, d.refusal],
						[
							`oai:${cIdx}:reasoning_content`,
							isPos0 ? 'oai:pos0:reasoning_content' : undefined,
							d.reasoning_content,
						],
						[`oai:${cIdx}:reasoning`, isPos0 ? 'oai:pos0:reasoning' : undefined, d.reasoning],
					];
					for (const [ch, agg, val] of simple) {
						if (typeof val === 'string' && val.length > 0) {
							if (this.closedChoices.has(cIdx)) {
								return { outcome: 'refused', holdUntilEof: false };
							}
							const res = this.feedDelta(ch, val, false, deps, agg);
							if (res !== 'ok') return { outcome: res, holdUntilEof: false };
						}
					}

					if (isPos0 && !listOrNothing(d.tool_calls)) {
						return { outcome: 'refused', holdUntilEof: false };
					}
					if (Array.isArray(d.tool_calls)) {
						for (let tPos = 0; tPos < d.tool_calls.length; tPos += 1) {
							const tcItem = d.tool_calls[tPos];
							if (isPos0) {
								const res = this.feedPlaced(this.calls.chatEntry(tcItem), deps);
								if (res !== 'ok') return { outcome: res, holdUntilEof: false };
							}
							if (typeof tcItem !== 'object' || tcItem === null || Array.isArray(tcItem)) continue;
							const tc = tcItem as Record<string, unknown>;
							const explicitToolIdx = canonicalSafeIndex(tc.index);
							const tIdx = explicitToolIdx ?? this.lastToolByChoice.get(cIdx) ?? String(tPos);
							if (explicitToolIdx !== undefined) {
								if (!this.lastToolByChoice.has(cIdx) && this.stateBudgetCount() >= MAX_CHANNELS) {
									return { outcome: 'limit', holdUntilEof: false };
								}
								this.lastToolByChoice.set(cIdx, explicitToolIdx);
							}
							let pos0ToolIdx: string | undefined;
							if (isPos0) {
								pos0ToolIdx = explicitToolIdx ?? this.lastPos0Tool ?? String(tPos);
								if (explicitToolIdx !== undefined) this.lastPos0Tool = explicitToolIdx;
							}

							const idCh = `oai:${cIdx}:tool:${tIdx}:id`;
							const nameCh = `oai:${cIdx}:tool:${tIdx}:name`;
							const pos0IdCh = pos0ToolIdx ? `oai:pos0:tool:${pos0ToolIdx}:id` : undefined;
							const pos0NameCh = pos0ToolIdx ? `oai:pos0:tool:${pos0ToolIdx}:name` : undefined;

							if (typeof tc.id === 'string' && tc.id.length > 0) {
								if (this.closedChoices.has(cIdx)) {
									return { outcome: 'refused', holdUntilEof: false };
								}
								const res = this.feedDelta(idCh, tc.id, false, deps, pos0IdCh);
								if (res !== 'ok') return { outcome: res, holdUntilEof: false };
							}
							const fn = tc.function;
							if (typeof fn === 'object' && fn !== null && !Array.isArray(fn)) {
								const f = fn as Record<string, unknown>;
								if (typeof f.name === 'string' && f.name.length > 0) {
									if (this.closedChoices.has(cIdx)) {
										return { outcome: 'refused', holdUntilEof: false };
									}
									const res = this.feedDelta(nameCh, f.name, false, deps, pos0NameCh);
									if (res !== 'ok') return { outcome: res, holdUntilEof: false };
								}
								if (typeof f.arguments === 'string' && f.arguments.length > 0) {
									if (this.closedChoices.has(cIdx)) {
										return { outcome: 'refused', holdUntilEof: false };
									}
									// Once arguments stream for this tool, close its one-shot metadata channels so clean tool calls stream live.
									for (const meta of [idCh, nameCh, pos0IdCh, pos0NameCh]) {
										if (meta && this.channels.has(meta)) {
											const closed = this.closeChannel(meta);
											if (closed !== 'ok') return { outcome: closed, holdUntilEof: false };
										}
									}
									const pos0ArgsCh = pos0ToolIdx ? `oai:pos0:tool:${pos0ToolIdx}:args` : undefined;
									const res = this.feedDelta(
										`oai:${cIdx}:tool:${tIdx}:args`,
										f.arguments,
										true,
										deps,
										pos0ArgsCh
									);
									if (res !== 'ok') return { outcome: res, holdUntilEof: false };
								}
							}
						}
					}

					const legacyFn = d.function_call;
					if (typeof legacyFn === 'object' && legacyFn !== null && !Array.isArray(legacyFn)) {
						const f = legacyFn as Record<string, unknown>;
						const fnNameCh = `oai:${cIdx}:fn:name`;
						const pos0FnNameCh = isPos0 ? 'oai:pos0:fn:name' : undefined;
						if (typeof f.name === 'string' && f.name.length > 0) {
							if (this.closedChoices.has(cIdx)) {
								return { outcome: 'refused', holdUntilEof: false };
							}
							const res = this.feedDelta(fnNameCh, f.name, false, deps, pos0FnNameCh);
							if (res !== 'ok') return { outcome: res, holdUntilEof: false };
						}
						if (typeof f.arguments === 'string' && f.arguments.length > 0) {
							if (this.closedChoices.has(cIdx)) {
								return { outcome: 'refused', holdUntilEof: false };
							}
							for (const meta of [fnNameCh, pos0FnNameCh]) {
								if (meta && this.channels.has(meta)) {
									const closed = this.closeChannel(meta);
									if (closed !== 'ok') return { outcome: closed, holdUntilEof: false };
								}
							}
							const res = this.feedDelta(
								`oai:${cIdx}:fn:args`,
								f.arguments,
								true,
								deps,
								isPos0 ? 'oai:pos0:fn:args' : undefined
							);
							if (res !== 'ok') return { outcome: res, holdUntilEof: false };
						}
					}
				}

				// The runtime ends the calls on any value it finds true, so another type is refused.
				if (isPos0 && typeof (choice.finish_reason ?? '') !== 'string') {
					return { outcome: 'refused', holdUntilEof: false };
				}
				if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
					if (isPos0) this.calls.finish();
					const sealed = this.sealChoice(cIdx);
					if (sealed !== 'ok') return { outcome: sealed, holdUntilEof: false };
				}
			}
		}

		return { outcome: 'ok', holdUntilEof };
	}

	/**
	 * Feeds what the runtime takes from an Anthropic content block event. Its client passes over an event that is not
	 * named, or that it does not know, so one is read only by its own name and refused under another.
	 */
	private feedBlockEvent(
		event: string | undefined,
		parsed: unknown,
		deps: Map<string, number>
	): 'ok' | 'refused' | 'limit' {
		const data = record(parsed);
		if (event === undefined || !data || !BLOCK_EVENTS.includes(data.type as string)) return 'ok';
		if (event !== data.type) return 'refused';
		if (event === 'content_block_start') return this.calls.openBlock(data.content_block);
		if (event === 'content_block_delta')
			return this.feedPlaced(this.calls.blockDelta(data.delta), deps);
		this.calls.closeBlock();
		return 'ok';
	}

	/** Feeds text or arguments to every channel that follows where they are joined. */
	private feedPlaced(
		placed: Placed | 'refused' | 'limit',
		deps: Map<string, number>
	): 'ok' | 'refused' | 'limit' {
		if (typeof placed === 'string') return placed;
		for (const channel of placed.channels) {
			const res = this.feedPair(channel, placed.text, deps);
			if (res !== 'ok') return res;
		}
		return 'ok';
	}

	/** Feeds a channel and its JSON-unescaped twin. */
	private feedPair(
		name: string,
		text: string,
		deps: Map<string, number>
	): 'ok' | 'refused' | 'limit' {
		if (text.length === 0) return 'ok';
		const res = this.feedChannel(name, text, false, deps);
		return res === 'ok' ? this.feedChannel(`${name}:unesc`, text, true, deps) : res;
	}

	private releaseReady(): string {
		let out = '';
		while (this.queueHead < this.queue.length) {
			const entry = this.queue[this.queueHead] as QueuedFrame;
			if (entry.holdUntilEof) break;
			let ready = true;
			for (const [ch, end] of entry.deps) {
				const state = this.channels.get(ch);
				if (!state) continue;
				const pendingLen = state.unescaper?.pendingLength ?? 0;
				const clearedByDistance = state.offset >= end + this.holdChars;
				const clearedByClose = state.closed && state.kmpState === 0 && pendingLen === 0;
				const clearedByIdle =
					state.clearWhenIdle && state.offset - state.kmpState >= end && pendingLen === 0;
				if (!clearedByDistance && !clearedByClose && !clearedByIdle) {
					ready = false;
					break;
				}
			}
			if (!ready) break;
			this.queueHead += 1;
			this.queuedBytes -= entry.bytes;
			out += entry.raw;
		}
		if (this.queueHead > 64 && this.queueHead * 2 >= this.queue.length) this.compactQueue();
		return out;
	}

	private compactQueue(): void {
		if (this.queueHead === 0) return;
		this.queue.splice(0, this.queueHead);
		this.queueHead = 0;
	}
}
