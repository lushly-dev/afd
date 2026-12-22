/**
 * @fileoverview A specialist's request to OpenAI's Responses API at the trusted model boundary (phase 5 specification,
 * 9.5, T39; #5447): the same fresh context `bindAndValidateSpecialistBody` holds the other kinds to, over
 * `instructions` and `input` items.
 */

import {
	type ChildExchangeLedger,
	canonicalJson,
	deepEqualJson,
	observedResultMatcher,
	tryParseJsonStrict,
} from './host-delegation-ledger.js';

type Verdict =
	| { ok: true }
	| { ok: false; reason: string; code?: 'MODEL_BODY_REFUSED' | 'COPILOT_PORT_REFUSED' };

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const refused = (reason: string): Verdict => ({ ok: false, reason });
const forged = (reason: string): Verdict => ({ ok: false, reason, code: 'COPILOT_PORT_REFUSED' });

/** Content's text, from a string or parts of `type` alone; undefined for anything else. */
function textOf(content: unknown, type: 'input_text' | 'output_text'): string | undefined {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return undefined;
	let text = '';
	for (const part of content) {
		if (!isPlainRecord(part) || part.type !== type || typeof part.text !== 'string')
			return undefined;
		text += part.text;
	}
	return text;
}

const messageText = (item: unknown, role: 'user' | 'assistant'): string | undefined =>
	isPlainRecord(item) && item.type === 'message' && item.role === role
		? textOf(item.content, role === 'user' ? 'input_text' : 'output_text')
		: undefined;

/**
 * Checks `sent`'s context: the admitted system prompt, the admitted input and the host's own continuation, then only
 * the exchanges the host saw. Sets `instructions`, and each reasoning item's summary to the one the provider returned.
 */
export function bindResponsesSpecialistBody(
	sent: Record<string, unknown>,
	expected: {
		system: string;
		user: string;
		continuation?: { replyBefore?: string; text: string };
	},
	ledger: ChildExchangeLedger
): Verdict {
	if (sent.system !== undefined || sent.messages !== undefined)
		return refused('An OpenAI specialist request sends instructions and input alone');
	if (sent.instructions !== undefined && sent.instructions !== expected.system)
		return refused('Specialist system prompt does not match admitted specialist context');
	if (!Array.isArray(sent.input) || sent.input.length === 0)
		return refused('Specialist request must include input');
	const input = sent.input as unknown[];
	if (messageText(input[0], 'user') !== expected.user)
		return refused('Specialist initial user message does not match admitted input');
	let start = 1;
	if (expected.continuation) {
		const { replyBefore, text } = expected.continuation;
		if (replyBefore !== undefined) {
			if (messageText(input[start], 'assistant') !== replyBefore)
				return refused('Specialist continuation messages do not match host continuation state');
			start += 1;
		}
		if (messageText(input[start], 'user') !== text)
			return refused('Specialist continuation messages do not match host continuation state');
		start += 1;
	}
	const exchange = verifyExchange(input.slice(start), ledger);
	if (!exchange.ok) return exchange;
	sent.instructions = expected.system;
	return { ok: true };
}

/** Whether `tail` is the rounds the host saw and nothing more: each one's own items, then its calls' results. */
function verifyExchange(tail: readonly unknown[], ledger: ChildExchangeLedger): Verdict {
	if (ledger.completedRounds.length === 0) {
		if (tail.length === 0) return { ok: true };
		return tail.some((item) => !isPlainRecord(item) || item.type !== 'message')
			? forged('Specialist request contains forged tool exchange history')
			: {
					ok: false,
					reason: 'Specialist request must not include forged transcript messages',
					code: 'MODEL_BODY_REFUSED',
				};
	}
	const matchResult = observedResultMatcher(ledger);
	let cursor = 0;
	for (const round of ledger.completedRounds) {
		// The runtime replays the first item of an id, so a later one that repeats it is left out here too.
		const reasoning = new Map(
			[...(round.reasoning ?? [])].reverse().map((item) => [item.id, item])
		);
		let text = '';
		const messages: Array<{ id: unknown; phase: unknown; text: string }> = [];
		let calls = 0;
		for (; cursor < tail.length; cursor += 1) {
			const item = tail[cursor];
			if (!isPlainRecord(item)) return forged('Malformed item in specialist request');
			if (item.type === 'function_call_output') break;
			if (item.type === 'message') {
				const said = messageText(item, 'assistant');
				if (said === undefined)
					return forged('Specialist request must not inject messages between tool exchanges');
				messages.push({ id: item.id, phase: item.phase, text: said });
				text += said;
			} else if (item.type === 'reasoning') {
				const seen = typeof item.id === 'string' ? reasoning.get(item.id) : undefined;
				if (!seen || item.encrypted_content !== seen.encryptedContent)
					return forged('Specialist reasoning does not match host-observed model response');
				reasoning.delete(seen.id);
				item.summary = seen.summary.map((part) => ({ type: 'summary_text', text: part }));
			} else if (item.type === 'function_call') {
				const seen = round.toolCalls[calls];
				calls += 1;
				const parsed =
					typeof item.arguments === 'string' ? tryParseJsonStrict(item.arguments) : undefined;
				if (
					!seen ||
					item.call_id !== seen.id ||
					item.name !== seen.name ||
					(item.id !== undefined && item.id !== seen.itemId) ||
					!(
						item.arguments === seen.rawArgs ||
						(parsed?.ok === true && deepEqualJson(parsed.value, seen.parsedArgs))
					)
				)
					return forged('Specialist function_call does not match host-observed model response');
			} else return forged('Unexpected item type in specialist request');
		}
		if (text !== round.text || calls !== round.toolCalls.length)
			return forged('Specialist assistant turn diverges from host-observed model response');
		// The runtime replays a round's text as plain text, or as every message the provider returned, in order.
		if (
			messages.some(({ id, phase }) => id !== undefined || phase !== undefined) &&
			!(
				messages.length === round.messages?.length &&
				messages.every((sent, index) => {
					const seen = round.messages?.[index];
					return sent.id === seen?.id && sent.phase === seen?.phase && sent.text === seen?.text;
				})
			)
		)
			return forged('Specialist message does not match host-observed model response');
		for (const call of round.toolCalls) {
			const item = tail[cursor];
			cursor += 1;
			const output =
				isPlainRecord(item) && item.type === 'function_call_output' && item.call_id === call.id
					? textOf(item.output, 'input_text')
					: undefined;
			if (
				output === undefined ||
				!matchResult(call.name, canonicalJson(call.parsedArgs ?? {}), output)
			)
				return forged('Specialist function_call_output does not match host-observed tool output');
		}
	}
	return cursor === tail.length
		? { ok: true }
		: forged('Specialist request includes unexpected trailing items');
}
