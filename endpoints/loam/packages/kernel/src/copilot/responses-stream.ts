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

/** The id and phase the provider gave a message, which its replay repeats. */
export interface ObservedMessage {
	id: string;
	phase?: string;
}

/** Collects a round's text, function calls and reasoning from its events. */
export class ResponsesObserver {
	#text = '';
	/** The text of finished messages, which the runtime reads only when no delta carried it. */
	#finished = '';
	readonly #calls = new Map<number, ObservedFunctionCall>();
	readonly messages: ObservedMessage[] = [];
	readonly reasoning: ObservedReasoning[] = [];

	event(data: Record<string, unknown>): void {
		if (data.type === 'response.output_text.delta' && typeof data.delta === 'string') {
			this.#text += data.delta;
			return;
		}
		if (data.type !== 'response.output_item.done' || !isPlainRecord(data.item)) return;
		const item = data.item;
		const texts = (list: unknown, type: string): string[] =>
			(Array.isArray(list) ? list : []).flatMap((part) =>
				isPlainRecord(part) && part.type === type && typeof part.text === 'string'
					? [part.text]
					: []
			);
		if (item.type === 'message') {
			this.#finished += texts(item.content, 'output_text').join('');
			if (typeof item.id === 'string')
				this.messages.push({
					id: item.id,
					...(typeof item.phase === 'string' ? { phase: item.phase } : {}),
				});
		} else if (
			item.type === 'reasoning' &&
			typeof item.id === 'string' &&
			typeof item.encrypted_content === 'string'
		)
			this.reasoning.push({
				id: item.id,
				encryptedContent: item.encrypted_content,
				summary: texts(item.summary, 'summary_text'),
			});
		else if (
			item.type === 'function_call' &&
			typeof item.call_id === 'string' &&
			typeof item.name === 'string'
		)
			this.#calls.set(
				typeof data.output_index === 'number' ? data.output_index : this.#calls.size,
				{
					...(typeof item.id === 'string' ? { itemId: item.id } : {}),
					callId: item.call_id,
					name: item.name,
					rawArgs: typeof item.arguments === 'string' ? item.arguments : '',
				}
			);
	}

	get text(): string {
		return this.#text === '' ? this.#finished : this.#text;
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

/** Whether an unfinished line is one that repeats what the request or an earlier event held. */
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
