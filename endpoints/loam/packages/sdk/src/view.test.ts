/**
 * `/view` over a fake parent window. The real frames and the conformance fixture run in step 5's
 * Chromium suite (E2).
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineApp, failure, success } from './index.js';
import { createPortPeer, RpcAborted } from './rpc.js';
import { connectView, mulberry32, serveHandlers } from './view.js';

interface Message {
	jsonrpc: '2.0';
	id?: number | string;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

type Responder = (message: Message) => unknown;

function installWindow(respond: Record<string, Responder> = {}) {
	const posted: Message[] = [];
	const listeners = new Set<
		(event: { source: unknown; data: unknown; ports?: readonly MessagePort[] }) => void
	>();
	const parent = {
		postMessage(message: Message) {
			posted.push(message);
			if (message.method === undefined || message.id === undefined) return;
			const responder = respond[message.method];
			if (!responder) return;
			const answer = responder(message);
			queueMicrotask(() => {
				deliver(
					answer && typeof answer === 'object' && 'error' in answer
						? { jsonrpc: '2.0', id: message.id, ...answer }
						: { jsonrpc: '2.0', id: message.id, result: answer }
				);
			});
		},
	};
	const deliver = (
		data: unknown,
		source: unknown = parent,
		ports?: readonly MessagePort[]
	): void => {
		for (const listener of listeners) listener({ source, data, ...(ports ? { ports } : {}) });
	};
	const properties = new Map<string, string>();
	const styles: Array<{ dataset: Record<string, string>; textContent: string }> = [];
	vi.stubGlobal('window', {
		parent,
		addEventListener: (_type: string, listener: (event: never) => void) => {
			listeners.add(listener as never);
		},
	});
	vi.stubGlobal('document', {
		documentElement: {
			style: { setProperty: (name: string, value: string) => properties.set(name, value) },
		},
		head: {
			querySelector: (selector: string) =>
				selector === 'style[data-loam-fonts]'
					? (styles.find((style) => 'loamFonts' in style.dataset) ?? null)
					: null,
			append: (style: (typeof styles)[number]) => styles.push(style),
		},
		createElement: () => ({ dataset: {}, textContent: '' }),
	});
	return { posted, deliver, properties, styles };
}

const HOST_CONTEXT = {
	theme: 'light',
	platform: 'web',
	displayMode: 'inline',
	containerDimensions: { width: 800, height: 600 },
	'dev.loam/tokens': { '--violet-color-surface-page': '#FFFEFA' },
};

const initialize = () => ({ protocolVersion: '2026-01-26', hostContext: HOST_CONTEXT });
const tick = () => new Promise((resolve) => setTimeout(resolve));

beforeEach(() => {
	vi.unstubAllGlobals();
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('connectView', () => {
	it('initializes, applies the tokens, then says it is initialized', async () => {
		const { posted, properties } = installWindow({ 'ui/initialize': initialize });
		const view = await connectView({ name: 'hello', version: '1.0.0' });
		expect(posted[0]?.method).toBe('ui/initialize');
		expect(posted[0]?.params).toMatchObject({
			protocolVersion: '2026-01-26',
			appInfo: { name: 'hello', version: '1.0.0' },
		});
		expect(posted[1]?.method).toBe('ui/notifications/initialized');
		expect(posted[1]?.id).toBeUndefined();
		expect(view.hostContext.theme).toBe('light');
		expect(properties.get('--violet-color-surface-page')).toBe('#FFFEFA');
	});

	it("applies the shell's fonts once, from ui/initialize or the first change that carries them", async () => {
		const FACE =
			'@font-face { font-family: Inter; src: url("data:font/woff2;base64,AAAA") format("woff2"); }';
		const given = installWindow({
			'ui/initialize': () => ({
				protocolVersion: '2026-01-26',
				hostContext: { ...HOST_CONTEXT, styles: { css: { fonts: FACE } } },
			}),
		});
		await connectView();
		expect(given.styles).toEqual([{ dataset: { loamFonts: '' }, textContent: FACE }]);
		given.deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/host-context-changed',
			params: { styles: { css: { fonts: '@font-face { font-family: Other; }' } } },
		});
		expect(given.styles).toHaveLength(1);

		const late = installWindow({ 'ui/initialize': initialize });
		await connectView();
		expect(late.styles).toEqual([]);
		late.deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/host-context-changed',
			params: { styles: { css: { fonts: FACE } } },
		});
		expect(late.styles).toEqual([{ dataset: { loamFonts: '' }, textContent: FACE }]);
	});

	it('P2-D5: speaks a document editor’s protocol: its document, saves, changes, dirty and selection', async () => {
		const document = {
			id: 'doc_a',
			type: 'sheet',
			title: 'Plan',
			scope: { workspace: 'personal' },
			contentVersion: 1,
			binding: {
				model: 'command',
				selection: 'text-range',
				locator: 'text-range',
				conflict: 'last-writer-wins',
			},
			readOnly: false,
		};
		const { posted, deliver } = installWindow({
			'ui/initialize': () => ({
				protocolVersion: '2026-01-26',
				hostContext: { ...HOST_CONTEXT, 'dev.loam/document': document },
			}),
		});
		const view = await connectView();
		expect(view.hostContext['dev.loam/document']).toEqual(document);
		view.reportDirty(true);
		view.reportSelection({ kind: 'text-range', start: 1, end: 2 });
		view.reportSelection(undefined);
		expect(posted.slice(-3).map(({ method, params }) => [method, params])).toEqual([
			['dev.loam/editor-dirty', { dirty: true }],
			['dev.loam/editor-selection', { selection: { kind: 'text-range', start: 1, end: 2 } }],
			['dev.loam/editor-selection', { selection: null }],
		]);
		const changes: unknown[] = [];
		view.onDocumentChanged((change) => changes.push(change));
		deliver({
			jsonrpc: '2.0',
			method: 'dev.loam/document-changed',
			params: { document: 'doc_a', command: 'sheet-write', seq: 4 },
		});
		expect(changes).toEqual([{ document: 'doc_a', command: 'sheet-write', seq: 4 }]);
		// A save answers once the listener resolves, and a rejection is an error to the host.
		let saves = 0;
		const stop = view.onSave(() => {
			saves += 1;
			if (saves === 2) throw new Error('Not now');
		});
		deliver({ jsonrpc: '2.0', id: 'save-1', method: 'dev.loam/editor-save', params: {} });
		await tick();
		expect(posted.find((message) => message.id === 'save-1')).toMatchObject({ result: {} });
		deliver({ jsonrpc: '2.0', id: 'save-2', method: 'dev.loam/editor-save', params: {} });
		await tick();
		expect(posted.find((message) => message.id === 'save-2')?.error).toBeDefined();
		// With no listener, a save has nothing to write and answers at once.
		stop();
		deliver({ jsonrpc: '2.0', id: 'save-3', method: 'dev.loam/editor-save', params: {} });
		await tick();
		expect(posted.find((message) => message.id === 'save-3')).toMatchObject({ result: {} });
		expect(saves).toBe(2);
	});

	it('P2-D5: asks the host for its own save on Mod+S, only in an editor, not on a repeat or another chord', async () => {
		for (const readOnly of [false, true]) {
			const { posted } = installWindow({
				'ui/initialize': () => ({
					protocolVersion: '2026-01-26',
					hostContext: { ...HOST_CONTEXT, 'dev.loam/document': { id: 'doc_a', readOnly } },
				}),
			});
			const keydowns: Array<(event: unknown) => void> = [];
			const held = window as unknown as {
				addEventListener(type: string, listener: (event: unknown) => void): void;
			};
			const add = held.addEventListener;
			held.addEventListener = (type, listener) =>
				type === 'keydown' ? keydowns.push(listener) : add(type, listener);
			// An iPad that says so only in its user agent, as the shell reads it too.
			vi.stubGlobal('navigator', { platform: '', userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0)' });
			await connectView();
			expect(keydowns.length).toBe(readOnly ? 0 : 1);
			if (readOnly) continue;
			let prevented = 0;
			const press = (extra: Record<string, unknown>) =>
				keydowns[0]?.({
					code: 'KeyS',
					metaKey: true,
					isTrusted: true,
					preventDefault: () => prevented++,
					...extra,
				});
			press({});
			// A script's Mod+S asks nothing (step 7's re-check, 2).
			press({ isTrusted: false });
			press({ repeat: true });
			press({ altKey: true });
			press({ code: 'KeyA' });
			// On macOS, Control+S is not the chord, and neither is Command and Control together.
			press({ metaKey: false, ctrlKey: true });
			press({ ctrlKey: true });
			const asked = posted.filter((message) => message.method === 'dev.loam/editor-save-request');
			expect(asked.length).toBe(1);
			expect(prevented).toBe(2);
		}
	});

	it('takes a command result from a tool call', async () => {
		const result = success({ greeting: 'Hello, Ada!' });
		const { posted } = installWindow({
			'ui/initialize': initialize,
			'tools/call': () => ({ content: [], structuredContent: result, isError: false }),
		});
		const view = await connectView();
		expect(await view.client.call('hello-greet', { name: 'Ada' })).toEqual(result);
		expect(posted.at(-1)?.params).toEqual({ name: 'hello-greet', arguments: { name: 'Ada' } });
	});

	it('reads a result from the text content when a host sends only that', async () => {
		const result = success(1);
		installWindow({
			'ui/initialize': initialize,
			'tools/call': () => ({ content: [{ type: 'text', text: JSON.stringify(result) }] }),
		});
		const view = await connectView();
		expect(await view.client.call('hello-ping')).toEqual(result);
	});

	it('names an answer that holds no result', async () => {
		installWindow({ 'ui/initialize': initialize, 'tools/call': () => ({ content: [] }) });
		const view = await connectView();
		const result = await view.client.call('hello-ping');
		expect(result.error?.code).toBe('VIEW_RESULT_INVALID');
	});

	it('turns a refused call into a failure, keeping a code the host names', async () => {
		let answer: unknown = { error: { code: -32602, message: 'Refused.' } };
		installWindow({ 'ui/initialize': initialize, 'tools/call': () => answer });
		const view = await connectView();
		const plain = await view.client.call('tally-add');
		expect(plain.error?.code).toBe('VIEW_CALL_REFUSED');
		expect(plain.error?.suggestion).toBeTruthy();
		answer = {
			error: {
				code: -32000,
				message: 'No call.',
				data: { code: 'HANDLER_NO_CALL', suggestion: 'Call inside a handler.' },
			},
		};
		const named = await view.client.call('hello-ping');
		expect(named.error).toMatchObject({
			code: 'HANDLER_NO_CALL',
			suggestion: 'Call inside a handler.',
		});
	});

	it('answers an aborted call with a failure', async () => {
		installWindow({ 'ui/initialize': initialize });
		const view = await connectView();
		const controller = new AbortController();
		const pending = view.client.call('hello-ping', {}, { signal: controller.signal });
		controller.abort();
		expect((await pending).error?.code).toBe('CALL_ABORTED');
		const again = await view.client.call('hello-ping', {}, { signal: controller.signal });
		expect(again.error?.code).toBe('CALL_ABORTED');
	});

	it('reads a resource and rejects a refused one', async () => {
		installWindow({
			'ui/initialize': initialize,
			'resources/read': (message) =>
				message.params?.uri === 'ui://hello/main'
					? { contents: [{ uri: 'ui://hello/main', text: '<p>Hi</p>' }] }
					: { error: { code: -32602, message: 'Not this app.' } },
		});
		const view = await connectView();
		expect(await view.readResource('ui://hello/main')).toBe('<p>Hi</p>');
		await expect(view.readResource('ui://tally/main')).rejects.toThrow('Not this app.');
	});

	it('holds a pushed input and result until a listener arrives', async () => {
		const { deliver } = installWindow({ 'ui/initialize': initialize });
		const view = await connectView();
		deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/tool-input',
			params: { arguments: { name: 'Ada' } },
		});
		const result = success(1);
		deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/tool-result',
			params: { structuredContent: result },
		});
		const inputs: unknown[] = [];
		const results: unknown[] = [];
		const stop = view.onToolInput((args) => inputs.push(args));
		view.onToolResult((value) => results.push(value));
		expect(inputs).toEqual([{ name: 'Ada' }]);
		expect(results).toEqual([result]);
		stop();
		deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/tool-input',
			params: { arguments: { name: 'Grace' } },
		});
		expect(inputs).toEqual([{ name: 'Ada' }]);
	});

	it('passes on a cancelled call', async () => {
		const { deliver } = installWindow({ 'ui/initialize': initialize });
		const view = await connectView();
		const reasons: unknown[] = [];
		view.onToolCancelled((reason) => reasons.push(reason));
		deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/tool-cancelled',
			params: { reason: 'app-switch' },
		});
		expect(reasons).toEqual(['app-switch']);
	});

	it('applies a changed context', async () => {
		const { deliver, properties } = installWindow({ 'ui/initialize': initialize });
		const view = await connectView();
		const seen: unknown[] = [];
		view.onHostContext((context) => seen.push(context));
		const change = { theme: 'dark', 'dev.loam/tokens': { '--violet-color-surface-page': '#111' } };
		deliver({
			jsonrpc: '2.0',
			method: 'ui/notifications/host-context-changed',
			params: change,
		});
		expect(seen).toEqual([change]);
		expect(view.hostContext.theme).toBe('dark');
		expect(properties.get('--violet-color-surface-page')).toBe('#111');
	});

	it('runs teardown listeners before answering', async () => {
		const { deliver, posted } = installWindow({ 'ui/initialize': initialize });
		const view = await connectView();
		const order: string[] = [];
		const stop = view.onTeardown(async () => {
			await tick();
			order.push('listener');
		});
		deliver({ jsonrpc: '2.0', id: 'host-1', method: 'ui/resource-teardown', params: {} });
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(order).toEqual(['listener']);
		expect(posted.at(-1)).toMatchObject({ id: 'host-1', result: {} });
		stop();
	});

	it('ignores a message from any other window, and answers an unknown request', async () => {
		const { deliver, posted } = installWindow({ 'ui/initialize': initialize });
		const view = await connectView();
		const inputs: unknown[] = [];
		view.onToolInput((args) => inputs.push(args));
		deliver(
			{ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: 1 } },
			{}
		);
		deliver('not a message');
		expect(inputs).toEqual([]);
		deliver({ jsonrpc: '2.0', id: 'host-2', method: 'ping', params: {} });
		deliver({ jsonrpc: '2.0', id: 'host-3', method: 'nope', params: {} });
		await tick();
		expect(posted.find((message) => message.id === 'host-2')?.result).toEqual({});
		expect(posted.find((message) => message.id === 'host-3')?.error?.code).toBe(-32601);
	});
});

describe('mulberry32', () => {
	it('repeats from one seed and stays in [0, 1)', () => {
		const first = mulberry32(42);
		const second = mulberry32(42);
		const values = [first(), first(), first()];
		expect([second(), second(), second()]).toEqual(values);
		expect(new Set(values).size).toBe(3);
		for (const value of values) {
			expect(value).toBeGreaterThanOrEqual(0);
			expect(value).toBeLessThan(1);
		}
	});
});

describe('serveHandlers', () => {
	const call = (command: string, context: Record<string, unknown>, input: unknown = {}) => ({
		jsonrpc: '2.0',
		id: 'call-1',
		method: 'dev.loam/handler-call',
		params: {
			callId: 'c1',
			command,
			input,
			context: { traceId: 't1', config: { limit: 3 }, grants: [], ...context },
		},
	});

	it('says which handlers it has', () => {
		const { posted } = installWindow();
		serveHandlers(defineApp({ sdk: 1, handlers: { 'hello-ping': async () => success(1) } }));
		expect(posted[0]).toMatchObject({
			method: 'dev.loam/handlers-ready',
			params: { sdk: 1, commands: ['hello-ping'] },
		});
		expect(posted[0]?.id).toBeUndefined();
	});

	it('gives a handler only what is granted', async () => {
		const seen: Record<string, unknown>[] = [];
		const { deliver } = installWindow();
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-ping': async (input, context) => {
					seen.push({ input, ...context });
					return success(1);
				},
			},
		});
		deliver(call('hello-ping', {}, { a: 1 }));
		await tick();
		expect(seen[0]).toMatchObject({ input: { a: 1 }, traceId: 't1', config: { limit: 3 } });
		expect(seen[0]?.now).toBeUndefined();
		expect(seen[0]?.random).toBeUndefined();
		expect(seen[0]?.store).toBeUndefined();
	});

	it('uses the one clock reading and the seeded generator of the call', async () => {
		const seen: number[][] = [];
		const { deliver, posted } = installWindow();
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-ping': async (_input, context) => {
					seen.push([
						context.now?.() as number,
						context.now?.() as number,
						context.random?.() as number,
					]);
					return success(1);
				},
			},
		});
		deliver(call('hello-ping', { grants: ['clock', 'random'], now: 1000, randomSeed: 7 }));
		await tick();
		expect(seen[0]).toEqual([1000, 1000, mulberry32(7)()]);
		expect(posted.at(-1)).toMatchObject({ id: 'call-1', result: { success: true, data: 1 } });
	});

	it('ties the store and nested calls to the call', async () => {
		const storeCalls: unknown[] = [];
		const toolCalls: unknown[] = [];
		const { deliver, posted } = installWindow({
			'dev.loam/store': (message) => {
				storeCalls.push(message.params);
				const { op } = message.params as { op: string };
				return op === 'get' ? 'value' : op === 'list' ? [{ key: 'a', value: 1 }] : {};
			},
			'tools/call': (message) => {
				toolCalls.push(message.params);
				return { structuredContent: success('nested') };
			},
		});
		const results: unknown[] = [];
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-ping': async (_input, context) => {
					results.push(await context.store?.get('a'));
					await context.store?.put('a', 2);
					results.push(await context.store?.list());
					results.push(await context.store?.list('a'));
					await context.store?.delete('a');
					results.push((await context.client.call('hello-list')).data);
					return success(1);
				},
			},
		});
		deliver(call('hello-ping', { grants: ['store'] }));
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(results).toEqual([
			'value',
			[{ key: 'a', value: 1 }],
			[{ key: 'a', value: 1 }],
			'nested',
		]);
		expect(storeCalls).toEqual([
			{ callId: 'c1', op: 'get', key: 'a' },
			{ callId: 'c1', op: 'put', key: 'a', value: 2 },
			{ callId: 'c1', op: 'list' },
			{ callId: 'c1', op: 'list', prefix: 'a' },
			{ callId: 'c1', op: 'delete', key: 'a' },
		]);
		expect(toolCalls).toEqual([
			{ name: 'hello-list', arguments: {}, _meta: { 'dev.loam/call': 'c1' } },
		]);
		expect(posted.at(-1)).toMatchObject({ id: 'call-1', result: { success: true } });
	});

	it("P7-C2: answers the shell's refusal of a publish the handler did not catch as that refusal (13.2)", async () => {
		const { deliver, posted } = installWindow({
			'dev.loam/event': () => ({
				error: {
					code: -32600,
					message: 'Too many events',
					data: { code: 'EVENT_PUBLISH_RATE', suggestion: 'Publish again after a second' },
				},
			}),
		});
		const caught: unknown[] = [];
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-note': async (_input, context) => {
					await context.events?.publish('item-added', {}).catch((cause: unknown) => {
						caught.push((cause as { code?: unknown }).code);
						throw cause;
					});
					return success(1);
				},
			},
		});
		deliver(call('hello-note', { grants: ['events'] }));
		await new Promise((resolve) => setTimeout(resolve, 5));
		// The handler reads the refusal's code; let go, it is the call's answer.
		expect(caught).toEqual(['EVENT_PUBLISH_RATE']);
		expect(posted.at(-1)).toMatchObject({
			result: {
				success: false,
				error: { code: 'EVENT_PUBLISH_RATE', suggestion: 'Publish again after a second' },
			},
		});
	});

	it("answers the shell's refusal of its store request as that refusal, details kept (phase 4's section 11)", async () => {
		const refusal = {
			error: {
				code: -32600,
				message: "This app's store would hold 2 bytes, over its 1",
				data: {
					code: 'QUOTA_EXCEEDED',
					suggestion: 'Delete what this app no longer needs',
					details: { kind: 'store', limit: 1, used: 1 },
				},
			},
		};
		const { deliver, posted } = installWindow({
			'dev.loam/store': () => refusal,
			'tools/call': () => refusal,
		});
		const nested: unknown[] = [];
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-fill': async (_input, context) => {
					nested.push(await context.client.call('hello-list'));
					await context.store?.put('a', 'b');
					return success(1);
				},
			},
		});
		deliver(call('hello-fill', { grants: ['store'] }));
		await new Promise((resolve) => setTimeout(resolve, 5));
		const answered = {
			code: 'QUOTA_EXCEEDED',
			suggestion: 'Delete what this app no longer needs',
			details: { kind: 'store', limit: 1, used: 1 },
		};
		expect(nested).toEqual([{ success: false, error: expect.objectContaining(answered) }]);
		expect(posted.at(-1)).toMatchObject({ result: { success: false, error: answered } });
	});

	it('answers a missing handler and a throwing one with a failure', async () => {
		const { deliver, posted } = installWindow();
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-boom': async () => {
					throw new Error('Boom.');
				},
				'hello-refuse': async () => failure({ code: 'NOPE', message: 'No.', suggestion: 'Stop.' }),
			},
		});
		deliver(call('hello-none', {}));
		await tick();
		expect(posted.at(-1)).toMatchObject({ result: { error: { code: 'APP_HANDLER_MISSING' } } });
		deliver(call('hello-boom', {}));
		await tick();
		// What it threw stays in the frame's console: the result is journaled (9.6, and step 5's decision).
		expect(posted.at(-1)).toMatchObject({
			result: { error: { code: 'HANDLER_THREW', message: 'The handler of `hello-boom` threw.' } },
		});
		expect(JSON.stringify(posted.at(-1))).not.toContain('Boom.');
		deliver(call('hello-refuse', {}));
		await tick();
		expect(posted.at(-1)).toMatchObject({ result: { error: { code: 'NOPE' } } });
	});

	it('routes each concurrent handler call over its own transferred MessagePort (#860)', async () => {
		const { posted, deliver } = installWindow();
		const portCalls: Record<string, unknown[]> = { a: [], b: [] };
		let releaseA!: () => void;
		const gateA = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		const attachHostPort = (label: 'a' | 'b', hostPort: MessagePort) => {
			hostPort.addEventListener('message', (event) => {
				const msg = event.data as { id?: number; method?: string; params?: unknown };
				portCalls[label]?.push({ method: msg.method, params: msg.params });
				hostPort.postMessage({
					jsonrpc: '2.0',
					id: msg.id,
					result:
						msg.method === 'tools/call'
							? { structuredContent: success(`nested-${label}`) }
							: `val-${label}`,
				});
			});
			hostPort.start();
		};
		let doneA!: () => void;
		let doneB!: () => void;
		const finishedA = new Promise<void>((resolve) => {
			doneA = resolve;
		});
		const finishedB = new Promise<void>((resolve) => {
			doneB = resolve;
		});
		serveHandlers({
			sdk: 1,
			handlers: {
				'hello-a': async (_input, context) => {
					await gateA;
					const got = await context.store?.get('k');
					const nested = await context.client.call('hello-list');
					doneA();
					return success({ got, nested: nested.data });
				},
				'hello-b': async (_input, context) => {
					const got = await context.store?.get('k');
					releaseA();
					doneB();
					return success({ got });
				},
			},
		});
		const chA = new MessageChannel();
		const chB = new MessageChannel();
		try {
			attachHostPort('a', chA.port1);
			attachHostPort('b', chB.port1);
			const sendWithPort = (id: string, callId: string, command: string, port: MessagePort) => {
				deliver(
					{
						jsonrpc: '2.0',
						id,
						method: 'dev.loam/handler-call',
						params: {
							callId,
							command,
							input: {},
							context: { traceId: callId, config: {}, grants: ['store'] },
						},
					},
					undefined,
					[port]
				);
			};
			const beforeWindowPosts = posted.length;
			sendWithPort('rpc-a', 'c-a', 'hello-a', chA.port2);
			sendWithPort('rpc-b', 'c-b', 'hello-b', chB.port2);
			await Promise.all([finishedA, finishedB]);
			await tick();
			const sharedRequests = posted
				.slice(beforeWindowPosts)
				.filter((m) => m.method === 'dev.loam/store' || m.method === 'tools/call');
			expect(sharedRequests).toEqual([]);
			expect(portCalls.a).toEqual([
				{ method: 'dev.loam/store', params: { callId: 'c-a', op: 'get', key: 'k' } },
				{
					method: 'tools/call',
					params: { name: 'hello-list', arguments: {}, _meta: { 'dev.loam/call': 'c-a' } },
				},
			]);
			expect(portCalls.b).toEqual([
				{ method: 'dev.loam/store', params: { callId: 'c-b', op: 'get', key: 'k' } },
			]);
			expect(posted).toContainEqual({
				jsonrpc: '2.0',
				id: 'rpc-a',
				result: { success: true, data: { got: 'val-a', nested: 'nested-a' } },
			});
			expect(posted).toContainEqual({
				jsonrpc: '2.0',
				id: 'rpc-b',
				result: { success: true, data: { got: 'val-b' } },
			});
		} finally {
			chA.port1.close();
			chA.port2.close();
			chB.port1.close();
			chB.port2.close();
		}
	});

	it('rejects requests made on a closed port peer immediately with RpcAborted (#860)', async () => {
		const ch = new MessageChannel();
		try {
			const peer = createPortPeer(ch.port2);
			peer.close();
			await expect(peer.request('dev.loam/store', { op: 'get', key: 'k' })).rejects.toBeInstanceOf(
				RpcAborted
			);
		} finally {
			ch.port1.close();
			ch.port2.close();
		}
	});
});

describe('the sandboxed entry', () => {
	it('defines no element and has no Node.js builtin', () => {
		for (const file of ['./view.ts', './rpc.ts']) {
			const source = readFileSync(new URL(file, import.meta.url), 'utf8');
			expect(source).not.toMatch(/customElements|from 'node:/);
		}
	});
});
