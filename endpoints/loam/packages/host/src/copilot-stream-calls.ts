/**
 * @fileoverview What the runtime joins beyond one tool call or one request (phase 5 specification, 4.2; #5545), for
 * `ModelStreamGuard`. Mirrors `endpoints/loam/packages/desktop/src-tauri/src/model_stream_guard/calls.rs` and passes
 * the shared fixture `endpoints/loam/packages/manifest/test/fixtures/model-run-cases.json`.
 */

import type { ModelKind } from './copilot-body.js';

/**
 * The model's text already in a request's checked body, joined in order: what the text of the answer follows in a
 * run's reply. It includes earlier turns' replies, which no one reads joined to this one; that only refuses more.
 */
export function earlierReply(kind: ModelKind, body: Readonly<Record<string, unknown>>): string {
	const items = body[kind === 'openai' ? 'input' : 'messages'];
	if (!Array.isArray(items)) return '';
	let text = '';
	for (const item of items) {
		if (item?.role !== 'assistant') continue;
		if (typeof item.content === 'string') text += item.content;
		else if (Array.isArray(item.content))
			for (const part of item.content) if (typeof part?.text === 'string') text += part.text;
	}
	return text;
}

/** A JSON object, for reading a field of a value a provider sent. */
export function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** A field the runtime joins as text: nothing when it is left out, and undefined for a value that is not text. */
const joined = (value: unknown): string | undefined =>
	value === undefined || value === null ? '' : typeof value === 'string' ? value : undefined;

/**
 * The ids and names of a stream's calls, each kept once and known by a small number from then on, so neither a
 * channel's name nor a queued frame holds a copy. `''` is `0`.
 */
class Names {
	private readonly known = new Map([['', 0]]);
	private bytes = 0;

	constructor(
		private readonly max: number,
		private readonly maxBytes: number
	) {}

	number(name: string): number | 'limit' {
		const known = this.known.get(name);
		if (known !== undefined) return known;
		this.bytes += Buffer.byteLength(name, 'utf8');
		if (this.known.size > this.max || this.bytes > this.maxBytes) return 'limit';
		this.known.set(name, this.known.size);
		return this.known.size - 1;
	}
}

interface Call {
	id: number;
	name: number;
	/** Whether the runtime has announced the call, which it does once it has an id and a name. */
	started: boolean;
}

/** Text or arguments, and the channels that follow where the runtime and the panel join them. */
export interface Placed {
	readonly channels: readonly string[];
	readonly text: string;
}

/** The arguments the panel joins by a call's id, whichever call they were sent for. */
const byId = (id: number) => `call:id:${id}`;

/**
 * The calls of a stream, placed as TanStack's adapters place them. A value of the wrong type in a field they join is
 * refused, since they join it as text all the same.
 */
export class StreamCalls {
	private readonly names: Names;
	private readonly calls = new Map<number, Call>();
	private latest: (Call & { index: number }) | undefined;
	/** The id of the Anthropic `tool_use` block that is open. */
	private open: number | undefined;

	constructor(
		private readonly max: number,
		maxBytes: number
	) {
		this.names = new Names(max, maxBytes);
	}

	/**
	 * A Chat Completions `tool_calls` entry of the first choice (`chat-completions-text.ts`, checked against
	 * `@tanstack/openai-base` 1.0.4). It is placed by a numeric `index`, and one without by the latest call or the next
	 * free index when its id or name differs from the latest call's. The command is called with what its place joins.
	 */
	chatEntry(value: unknown): Placed | 'refused' | 'limit' {
		const entry = record(value);
		if (!entry) return 'refused';
		const fn = record(entry.function);
		const idText = joined(entry.id);
		const nameText = joined(fn?.name);
		const text = joined(fn?.arguments);
		if (idText === undefined || nameText === undefined || text === undefined) return 'refused';
		const id = this.names.number(idText);
		const name = this.names.number(nameText);
		if (id === 'limit' || name === 'limit') return 'limit';

		const { latest } = this;
		let index = 0;
		if (typeof entry.index === 'number') index = entry.index;
		else if (latest) {
			index = latest.index;
			const namedAnew = name !== 0 && latest.name !== 0 && name !== latest.name;
			if (id !== 0 && latest.id !== 0 ? id !== latest.id : namedAnew) {
				do {
					// Past 2^53 a float has no next integer: the runtime would never find a free index.
					if (index + 1 === index) return 'refused';
					index += 1;
				} while (this.calls.has(index));
			}
		}
		let call = this.calls.get(index);
		if (!call) {
			if (this.calls.size >= this.max) return 'limit';
			call = { id: 0, name: 0, started: false };
			this.calls.set(index, call);
		}
		if (id !== 0) {
			// The panel would add the rest to whichever call already has the new id, in this answer or an earlier one.
			if (call.started && id !== call.id) return 'refused';
			call.id = id;
		}
		if (name !== 0) call.name = name;
		this.latest = { ...call, index };
		call.started ||= call.id !== 0 && call.name !== 0;
		// The panel ignores a call's arguments until it is announced.
		const channels = [`call:slot:${index}`, ...(call.started ? [byId(call.id)] : [])];
		return { channels, text };
	}

	/** A `finish_reason` ends every call of the first choice; an entry after it opens new ones. */
	finish(): void {
		this.calls.clear();
	}

	/**
	 * An Anthropic `content_block_start` (`adapters/text.ts`, checked against `@tanstack/ai-anthropic` 1.2.1). The
	 * runtime adds arguments to the block opened last, whatever `index` they name, and drops them for any other type.
	 */
	openBlock(value: unknown): 'ok' | 'refused' | 'limit' {
		const block = record(value);
		this.open = undefined;
		if (block?.type !== 'tool_use') return 'ok';
		if (typeof block.id !== 'string') return 'refused';
		const id = this.names.number(block.id);
		if (id === 'limit') return 'limit';
		this.open = id;
		return 'ok';
	}

	closeBlock(): void {
		this.open = undefined;
	}

	/** An Anthropic `content_block_delta`: the text or arguments the runtime takes from it. */
	blockDelta(value: unknown): Placed | 'refused' {
		const delta = record(value);
		const nothing = { channels: [], text: '' };
		if (delta?.type === 'text_delta')
			return typeof delta.text === 'string'
				? { channels: ['run:text'], text: delta.text }
				: 'refused';
		if (delta?.type !== 'input_json_delta' || this.open === undefined) return nothing;
		return typeof delta.partial_json === 'string'
			? { channels: [byId(this.open)], text: delta.partial_json }
			: 'refused';
	}
}
