/**
 * @fileoverview OpenAI's Responses API stream as the trusted host reads it (phase 5 specification, 4.2, 4.4 and 9.5;
 * #5447): what a round's model answered, for the child exchange ledger, and what its events count toward the turn's
 * output tokens.
 */

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

/** A reasoning item as the provider returned it: opaque but for its summary. */
export interface ObservedReasoning {
	id: string;
	encryptedContent: string;
	summary: string[];
}

/** A function call as the provider returned it. */
export interface ObservedFunctionCall {
	itemId?: string;
	callId: string;
	name: string;
	rawArgs: string;
}

/** A message of the finished response as its replay repeats it: its id and phase, and the part of the text it takes. */
export interface ObservedMessage {
	id: string;
	phase?: string;
	text: string;
}

/** The text of each part of `type` in a list of parts. */
const textsOf = (list: unknown, type: string): string[] =>
	(Array.isArray(list) ? list : []).flatMap((part) =>
		isPlainRecord(part) && part.type === type && typeof part.text === 'string' ? [part.text] : []
	);

/**
 * Cuts a round's text into its finished messages as TanStack's `answerItems` does: by the lengths of their finished
 * texts, in output order, whatever order the text streamed in. One message takes the whole text. Lengths that do not
 * add up leave each message its own text, which no replay of the round's text matches.
 */
function replayedMessages(output: unknown[], text: string): ObservedMessage[] {
	const messages = output.flatMap((item): ObservedMessage[] =>
		isPlainRecord(item) && item.type === 'message' && typeof item.id === 'string' && item.id !== ''
			? [
					{
						id: item.id,
						...(item.phase === 'commentary' || item.phase === 'final_answer'
							? { phase: item.phase }
							: {}),
						text: textsOf(item.content, 'output_text').join(''),
					},
				]
			: []
	);
	if (messages.length === 1) return messages.map((message) => ({ ...message, text }));
	if (messages.reduce((sum, message) => sum + message.text.length, 0) !== text.length)
		return messages;
	let end = 0;
	return messages.map((message) => {
		const start = end;
		end += message.text.length;
		return { ...message, text: text.slice(start, end) };
	});
}

/**
 * Collects a round's text, function calls and reasoning from its events. Its text is the text the runtime's adapter
 * (TanStack's `processStreamChunks`) joins, since the next request repeats that: what streamed, in the order it
 * streamed, then finished parts while nothing has, then the finished response's messages when there is no text at all.
 */
export class ResponsesObserver {
	#text = '';
	/** Whether a delta or an added part carried text, after which the runtime skips finished parts. */
	#streamed = false;
	#completed = false;
	readonly #calls = new Map<number, ObservedFunctionCall>();
	/** The finished response's messages: the runtime takes their ids and phases from there alone. */
	messages: ObservedMessage[] = [];
	readonly reasoning: ObservedReasoning[] = [];

	event(data: Record<string, unknown>): void {
		// The runtime stops reading at the finished response.
		if (this.#completed) return;
		switch (data.type) {
			case 'response.output_text.delta':
				if (typeof data.delta === 'string') this.#stream(data.delta);
				return;
			case 'response.content_part.added':
				this.#stream(textsOf([data.part], 'output_text').join(''));
				return;
			case 'response.content_part.done':
				if (!this.#streamed) this.#text += textsOf([data.part], 'output_text').join('');
				return;
			case 'response.output_item.done':
				this.#item(data.item, data.output_index);
				return;
			case 'response.completed':
				this.#completed = true;
				if (isPlainRecord(data.response) && Array.isArray(data.response.output))
					this.#output(data.response.output);
		}
	}

	#stream(text: string): void {
		if (text === '') return;
		this.#text += text;
		this.#streamed = true;
	}

	/** The finished response: what no earlier event finished, all its text when none came before, and its messages. */
	#output(output: unknown[]): void {
		for (const [index, item] of output.entries()) this.#item(item, index);
		if (this.#text === '')
			this.#text = output
				.flatMap((item) =>
					isPlainRecord(item) && item.type === 'message' ? textsOf(item.content, 'output_text') : []
				)
				.join('');
		this.messages = replayedMessages(output, this.#text);
	}

	/** Records a finished call or reasoning item, once: the finished response repeats those that ended before it. */
	#item(item: unknown, index: unknown): void {
		if (!isPlainRecord(item)) return;
		if (item.type === 'reasoning') {
			const { id, encrypted_content: encryptedContent } = item;
			if (typeof id !== 'string' || typeof encryptedContent !== 'string') return;
			if (this.#completed && this.reasoning.some((seen) => seen.id === id)) return;
			this.reasoning.push({
				id,
				encryptedContent,
				summary: textsOf(item.summary, 'summary_text'),
			});
		} else if (
			item.type === 'function_call' &&
			typeof item.call_id === 'string' &&
			typeof item.name === 'string'
		) {
			// The stream's grammar takes an index as an integer or as its digits.
			const at = Number(index ?? Number.NaN);
			const position = Number.isSafeInteger(at) ? at : this.#calls.size;
			if (this.#completed && this.#calls.has(position)) return;
			this.#calls.set(position, {
				...(typeof item.id === 'string' ? { itemId: item.id } : {}),
				callId: item.call_id,
				name: item.name,
				rawArgs: typeof item.arguments === 'string' ? item.arguments : '',
			});
		}
	}

	get text(): string {
		return this.#text;
	}

	/** The calls in the order of their output items. */
	get calls(): ObservedFunctionCall[] {
		return [...this.#calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
	}
}

/**
 * The start of an event line that holds no new output: the response's own state, which repeats the request's
 * instructions and tools, and the events that repeat a finished part or item.
 */
const REPEATS =
	/^data:\s*\{\s*"type"\s*:\s*"response\.(?:created|queued|in_progress|completed|incomplete|failed|[a-z_.]+\.(?:added|done))"/;

/** Whether an unfinished event, given as one line, is one that repeats what the request or an earlier event held. */
export const responsesLineRepeats = (line: string): boolean => REPEATS.test(line);

/** The output one event adds, its whole line when it is no event of the Responses API. */
export function responsesOutputOf(data: Record<string, unknown>, line: string): string[] {
	if (typeof data.type !== 'string' || !data.type.startsWith('response.')) return [line];
	const texts = [data.delta];
	if (data.type === 'response.output_item.added' && isPlainRecord(data.item))
		texts.push(data.item.name);
	if (data.type === 'response.content_part.added' && isPlainRecord(data.part))
		texts.push(data.part.text);
	return texts.filter((text): text is string => typeof text === 'string');
}

/** The usage the stream's last event reports, reasoning tokens included in its output. */
export function responsesUsageOf(
	data: Record<string, unknown>
): Record<string, unknown> | undefined {
	return isPlainRecord(data.response) && isPlainRecord(data.response.usage)
		? data.response.usage
		: undefined;
}
