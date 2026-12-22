/**
 * @fileoverview Phase 7's grading picker (13.3) on the copilot host: an `affordance-pick` request answered by one model
 * request in a runtime of its own per provider kind, apart from every session's, with no command run. The host's
 * model port takes one request per pick, to the pick's provider, and sends a body it builds from the pick alone.
 */

import type {
	checkPortMessage as CheckPortMessage,
	CopilotHostOptionsV1,
	PortLike,
} from './host.js';
import type {
	AffordancePickAnswerV1,
	AffordancePickRequestV1,
	CopilotProviderKindV1,
	CopilotProviderV1,
} from './types.js';
import { MODEL_PORT_KEYS, PICK_PANEL_KEYS } from './types.js';

/**
 * Phase 7's grading request (13.3): one model request per pick, its answer's output tokens, its stream's bytes, and how
 * long a pick may take before it fails.
 */
export const PICK_LIMITS = Object.freeze({
	outputTokens: 1_024,
	streamBytes: 1024 * 1024,
	ms: 60_000,
});

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** A message's text, from a string or text parts alone; undefined for anything else. */
const textOfContent = (content: unknown): string | undefined => {
	if (typeof content === 'string') return content;
	if (!Array.isArray(content)) return undefined;
	let text = '';
	for (const part of content) {
		// `input_text` is the Responses API's name for a person's text.
		if (!isPlainRecord(part) || (part.type !== 'text' && part.type !== 'input_text'))
			return undefined;
		if (typeof part.text !== 'string') return undefined;
		text += part.text;
	}
	return text;
};

/**
 * Whether a grading request's body sends the pick's own context and nothing more (13.3): the fixed system line, the
 * prompt as the one user message, no other message, and the shown commands as its tools, each once.
 */
export function pickBodyIs(
	body: unknown,
	pick: { system: string; prompt: string; tools: readonly string[] }
): boolean {
	if (!isPlainRecord(body) || body.functions !== undefined) return false;
	const tools = Array.isArray(body.tools) ? body.tools : [];
	const names = tools.map((tool) =>
		isPlainRecord(tool)
			? typeof tool.name === 'string'
				? tool.name
				: isPlainRecord(tool.function) && typeof tool.function.name === 'string'
					? tool.function.name
					: undefined
			: undefined
	);
	const wanted = [...pick.tools].sort();
	const given = [...names].sort();
	if (given.length !== wanted.length || given.some((name, index) => name !== wanted[index]))
		return false;
	const systems: string[] = [];
	for (const system of [body.system, body.instructions]) {
		if (system === undefined) continue;
		const text = textOfContent(system);
		if (text === undefined) return false;
		systems.push(text);
	}
	const users: string[] = [];
	for (const message of [body.messages, body.input].flatMap((list) =>
		Array.isArray(list) ? list : []
	)) {
		if (!isPlainRecord(message)) return false;
		const text = textOfContent(message.content);
		if (text === undefined) return false;
		if (message.role === 'system' || message.role === 'developer') systems.push(text);
		else if (message.role === 'user') users.push(text);
		else return false;
	}
	return (
		systems.length === 1 &&
		systems[0] === pick.system &&
		users.length === 1 &&
		users[0] === pick.prompt
	);
}

/**
 * The body the host sends for a pick (13.3), built from the pick alone: the fixed system line, the prompt as the one
 * user message, and each shown command with the description and schema the kernel gave it, in the provider's wire form
 * (Anthropic's Messages, which the test provider reads too, OpenAI's Responses, or a compatible server's chat
 * completions). Nothing the runtime chose is sent: it only asks, and reads the answer's stream.
 */
export function pickBody(
	provider: CopilotProviderV1,
	pick: Pick<AffordancePickRequestV1, 'system' | 'prompt' | 'tools'>
): Record<string, unknown> {
	const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
	if (provider.kind === 'openai')
		return {
			model: provider.model,
			max_tokens: PICK_LIMITS.outputTokens,
			instructions: pick.system,
			input: [{ type: 'message', role: 'user', content: pick.prompt }],
			...(pick.tools.length > 0
				? {
						tools: pick.tools.map((tool) => ({
							type: 'function',
							name: tool.name,
							description: tool.description,
							parameters: copy(tool.inputSchema),
							strict: false,
						})),
					}
				: {}),
			stream: true,
		};
	if (provider.kind === 'openai-compatible')
		return {
			model: provider.model,
			max_tokens: PICK_LIMITS.outputTokens,
			messages: [
				{ role: 'system', content: pick.system },
				{ role: 'user', content: pick.prompt },
			],
			// No tools at all is left out, as OpenAI refuses an empty list.
			...(pick.tools.length > 0
				? {
						tools: pick.tools.map((tool) => ({
							type: 'function',
							function: {
								name: tool.name,
								description: tool.description,
								parameters: copy(tool.inputSchema),
							},
						})),
					}
				: {}),
			stream: true,
			stream_options: { include_usage: true },
		};
	return {
		model: provider.model,
		max_tokens: PICK_LIMITS.outputTokens,
		system: pick.system,
		messages: [{ role: 'user', content: pick.prompt }],
		...(pick.tools.length > 0
			? {
					tools: pick.tools.map((tool) => ({
						name: tool.name,
						description: tool.description,
						input_schema: copy(tool.inputSchema),
					})),
				}
			: {}),
		stream: true,
	};
}

/** One grading picker's ports (13.3): a runtime of its own, apart from every session's, one pick at a time. */
interface PickerState {
	agent: PortLike;
	model: PortLike;
	panel: PortLike;
	queue: Promise<unknown>;
	/** Set by `close`: a pick still queued settles `COPILOT_STOPPED` when its turn comes, and sends nothing. */
	closed: boolean;
	current?: {
		runId: string;
		request: AffordancePickRequestV1;
		sent: boolean;
		/** The model stream's id and its controller, once the one request is sent. */
		streamId?: string;
		stream?: AbortController;
		modelCode?: string;
		/** Whether the provider answered the one request in full and with success, which an answer requires. */
		answered?: boolean;
		settle(answer: AffordancePickAnswerV1): void;
	};
}

/** What the picker shares with the host it runs on. */
export interface PickerDepsV1 {
	options: CopilotHostOptionsV1;
	/** The host's next model stream id, shared with the sessions' so no two streams have one. */
	nextStreamId(): string;
	checkPortMessage: typeof CheckPortMessage;
	plain<T>(value: T): T;
	refusal(message: string): { code: 'COPILOT_PORT_REFUSED'; message: string; suggestion: string };
}

/** The host's pickers: `pick` queues one grading request per provider kind, and `close` ends them all. */
export function createPickers(deps: PickerDepsV1): {
	pick(request: AffordancePickRequestV1): Promise<AffordancePickAnswerV1>;
	close(): void;
} {
	const { options, checkPortMessage, plain, refusal } = deps;
	const pickers = new Map<CopilotProviderKindV1, PickerState>();
	let picks = 0;

	function openPicker(kind: CopilotProviderKindV1): PickerState {
		const Channel = (
			globalThis as unknown as { MessageChannel: new () => { port1: PortLike; port2: PortLike } }
		).MessageChannel;
		const agent = new Channel();
		const model = new Channel();
		const panel = new Channel();
		const picker: PickerState = {
			agent: agent.port1,
			model: model.port1,
			panel: panel.port1,
			queue: Promise.resolve(),
			closed: false,
		};
		// No command runs while grading: the agent port answers every request with a refusal.
		picker.agent.onmessage = ({ data }) => {
			const id = (data as { id?: unknown } | null)?.id;
			if (Number.isSafeInteger(id))
				picker.agent.postMessage({
					id,
					result: { success: false, error: refusal('No command runs while grading') },
				});
		};
		picker.model.onmessage = ({ data }) => {
			const checked = checkPortMessage(data, MODEL_PORT_KEYS);
			const refuse = (id: number | undefined, message: string, code = 'COPILOT_PORT_REFUSED') => {
				options.onRefused?.('model', `model port: ${message}`);
				if (id !== undefined)
					picker.model.postMessage({ id, error: { ...refusal(message), code } });
			};
			if (!checked.ok) return refuse(checked.id, `${checked.reason}: ${checked.keys.join(', ')}`);
			const { message } = checked;
			const current = picker.current;
			if (message.key === 'cancel') {
				// Only the current pick's own stream: a late cancel of an earlier pick's stops nothing.
				if (current?.streamId !== undefined && message.stream === current.streamId)
					current.stream?.abort();
				return;
			}
			const id = message.id as number;
			// One request for the pick that is waiting, to its own provider, with its own context alone (13.3).
			if (!current) return refuse(id, 'No pick is waiting');
			if (current.sent) return refuse(id, 'A pick makes one model request');
			if (message.unit !== undefined) return refuse(id, 'A pick composes no unit');
			if (message.provider !== current.request.provider.id)
				return refuse(id, 'Not this pick’s provider');
			if (
				!pickBodyIs(message.body, {
					system: current.request.system,
					prompt: current.request.prompt,
					tools: current.request.tools.map((tool) => tool.name),
				})
			)
				return refuse(id, 'A pick’s request sends its own context alone', 'MODEL_BODY_REFUSED');
			// The runtime's body only asks: what goes to the provider is built here from the pick (13.3, T18).
			const sent = pickBody(current.request.provider, current.request);
			current.sent = true;
			const stream = deps.nextStreamId();
			const controller = new AbortController();
			current.streamId = stream;
			current.stream = controller;
			picker.model.postMessage({ id, stream });
			void (async () => {
				let status = 200;
				let code: string | undefined;
				let bytes = 0;
				try {
					const response = await options.transport.send(
						current.request.provider,
						sent,
						controller.signal
					);
					status = response.status;
					for await (const chunk of response.body) {
						if (controller.signal.aborted) break;
						bytes += chunk.byteLength;
						if (bytes > PICK_LIMITS.streamBytes) {
							code = 'MODEL_STREAM_LIMIT';
							controller.abort();
							break;
						}
						picker.model.postMessage({ key: 'chunk', stream, chunk });
					}
				} catch (error) {
					if (!controller.signal.aborted) {
						status = 502;
						code = (error as { code?: string })?.code ?? 'MODEL_UNREACHABLE';
					}
				}
				if (code) {
					status = status >= 400 ? status : 502;
					current.modelCode = code;
				} else if (status >= 400) current.modelCode = 'MODEL_UNREACHABLE';
				else if (!controller.signal.aborted) current.answered = true;
				picker.model.postMessage({ key: 'done', stream, status, ...(code ? { code } : {}) });
			})();
		};
		picker.panel.onmessage = ({ data }) => {
			const checked = checkPortMessage(data, PICK_PANEL_KEYS);
			if (!checked.ok) {
				options.onRefused?.('panel', `panel port: ${checked.reason}`);
				return;
			}
			const { message } = checked;
			const current = picker.current;
			if (!current || message.runId !== current.runId) return;
			if (typeof message.code === 'string')
				return current.settle({
					ok: false,
					code:
						current.modelCode ??
						(/^[A-Z][A-Z0-9_]{0,63}$/.test(message.code) ? message.code : 'RUN_ERROR'),
				});
			// A request whose stream failed fails the pick, whatever the runtime made of it; and an answer needs the
			// provider's, in full, so a runtime cannot answer a pick it never asked.
			if (current.modelCode) return current.settle({ ok: false, code: current.modelCode });
			if (current.answered !== true) return current.settle({ ok: false, code: 'PICK_NOT_ASKED' });
			if (typeof message.name !== 'string' || message.name.length > 256)
				return current.settle({ ok: true, picked: null });
			let input: Record<string, unknown> = {};
			try {
				const copied = plain(message.input ?? {});
				if (isPlainRecord(copied)) input = copied;
			} catch {
				input = {};
			}
			current.settle({ ok: true, picked: { name: message.name, input } });
		};
		pickers.set(kind, picker);
		options.launcher.launch(kind, { agent: agent.port2, model: model.port2, panel: panel.port2 });
		return picker;
	}

	function pick(request: AffordancePickRequestV1): Promise<AffordancePickAnswerV1> {
		const picker = pickers.get(request.provider.kind) ?? openPicker(request.provider.kind);
		const work = () =>
			new Promise<AffordancePickAnswerV1>((resolve) => {
				if (picker.closed) return resolve({ ok: false, code: 'COPILOT_STOPPED' });
				const runId = `pick_${++picks}`;
				let done = false;
				const timer = setTimeout(() => settle({ ok: false, code: 'PICK_TIMEOUT' }), PICK_LIMITS.ms);
				const stop = () => settle({ ok: false, code: 'COPILOT_STOPPED' });
				function settle(answer: AffordancePickAnswerV1): void {
					if (done) return;
					done = true;
					clearTimeout(timer);
					request.signal?.removeEventListener('abort', stop);
					const current = picker.current;
					if (current?.runId === runId) {
						current.stream?.abort();
						picker.current = undefined;
					}
					if (!answer.ok && !picker.closed) picker.panel.postMessage({ key: 'abort', runId });
					resolve(answer);
				}
				if (request.signal?.aborted) return stop();
				request.signal?.addEventListener('abort', stop, { once: true });
				picker.current = { runId, request, sent: false, settle };
				picker.panel.postMessage({
					key: 'affordance-pick',
					runId,
					provider: plain(request.provider),
					system: request.system,
					prompt: request.prompt,
					tools: plain(request.tools),
				});
			});
		const mine = picker.queue.then(work);
		picker.queue = mine.catch(() => {});
		return mine;
	}

	function closePickers(): void {
		for (const picker of pickers.values()) {
			// Closed first, so the picks still queued behind this one settle at once when their turn comes.
			picker.closed = true;
			picker.current?.settle({ ok: false, code: 'COPILOT_STOPPED' });
			picker.agent.close?.();
			picker.model.close?.();
			picker.panel.close?.();
		}
		pickers.clear();
	}

	return { pick, close: closePickers };
}
