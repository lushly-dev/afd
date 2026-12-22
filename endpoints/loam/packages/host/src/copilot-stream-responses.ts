/**
 * @fileoverview The Responses event grammar both stream guards hold (phase 5 specification, 4.2, "The Responses event
 * grammar"; #5447). Mirrors `ResponsesGrammar` in
 * `endpoints/loam/packages/desktop/src-tauri/src/model_stream_guard/responses.rs`.
 *
 * It accepts only a stream whose `response.` events follow the grammar, so that the text the runtime joins is the text
 * the guard joins, and it names the channels each accepted event feeds. It feeds nothing itself.
 */

/** The longest item id, call id or tool name the grammar accepts, so tracked names stay small and the panel's cut
 * never reaches one. */
const MAX_ID_BYTES = 512;

/** The longest piece the grammar feeds, in UTF-16 code units: the panel keeps this much of an event's text (3.2). */
const MAX_PIECE_UNITS = 65_536;

/** The events that end a response. */
export const RESPONSES_ENDS: readonly string[] = [
	'response.completed',
	'response.incomplete',
	'response.failed',
];

/** Every `response.` event the grammar knows. */
const KNOWN = new Set([
	'response.created',
	'response.in_progress',
	'response.output_item.added',
	'response.output_item.done',
	'response.content_part.added',
	'response.content_part.done',
	'response.output_text.delta',
	'response.output_text.done',
	'response.refusal.delta',
	'response.refusal.done',
	'response.reasoning_text.delta',
	'response.reasoning_text.done',
	'response.reasoning_summary_part.added',
	'response.reasoning_summary_part.done',
	'response.reasoning_summary_text.delta',
	'response.reasoning_summary_text.done',
	'response.function_call_arguments.delta',
	'response.function_call_arguments.done',
	...RESPONSES_ENDS,
]);

/** The only keys an unknown `response.` event may carry, none of them text. */
const UNKNOWN_KEYS = new Set([
	'type',
	'sequence_number',
	'item_id',
	'output_index',
	'content_index',
	'summary_index',
]);

/** The joined stream of each part type. */
const STREAM_OF: ReadonlyMap<string, string> = new Map([
	['output_text', 'text'],
	['refusal', 'refusal'],
	['reasoning_text', 'reasoning'],
	['summary_text', 'reasoning'],
	['arguments', 'args'],
]);

/** The content part types each item type holds, and the field that carries a part's text. */
const CONTENT_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
	['message', ['output_text', 'refusal']],
	['reasoning', ['reasoning_text']],
	['function_call', []],
]);

/** Where a finished text appears, which decides whether the runtime takes it when nothing streamed. */
type Form = 'text-done' | 'part-done' | 'summary-added' | 'item-done' | 'completed';

interface Part {
	readonly type: string;
	text: string;
	textDone: boolean;
	closed: boolean;
}

interface Item {
	readonly type: string;
	readonly index: string;
	readonly callId: string;
	readonly name: string;
	closed: boolean;
	readonly parts: Map<string, Part>;
}

export type GrammarStep =
	| { readonly outcome: 'ok'; readonly feeds: ReadonlyArray<readonly [string, string]> }
	| { readonly outcome: 'refused' | 'limit' };

const REFUSED: GrammarStep = { outcome: 'refused' };
const LIMIT: GrammarStep = { outcome: 'limit' };

class Refusal {
	readonly outcome: 'refused' | 'limit';
	constructor(outcome: 'refused' | 'limit') {
		this.outcome = outcome;
	}
}

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text field of a part of `type`: `refusal` for a refusal, `text` otherwise. */
const textField = (type: string): string => (type === 'refusal' ? 'refusal' : 'text');

export class ResponsesGrammar {
	private phase: 'before' | 'open' | 'ended' = 'before';
	private readonly items = new Map<string, Item>();
	private readonly indexes = new Set<string>();
	private readonly callIds = new Set<string>();
	private tracked = 0;
	/** The runtime's own flags: text or reasoning has streamed, and the response has text. */
	private textStreamed = false;
	private reasoningStreamed = false;
	private hasText = false;
	private feeds: Array<readonly [string, string]> = [];
	private room = 0;

	private readonly index: (value: unknown) => string | undefined;

	/** `index` reads a JSON index as the guard's other channels do, or `undefined`. */
	constructor(index: (value: unknown) => string | undefined) {
		this.index = index;
	}

	/** Items and parts held, counted toward the guard's tracked-state cap. */
	size(): number {
		return this.tracked;
	}

	/** Checks one `response.` event against the grammar; `room` is what is left of the tracked-state cap. */
	event(type: string, obj: Record<string, unknown>, room: number): GrammarStep {
		this.feeds = [];
		this.room = room;
		try {
			this.accept(type, obj);
		} catch (error) {
			if (error instanceof Refusal) return error.outcome === 'limit' ? LIMIT : REFUSED;
			throw error;
		}
		return { outcome: 'ok', feeds: this.feeds };
	}

	private accept(type: string, obj: Record<string, unknown>): void {
		if (this.phase === 'ended') refuse();
		if (type === 'response.created') {
			if (this.phase !== 'before') refuse();
			this.phase = 'open';
			return;
		}
		if (this.phase !== 'open') refuse();
		if (!KNOWN.has(type)) {
			for (const key of Object.keys(obj)) if (!UNKNOWN_KEYS.has(key)) refuse();
			return;
		}
		if (RESPONSES_ENDS.includes(type)) {
			this.phase = 'ended';
			if (type === 'response.completed') this.completed(obj.response);
			if (type === 'response.incomplete') this.incomplete(obj.response);
			return;
		}
		switch (type) {
			case 'response.in_progress':
				return;
			case 'response.output_item.added':
				this.openItem(obj);
				return;
			case 'response.output_item.done': {
				const item = this.namedItem(obj.item, obj.output_index);
				this.finishItem(item, obj.item as Record<string, unknown>, 'item-done');
				item.closed = true;
				for (const part of item.parts.values()) part.closed = true;
				return;
			}
			case 'response.content_part.added':
			case 'response.reasoning_summary_part.added': {
				const summary = type === 'response.reasoning_summary_part.added';
				const item = this.eventItem(obj);
				const at = this.index(summary ? obj.summary_index : obj.content_index);
				const part = obj.part;
				if (at === undefined || at.startsWith('-') || !isObject(part)) refuse();
				const types = summary
					? item.type === 'reasoning'
						? ['summary_text']
						: []
					: (CONTENT_TYPES.get(item.type) ?? []);
				const partType = part.type;
				if (typeof partType !== 'string' || !types.includes(partType)) refuse();
				const key = `${summary ? 's' : 'c'}${at}`;
				if (item.parts.has(key)) refuse();
				const text = part[textField(partType)];
				if (typeof text !== 'string') refuse();
				const opened = this.openPart(item, key, partType);
				if (summary) this.finish(obj.item_id as string, key, opened, text, 'summary-added');
				else this.piece(obj.item_id as string, key, opened, text);
				return;
			}
			case 'response.content_part.done':
			case 'response.reasoning_summary_part.done': {
				const summary = type === 'response.reasoning_summary_part.done';
				const [id, key, part] = this.eventPart(obj, summary, undefined);
				const given = obj.part;
				if (!isObject(given) || given.type !== part.type) refuse();
				this.finish(id, key, part, given[textField(part.type)], 'part-done');
				part.closed = true;
				return;
			}
			case 'response.output_text.delta':
			case 'response.refusal.delta':
			case 'response.reasoning_text.delta':
			case 'response.reasoning_summary_text.delta':
			case 'response.function_call_arguments.delta': {
				const [id, key, part] = this.eventPart(obj, type.includes('summary'), partTypeOf(type));
				if (part.textDone || typeof obj.delta !== 'string') refuse();
				this.piece(id, key, part, obj.delta);
				return;
			}
			default: {
				// The `.done` text events.
				const [id, key, part] = this.eventPart(obj, type.includes('summary'), partTypeOf(type));
				if (part.textDone) refuse();
				const field =
					type === 'response.function_call_arguments.done' ? 'arguments' : textField(part.type);
				const item = this.items.get(id) as Item;
				if (field === 'arguments') this.sameCall(item, obj);
				this.finish(id, key, part, obj[field], 'text-done');
				part.textDone = true;
			}
		}
	}

	private openItem(obj: Record<string, unknown>): void {
		const item = obj.item;
		const at = this.index(obj.output_index);
		if (!isObject(item) || at === undefined || at.startsWith('-') || this.indexes.has(at)) refuse();
		const { id, type } = item;
		if (!isId(id) || this.items.has(id) || typeof type !== 'string' || !CONTENT_TYPES.has(type))
			refuse();
		const empty = (value: unknown, allowNull: boolean) =>
			value === undefined ||
			(allowNull && value === null) ||
			(Array.isArray(value) && value.length === 0);
		let callId = '';
		let name = '';
		if (type === 'message' && !empty(item.content, false)) refuse();
		if (type === 'reasoning' && (!empty(item.summary, false) || !empty(item.content, true)))
			refuse();
		if (type === 'function_call') {
			if (item.arguments !== undefined && item.arguments !== '') refuse();
			// The runtime joins two calls' arguments by their call id.
			if (!isId(item.call_id) || this.callIds.has(item.call_id) || !isId(item.name)) refuse();
			callId = item.call_id;
			name = item.name;
		}
		this.take();
		this.indexes.add(at);
		const opened: Item = { type, index: at, callId, name, closed: false, parts: new Map() };
		this.items.set(id, opened);
		if (type === 'function_call') {
			this.callIds.add(callId);
			this.openPart(opened, 'args', 'arguments');
			this.feeds.push([itemChannel(id, 'call_id'), callId], [itemChannel(id, 'name'), name]);
		}
	}

	private openPart(item: Item, key: string, type: string): Part {
		this.take();
		const part: Part = { type, text: '', textDone: false, closed: false };
		item.parts.set(key, part);
		return part;
	}

	/** Counts one more tracked item or part, or ends the stream at the cap. */
	private take(): void {
		if (this.room <= 0) throw new Refusal('limit');
		this.room -= 1;
		this.tracked += 1;
	}

	/** The open item an event names by `item_id` and `output_index`. */
	private eventItem(obj: Record<string, unknown>): Item {
		const id = obj.item_id;
		const item = typeof id === 'string' ? this.items.get(id) : undefined;
		if (item === undefined || item.closed || this.index(obj.output_index) !== item.index) refuse();
		return item;
	}

	/** The open part an event names, of `type` when given; a call's arguments part has no index. */
	private eventPart(
		obj: Record<string, unknown>,
		summary: boolean,
		type: string | undefined
	): [string, string, Part] {
		const item = this.eventItem(obj);
		let key = 'args';
		if (type !== 'arguments') {
			const at = this.index(summary ? obj.summary_index : obj.content_index);
			if (at === undefined) refuse();
			key = `${summary ? 's' : 'c'}${at}`;
		}
		const part = item.parts.get(key);
		if (part === undefined || part.closed || (type !== undefined && part.type !== type)) refuse();
		return [obj.item_id as string, key, part];
	}

	/** An item a finished event names, which the stream opened with the same type and index. */
	private namedItem(given: unknown, outputIndex: unknown, closedToo = false): Item {
		if (!isObject(given) || typeof given.id !== 'string') refuse();
		const item = this.items.get(given.id);
		if (
			item === undefined ||
			(item.closed && !closedToo) ||
			given.type !== item.type ||
			this.index(outputIndex) !== item.index
		)
			refuse();
		return item;
	}

	/** Streamed text: a delta or an added part's own text. */
	private piece(id: string, key: string, part: Part, text: string): void {
		if (text === '') return;
		part.text += text;
		this.feed(id, key, part, text);
	}

	/**
	 * Feeds a piece to its part's channel and its stream's joined channel, and sets the runtime's flags. A piece the
	 * panel would cut is refused, since the cut would join text on either side of it.
	 */
	private feed(id: string, key: string, part: Part, text: string): void {
		if (text.length > MAX_PIECE_UNITS) refuse();
		const stream = STREAM_OF.get(part.type) as string;
		this.feeds.push([itemChannel(id, key), text], [`resp:all:${stream}`, text]);
		if (stream === 'text') {
			this.textStreamed = true;
			this.hasText = true;
		}
		if (stream === 'reasoning') this.reasoningStreamed = true;
	}

	/** A part's finished text: what streamed, or, where nothing did, text the runtime takes. */
	private finish(
		id: string,
		key: string,
		part: Part,
		text: unknown,
		form: Form,
		takeAll = false
	): void {
		if (typeof text !== 'string') refuse();
		if (part.text !== '') {
			if (text !== part.text) refuse();
			return;
		}
		if (text === '') return;
		if (!this.takes(part.type, form, takeAll)) refuse();
		part.text = text;
		this.feed(id, key, part, text);
		// The runtime takes a finished output_text part without marking text as streamed (it was not, or it would not
		// take it), so a later part's finished text is taken too.
		if (part.type === 'output_text' && form === 'part-done') this.textStreamed = false;
	}

	/** Whether the runtime takes a finished text of `type` that nothing streamed. */
	private takes(type: string, form: Form, takeAll: boolean): boolean {
		switch (type) {
			case 'output_text':
				return form === 'part-done' ? !this.textStreamed : form === 'completed' && takeAll;
			case 'reasoning_text':
				return form === 'part-done' && !this.reasoningStreamed;
			case 'refusal':
				return form === 'part-done';
			case 'arguments':
				return form !== 'part-done' && form !== 'summary-added';
			default:
				return false;
		}
	}

	private sameCall(item: Item, given: Record<string, unknown>): void {
		if (given.call_id !== undefined && given.call_id !== item.callId) refuse();
		if (given.name !== undefined && given.name !== item.name) refuse();
	}

	/** Checks a finished item's parts against what the stream opened and streamed for it. */
	private finishItem(
		item: Item,
		given: Record<string, unknown>,
		form: Form,
		takeAll = false
	): void {
		const id = given.id as string;
		if (item.type === 'function_call') {
			this.sameCall(item, given);
			this.finish(id, 'args', item.parts.get('args') as Part, given.arguments, form);
			return;
		}
		const lists: Array<[string, unknown, readonly string[]]> =
			item.type === 'message'
				? [['c', given.content, ['output_text', 'refusal']]]
				: [
						['s', given.summary ?? [], ['summary_text']],
						['c', given.content ?? [], ['reasoning_text']],
					];
		for (const [prefix, list, types] of lists) {
			if (!Array.isArray(list)) refuse();
			for (const [at, value] of list.entries()) {
				if (!isObject(value) || typeof value.type !== 'string' || !types.includes(value.type))
					refuse();
				const key = `${prefix}${at}`;
				const part = item.parts.get(key) ?? this.openPart(item, key, value.type);
				if (part.type !== value.type) refuse();
				this.finish(id, key, part, value[textField(value.type)], form, takeAll);
			}
			for (const key of item.parts.keys())
				if (key.startsWith(prefix) && Number(key.slice(1)) >= list.length) refuse();
		}
	}

	private completed(response: unknown): void {
		if (!isObject(response) || !Array.isArray(response.output)) refuse();
		// The runtime takes a finished response's message texts, all at once, only when the response has no text yet.
		const takeAll = !this.hasText;
		const named = new Set<string>();
		for (const [at, given] of response.output.entries()) {
			// A finished response names the items its stream opened, most of them already finished, each once.
			const item = this.namedItem(given, at, true);
			const id = (given as Record<string, unknown>).id as string;
			if (named.has(id)) refuse();
			named.add(id);
			this.finishItem(item, given as Record<string, unknown>, 'completed', takeAll);
			if (item.type === 'message') this.scanCompleted((given as Record<string, unknown>).content);
		}
		// The runtime sends the message texts it takes here as one piece.
		let units = 0;
		for (const [channel, text] of this.feeds) if (channel === 'resp:all:text') units += text.length;
		if (units > MAX_PIECE_UNITS) refuse();
	}

	/**
	 * Feeds a finished message's texts to a channel of their own. The runtime joins them in output order whether or not
	 * it takes the join, and they may have streamed in another order.
	 */
	private scanCompleted(content: unknown): void {
		for (const part of content as Array<Record<string, unknown>>)
			if (part.type === 'output_text') this.feeds.push([COMPLETED_TEXT, part.text as string]);
	}

	/** An incomplete response names only items its stream opened: the runtime reports a web search call it names. */
	private incomplete(response: unknown): void {
		if (!isObject(response)) refuse();
		const output = response.output;
		if (output === undefined || output === null) return;
		if (!Array.isArray(output)) refuse();
		const named = new Set<string>();
		for (const [at, given] of output.entries()) {
			this.namedItem(given, at, true);
			const id = (given as Record<string, unknown>).id as string;
			if (named.has(id)) refuse();
			named.add(id);
		}
	}
}

/** The finished response's message texts, joined in output order. */
const COMPLETED_TEXT = 'resp:completed:text';

/** An item's own channel, in a namespace of its own so no item id can name a joined channel. */
const itemChannel = (id: string, key: string): string => `resp:item:${id}:${key}`;

/** An id, call id or name: a string of 1 to `MAX_ID_BYTES` bytes. */
const isId = (value: unknown): value is string =>
	typeof value === 'string' && value !== '' && Buffer.byteLength(value, 'utf8') <= MAX_ID_BYTES;

/** The part type a delta or `.done` text event names. */
function partTypeOf(type: string): string {
	if (type.startsWith('response.output_text.')) return 'output_text';
	if (type.startsWith('response.refusal.')) return 'refusal';
	if (type.startsWith('response.reasoning_text.')) return 'reasoning_text';
	if (type.startsWith('response.reasoning_summary_text.')) return 'summary_text';
	return 'arguments';
}

function refuse(): never {
	throw new Refusal('refused');
}
