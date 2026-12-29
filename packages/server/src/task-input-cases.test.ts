/**
 * @fileoverview End-to-end and unit tests for asking a person in an MCP Task
 * (`spec/tasks.md`, "Asking a person in a task", `spec/task-cases.json`, #2507 phase 1).
 *
 * Loads `spec/task-cases.json` and runs every case listed there against real `createMcpHandler`
 * HTTP servers (plus store unit tests and registration/contract checks).
 */

import { readFileSync } from 'node:fs';
import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	type Actor,
	type CommandContext,
	type CommandMiddleware,
	ErrorCodes,
	failure,
	fixedClock,
	success,
} from '@lushly-dev/afd-core';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApprovalMiddleware } from './approval.js';
import { APPROVAL_INPUT_KEY } from './approval-relay.js';
import { AFD_CONFIRM_META_KEY } from './confirmations.js';
import {
	type HumanRelay,
	type PendingListOutcome,
	RELAY_INPUT_KEY,
	type RelayBeginResult,
	type RelayCall,
	type RelayOutcome,
	type RelayPrompt,
} from './human-relay.js';
import type { Credentials } from './mcp-auth-rules.js';
import type { ScopeResolver } from './mcp-auth-scopes.js';
import { relayEvidenceOf } from './relay-evidence.js';
import { defineCommand } from './schema.js';
import { createMcpHandler, type McpHandlerOptions } from './server.js';
import {
	applyTaskChange,
	DEFAULT_TASK_FORM_TIMEOUT_MS,
	InMemoryTaskStore,
	TASKS_EXTENSION_ID,
	type TaskCall,
	type TaskChange,
	type TaskInputRequest,
	type TaskRecord,
	type TaskStore,
} from './tasks.js';

const APPROVAL_SECRET = '0123456789abcdef0123456789abcdef';
const REQUEST_STATE_SECRET = 'fedcba9876543210fedcba9876543210';
const PERSON_URL = 'https://approve.example.com/review/1';
const PERSON_URL_2 = 'https://approve.example.com/review/2';
const NOW_MS = 1_793_016_000_000;

interface SpecTaskCase {
	id: string;
	description: string;
	gate: string;
	expect: Record<string, unknown>;
}

interface SpecTaskCasesFile {
	description: string;
	spec: string;
	gaps: Record<string, string>;
	cases: SpecTaskCase[];
}

const SPEC_CASES_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../spec/task-cases.json'
);
const SPEC_CASES = JSON.parse(readFileSync(SPEC_CASES_PATH, 'utf8')) as SpecTaskCasesFile;

interface Deferred<T = void> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

interface HttpFixture {
	url: string;
	baseUrl: string;
	server: HttpServer;
	close(): Promise<void>;
}

async function listenHandler(handler: ReturnType<typeof createMcpHandler>): Promise<HttpFixture> {
	const server = createServer((req, res) => {
		void handler(req, res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
	const { port } = server.address() as AddressInfo;
	const baseUrl = `http://127.0.0.1:${port}`;
	const fixture: HttpFixture = {
		url: `${baseUrl}/mcp`,
		baseUrl,
		server,
		async close() {
			handler.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
	cleanups.push(() => fixture.close());
	return fixture;
}

interface RpcOptions {
	tasks?: boolean;
	elicitation?: { form?: Record<string, unknown>; url?: Record<string, unknown> } | false;
	headers?: Record<string, string>;
	meta?: Record<string, unknown>;
	mcpName?: string;
}

interface RpcResponse {
	status: number;
	body: Record<string, unknown>;
}

async function rpc(
	url: string,
	method: string,
	params: Record<string, unknown>,
	options: RpcOptions = {}
): Promise<RpcResponse> {
	const capabilities: Record<string, unknown> = {};
	if (options.tasks) {
		capabilities.extensions = { [TASKS_EXTENSION_ID]: {} };
	}
	if (options.elicitation !== false && options.elicitation !== undefined) {
		capabilities.elicitation = options.elicitation;
	}
	const meta: Record<string, unknown> = {
		'io.modelcontextprotocol/protocolVersion': '2026-07-28',
		'io.modelcontextprotocol/clientCapabilities': capabilities,
		'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
		...options.meta,
	};
	const derivedName =
		options.mcpName ??
		(method === 'tools/call'
			? String(params.name ?? '')
			: method.startsWith('tasks/')
				? String(params.taskId ?? '')
				: undefined);
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
		'MCP-Protocol-Version': '2026-07-28',
		'Mcp-Method': method,
		...(derivedName ? { 'Mcp-Name': derivedName } : {}),
		...options.headers,
	};
	const response = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: 1,
			method,
			params: { ...params, _meta: meta },
		}),
	});
	const body = (await response.json()) as Record<string, unknown>;
	return { status: response.status, body };
}

function formAndTasks(headers?: Record<string, string>): RpcOptions {
	return { tasks: true, elicitation: { form: {} }, ...(headers && { headers }) };
}

function urlAndTasks(headers?: Record<string, string>): RpcOptions {
	return { tasks: true, elicitation: { url: {} }, ...(headers && { headers }) };
}

async function waitForStatus(
	url: string,
	taskId: string,
	target: Set<string>,
	options: RpcOptions = formAndTasks(),
	maxAttempts = 120
): Promise<Record<string, unknown>> {
	let last: Record<string, unknown> = {};
	for (let i = 0; i < maxAttempts; i += 1) {
		const res = await rpc(url, 'tasks/get', { taskId }, options);
		if (res.body.error) {
			throw new Error(`tasks/get failed unexpectedly: ${JSON.stringify(res.body.error)}`);
		}
		last = (res.body.result ?? {}) as Record<string, unknown>;
		if (target.has(String(last.status))) return last;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(
		`Task ${taskId} did not reach ${[...target].join('|')}; last=${JSON.stringify(last)}`
	);
}

function waitForInputRequired(
	url: string,
	taskId: string,
	options: RpcOptions = formAndTasks()
): Promise<Record<string, unknown>> {
	return waitForStatus(url, taskId, new Set(['input_required']), options);
}

function waitForTerminal(
	url: string,
	taskId: string,
	options: RpcOptions = formAndTasks()
): Promise<Record<string, unknown>> {
	return waitForStatus(url, taskId, new Set(['completed', 'failed', 'cancelled']), options);
}

function unwrapTaskResult(detailed: Record<string, unknown>): Record<string, unknown> {
	const result = detailed.result as {
		structuredContent?: Record<string, unknown>;
		content?: Array<{ text: string }>;
	};
	if (result?.structuredContent) return result.structuredContent;
	const text = result?.content?.[0]?.text;
	return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function unwrapInlineResult(body: Record<string, unknown>): Record<string, unknown> {
	const result = body.result as {
		structuredContent?: Record<string, unknown>;
		content?: Array<{ text: string }>;
	};
	if (result?.structuredContent) return result.structuredContent;
	const text = result?.content?.[0]?.text;
	return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function singleQuestion(detailed: Record<string, unknown>): [string, TaskInputRequest] {
	const requests = detailed.inputRequests as Record<string, TaskInputRequest> | undefined;
	expect(requests).toBeDefined();
	const entries = Object.entries(requests ?? {});
	expect(entries).toHaveLength(1);
	return entries[0] as [string, TaskInputRequest];
}

/** A 1.0 store: the in-memory store's behavior without `keepsInput`. */
function oneZeroStore(): TaskStore {
	const inner = new InMemoryTaskStore();
	return {
		create: (record, call) => inner.create(record, call),
		get: (id, owner) => inner.get(id, owner),
		update: (id, owner, change) => inner.update(id, owner, change),
		expire: (now) => inner.expire(now),
	};
}

/** A host's own store that says it keeps a task's input. */
function keepingStore(): TaskStore {
	return { ...oneZeroStore(), keepsInput: true };
}

function actorHeaderContext(req: IncomingMessage): Partial<CommandContext> {
	const raw = req.headers['x-actor'];
	const id = typeof raw === 'string' && raw.length > 0 ? raw : 'alice';
	return { actor: { kind: 'human', id } };
}

function makeCreds(
	subject: string,
	scopes: string[],
	opts: { nowMs?: number; ttlSec?: number; clientId?: string } = {}
): Credentials {
	const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
	return {
		issuer: 'https://issuer.test',
		subject,
		clientId: opts.clientId ?? 'cli-1',
		scopes: ['mcp:use', ...scopes],
		resource: 'https://api.example.test',
		issuedAt: nowSec,
		expiresAt: nowSec + (opts.ttlSec ?? 3600),
	};
}

function makeAuth(
	tokens: Record<string, Credentials>,
	resolver?: Pick<ScopeResolver, 'resolve'> & Partial<ScopeResolver>
) {
	return {
		resource: 'https://api.example.test',
		authorizationServers: ['https://issuer.test'],
		requiredScopes: ['mcp:use'],
		...(resolver && {
			resolver: {
				visible: () => true,
				...resolver,
			},
		}),
		verifier: {
			verify: async (token: string) => {
				const creds = tokens[token];
				if (!creds) return { ok: false as const, rule: 'invalid_token' as const };
				return { ok: true as const, credentials: creds };
			},
		},
	};
}

class FakeRelay implements HumanRelay {
	begins = 0;
	resumes = 0;
	states: string[] = [];
	prompts: RelayPrompt[] = [];
	outcomes: RelayOutcome[] = [];
	pendingListOutcomes: Array<PendingListOutcome | undefined> = [];
	extra?: Record<string, unknown>;

	async begin(_call: RelayCall): Promise<RelayBeginResult> {
		this.begins += 1;
		const prompt = this.prompts.shift() ?? {
			url: PERSON_URL,
			message: 'Open the link to review',
			state: `state-${this.begins}`,
		};
		return { ok: true, prompt };
	}

	async resume(state: string, _call: RelayCall): Promise<RelayOutcome> {
		this.resumes += 1;
		this.states.push(state);
		return this.outcomes.shift() ?? { kind: 'invalid' };
	}

	async approvedContext(_decisionId: string): Promise<Record<string, unknown>> {
		return this.extra ? { ...this.extra } : {};
	}

	pendingList?: (call: RelayCall) => Promise<PendingListOutcome | undefined>;
}

// `allowInput` is left unset: the shared cases run on a default server, whose in-memory store keeps
// a task's input, so asking a person is on by default (tasks 1.1). A case with its own store sets it.
const fastTaskOptions = {
	ttlMs: 60_000,
	pollIntervalMs: 10,
	checkIntervalMs: 5,
	callersIdentifiedByHook: true,
} as const;

// ═══════════════════════════════════════════════════════════════════════════════
// ALL 27 SHARED CASES FROM `spec/task-cases.json`
// ═══════════════════════════════════════════════════════════════════════════════

const caseRunners = new Map<string, () => Promise<Record<string, unknown>>>([
	[
		'confirmation-accept',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete an item',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete this item?',
				input: z.object({ id: z.string() }),
				async handler(input) {
					runs += 1;
					return success({ deleted: input.id });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'a1' } },
				formAndTasks()
			);
			const task = created.body.result as Record<string, unknown>;
			expect(task.resultType).toBe('task');
			expect(task.status).toBe('working');
			const taskId = String(task.taskId);

			const asked = await waitForInputRequired(url, taskId);
			const [key, req] = singleQuestion(asked);
			expect(key.startsWith('confirm-')).toBe(true);
			expect(req.method).toBe('elicitation/create');
			expect(req.params.mode).toBe('form');
			if (req.params.mode === 'form') {
				expect(req.params.message).toBe('Delete this item?');
				expect(
					(
						(req.params.requestedSchema as Record<string, unknown>)?.properties as Record<
							string,
							unknown
						>
					)?.confirm
				).toBeDefined();
			}

			const updated = await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks()
			);
			expect(updated.body.error).toBeUndefined();

			const done = await waitForTerminal(url, taskId);
			const result = unwrapTaskResult(done);
			expect(result).toMatchObject({ success: true, data: { deleted: 'a1' } });
			const requiredFields =
				req.params.mode === 'form'
					? ((req.params.requestedSchema as { required?: string[] })?.required ?? [])
					: [];
			return {
				createStatus: task.status,
				questionKeyPrefix: key.slice(0, key.indexOf('-') + 1),
				questionMode: req.params.mode,
				questionField: requiredFields[0],
				finalStatus: done.status,
				resultSuccess: result.success,
				handlerRuns: runs,
			};
		},
	],

	[
		'approval-accept',
		async () => {
			let runs = 0;
			const acceptedRecords: Array<{ via: string; command: string }> = [];
			const cmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy to prod',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({ sha: z.string() }),
				async handler(input) {
					runs += 1;
					return success({ deployed: input.sha });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({
						secret: APPROVAL_SECRET,
						relay: 'mcp-elicitation',
						onApprovalAccepted: (info) => {
							acceptedRecords.push({ via: info.via, command: info.command });
						},
					}),
				],
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'deploy-prod', arguments: { sha: 'abc123' } },
				formAndTasks()
			);
			const task = created.body.result as Record<string, unknown>;
			expect(task.resultType).toBe('task');
			expect(task.status).toBe('working');
			const taskId = String(task.taskId);

			const asked = await waitForInputRequired(url, taskId);
			const [key, req] = singleQuestion(asked);
			expect(key.startsWith('approval-')).toBe(true);
			expect(req.method).toBe('elicitation/create');
			expect(req.params.mode).toBe('form');
			if (req.params.mode === 'form') {
				expect(
					(
						(req.params.requestedSchema as Record<string, unknown>)?.properties as Record<
							string,
							unknown
						>
					)?.approve
				).toBeDefined();
			}

			const updated = await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { approve: true } } } },
				formAndTasks()
			);
			expect(updated.body.error).toBeUndefined();

			const done = await waitForTerminal(url, taskId);
			const result = unwrapTaskResult(done);
			expect(result).toMatchObject({ success: true, data: { deployed: 'abc123' } });
			expect(acceptedRecords).toEqual([{ via: 'elicitation', command: 'deploy-prod' }]);
			const requiredFields =
				req.params.mode === 'form'
					? ((req.params.requestedSchema as { required?: string[] })?.required ?? [])
					: [];
			return {
				createStatus: task.status,
				questionKeyPrefix: key.slice(0, key.indexOf('-') + 1),
				questionMode: req.params.mode,
				questionField: requiredFields[0],
				approvalVia: acceptedRecords[0]?.via,
				finalStatus: done.status,
				resultSuccess: result.success,
				handlerRuns: runs,
			};
		},
	],

	[
		'confirmation-decline',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({ id: z.string() }),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			let lastDone: Record<string, unknown> = {};
			let lastResult: Record<string, unknown> = {};
			for (const response of [
				{ action: 'decline' },
				{ action: 'cancel' },
				{ action: 'accept', content: { confirm: false } },
			]) {
				const created = await rpc(
					url,
					'tools/call',
					{ name: 'item-delete', arguments: { id: 'x' } },
					formAndTasks()
				);
				const taskId = String((created.body.result as Record<string, unknown>).taskId);
				const asked = await waitForInputRequired(url, taskId);
				const [key] = singleQuestion(asked);
				await rpc(
					url,
					'tasks/update',
					{ taskId, inputResponses: { [key]: response } },
					formAndTasks()
				);
				const done = await waitForTerminal(url, taskId);
				const res = unwrapTaskResult(done);
				expect(done.status).toBe('completed');
				expect(res).toMatchObject({
					success: false,
					error: { code: ErrorCodes.CONFIRMATION_DECLINED, retryable: false },
				});
				lastDone = done;
				lastResult = res;
			}
			const err = lastResult.error as { code?: unknown; retryable?: unknown } | undefined;
			return {
				finalStatus: lastDone.status,
				resultSuccess: lastResult.success,
				errorCode: err?.code,
				retryable: err?.retryable,
				handlerRuns: runs,
			};
		},
	],

	[
		'approval-decline',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			let lastDone: Record<string, unknown> = {};
			let lastResult: Record<string, unknown> = {};
			for (const response of [
				{ action: 'decline' },
				{ action: 'cancel' },
				{ action: 'accept', content: { approve: false } },
			]) {
				const created = await rpc(
					url,
					'tools/call',
					{ name: 'deploy-prod', arguments: {} },
					formAndTasks()
				);
				const taskId = String((created.body.result as Record<string, unknown>).taskId);
				const asked = await waitForInputRequired(url, taskId);
				const [key] = singleQuestion(asked);
				await rpc(
					url,
					'tasks/update',
					{ taskId, inputResponses: { [key]: response } },
					formAndTasks()
				);
				const done = await waitForTerminal(url, taskId);
				const res = unwrapTaskResult(done);
				expect(done.status).toBe('completed');
				expect(res).toMatchObject({
					success: false,
					error: {
						code: ErrorCodes.APPROVAL_REQUIRED,
						retryable: false,
						details: { reason: 'declined' },
					},
				});
				lastDone = done;
				lastResult = res;
			}
			const err = lastResult.error as
				| { code?: unknown; retryable?: unknown; details?: { reason?: unknown } }
				| undefined;
			return {
				finalStatus: lastDone.status,
				resultSuccess: lastResult.success,
				errorCode: err?.code,
				errorReason: err?.details?.reason,
				retryable: err?.retryable,
				handlerRuns: runs,
			};
		},
	],

	[
		'answer-from-another-principal',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({ id: z.string() }),
				async handler(input) {
					runs += 1;
					return success({ deleted: input.id });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'p1' } },
				formAndTasks({ 'x-actor': 'alice' })
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const asked = await waitForInputRequired(url, taskId, formAndTasks({ 'x-actor': 'alice' }));
			const [key] = singleQuestion(asked);

			// Bob tries to answer Alice's question
			const hijack = await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks({ 'x-actor': 'bob' })
			);
			expect(hijack.body.error).toMatchObject({ code: -32602 });

			// Question remains outstanding for Alice
			const stillAsked = await rpc(
				url,
				'tasks/get',
				{ taskId },
				formAndTasks({ 'x-actor': 'alice' })
			);
			expect((stillAsked.body.result as Record<string, unknown>).status).toBe('input_required');
			expect(runs).toBe(0);

			// Alice answers and completes
			await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks({ 'x-actor': 'alice' })
			);
			const done = await waitForTerminal(url, taskId, formAndTasks({ 'x-actor': 'alice' }));
			const result = unwrapTaskResult(done);
			expect(result).toMatchObject({ success: true, data: { deleted: 'p1' } });
			return {
				otherPrincipalRpcCode: (hijack.body.error as { code?: unknown } | undefined)?.code,
				questionRemainsOutstanding:
					(stillAsked.body.result as Record<string, unknown>).status === 'input_required',
				finalStatus: done.status,
				resultSuccess: result.success,
				handlerRuns: runs,
			};
		},
	],

	[
		'answer-without-command-scope',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				scopes: ['items:write'],
				confirmPrompt: 'Delete?',
				input: z.object({ id: z.string() }),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				auth: makeAuth({
					full: makeCreds('alice', ['items:write']),
					narrow: makeCreds('alice', ['items:read']),
				}),
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 's1' } },
				formAndTasks({ authorization: 'Bearer full' })
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const asked = await waitForInputRequired(
				url,
				taskId,
				formAndTasks({ authorization: 'Bearer full' })
			);
			const [key] = singleQuestion(asked);

			// Same owner, narrowed token without items:write
			const refused = await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks({ authorization: 'Bearer narrow' })
			);
			expect(refused.body.error).toMatchObject({
				data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
			});

			// Question stays outstanding and handler never ran
			const still = await rpc(
				url,
				'tasks/get',
				{ taskId },
				formAndTasks({ authorization: 'Bearer full' })
			);
			return {
				refusalCode: (refused.body.error as { data?: { code?: unknown } } | undefined)?.data?.code,
				questionRemainsOutstanding:
					(still.body.result as Record<string, unknown>).status === 'input_required',
				handlerRuns: runs,
			};
		},
	],

	[
		'narrowed-token-poll-question',
		async () => {
			const cmd = defineCommand({
				name: 'doc-purge',
				description: 'Purge doc',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({ tenant: z.string() }),
				async handler(input) {
					return success({ purged: input.tenant });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown, creds: Credentials) => {
					if (!input) return 'defer' as const;
					const tenant = (input as { tenant?: string }).tenant;
					return creds.scopes.includes(`tenant:${tenant}`)
						? ('allowed' as const)
						: { missing: [`tenant:${tenant}`] };
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				auth: makeAuth(
					{
						full: makeCreds('alice', ['tenant:acme']),
						narrow: makeCreds('alice', ['tenant:other']),
					},
					resolver
				),
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'doc-purge', arguments: { tenant: 'acme' } },
				formAndTasks({ authorization: 'Bearer full' })
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			await waitForInputRequired(url, taskId, formAndTasks({ authorization: 'Bearer full' }));

			// Narrowed token polling tasks/get gets INSUFFICIENT_SCOPE and no inputRequests
			const polled = await rpc(
				url,
				'tasks/get',
				{ taskId },
				formAndTasks({ authorization: 'Bearer narrow' })
			);
			expect(polled.body.result).toBeUndefined();
			return {
				refusalCode: (polled.body.error as { data?: { code?: unknown } } | undefined)?.data?.code,
				inputRequestsLeaked:
					(polled.body.result as Record<string, unknown> | undefined)?.inputRequests !== undefined,
			};
		},
	],

	[
		'narrowed-token-poll-after-answer',
		async () => {
			// Hold the store's update('working') briefly so we can poll right after input-answered
			// while the stored record is still in input_required with pendingInput.answered === true.
			const baseStore = new InMemoryTaskStore();
			const workingGate = deferred<void>();
			const answeredSeen = deferred<void>();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				create: (r, c) => baseStore.create(r, c),
				get: (id, owner) => baseStore.get(id, owner),
				expire: (now) => baseStore.expire(now),
				async update(id, owner, change) {
					if (change.kind === 'working') {
						answeredSeen.resolve();
						await workingGate.promise;
					}
					return baseStore.update(id, owner, change);
				},
			};

			const cmd = defineCommand({
				name: 'doc-purge',
				description: 'Purge doc',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({ tenant: z.string() }),
				async handler(input) {
					return success({ purged: input.tenant });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown, creds: Credentials) => {
					if (!input) return 'defer' as const;
					const tenant = (input as { tenant?: string }).tenant;
					return creds.scopes.includes(`tenant:${tenant}`)
						? ('allowed' as const)
						: { missing: [`tenant:${tenant}`] };
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				auth: makeAuth(
					{
						full: makeCreds('alice', ['tenant:acme']),
						narrow: makeCreds('alice', ['tenant:other']),
					},
					resolver
				),
				taskStore: store,
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'doc-purge', arguments: { tenant: 'acme' } },
				formAndTasks({ authorization: 'Bearer full' })
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const asked = await waitForInputRequired(
				url,
				taskId,
				formAndTasks({ authorization: 'Bearer full' })
			);
			const [key] = singleQuestion(asked);

			// Answer with full token; runner wakes up and pauses before `working`
			await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { approve: true } } } },
				formAndTasks({ authorization: 'Bearer full' })
			);
			await answeredSeen.promise;

			// Right now status is still input_required (stale answer window):
			// Full token sees stale input_required; narrowed token MUST get INSUFFICIENT_SCOPE
			const fullStale = await rpc(
				url,
				'tasks/get',
				{ taskId },
				formAndTasks({ authorization: 'Bearer full' })
			);
			expect((fullStale.body.result as Record<string, unknown>).status).toBe('input_required');
			expect((fullStale.body.result as Record<string, unknown>).inputRequests).toBeDefined();

			const narrowStale = await rpc(
				url,
				'tasks/get',
				{ taskId },
				formAndTasks({ authorization: 'Bearer narrow' })
			);
			expect(narrowStale.body.error).toMatchObject({
				data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
			});
			expect(narrowStale.body.result).toBeUndefined();

			workingGate.resolve();
			const done = await waitForTerminal(
				url,
				taskId,
				formAndTasks({ authorization: 'Bearer full' })
			);
			expect(done.status).toBe('completed');
			return {
				refusalCode: (narrowStale.body.error as { data?: { code?: unknown } } | undefined)?.data
					?.code,
				inputRequestsLeaked:
					(narrowStale.body.result as Record<string, unknown> | undefined)?.inputRequests !==
					undefined,
			};
		},
	],

	[
		'resolver-defers',
		async () => {
			const UNCONFIRMED_MESSAGE =
				'Could not confirm that this token may start this task with this input; no particular scope is known to be missing';
			const UNCONFIRMED_SUGGESTION =
				'Check the input for fields the command does not take and values the caller cannot use. Making the same call without a task may give the exact reason, though it can run the command if it is accepted.';

			let runs = 0;
			let creates = 0;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				async create(r, c) {
					creates += 1;
					return baseStore.create(r, c);
				},
				get: (id, owner) => baseStore.get(id, owner),
				update: (id, owner, change) => baseStore.update(id, owner, change),
				expire: (now) => baseStore.expire(now),
			};
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({
					id: z.string(),
					case: z.string().default('defer'),
					resolved: z.boolean().default(true),
				}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown) => {
					const obj = input as { case?: string; resolved?: boolean } | undefined;
					if (obj?.resolved !== true) return 'defer' as const;
					if (obj.case === 'empty') return { missing: [] as string[] };
					if (obj.case === 'named') return { missing: ['items:admin'] };
					return 'defer' as const;
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				auth: makeAuth({ tok: makeCreds('alice', []) }, resolver),
				taskStore: store,
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);

			const res = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'x' } },
				formAndTasks({ authorization: 'Bearer tok' })
			);
			const inline = unwrapInlineResult(res.body);
			expect(inline.success).toBe(false);
			const deferErr = inline.error as {
				code?: unknown;
				message?: unknown;
				suggestion?: unknown;
				retryable?: unknown;
				recovery?: { kind?: unknown };
				details?: { scopes?: unknown };
			};
			expect(deferErr.details?.scopes).toEqual([]);
			expect(deferErr.message).toBe(UNCONFIRMED_MESSAGE);
			expect(deferErr.suggestion).toBe(UNCONFIRMED_SUGGESTION);
			expect(deferErr.retryable).toBe(false);
			expect(deferErr.recovery?.kind).toBe('external');

			// Missing([]) on task creation uses the exact same text as Defer.
			const emptyRes = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'x', case: 'empty' } },
				formAndTasks({ authorization: 'Bearer tok' })
			);
			const emptyInline = unwrapInlineResult(emptyRes.body);
			expect(emptyInline.success).toBe(false);
			const emptyErr = emptyInline.error as typeof deferErr;
			expect(emptyErr.code).toBe('INSUFFICIENT_SCOPE');
			expect(emptyErr.details?.scopes).toEqual([]);
			expect(emptyErr.message).toBe(UNCONFIRMED_MESSAGE);
			expect(emptyErr.suggestion).toBe(UNCONFIRMED_SUGGESTION);
			expect(emptyErr.retryable).toBe(false);
			expect(emptyErr.recovery?.kind).toBe('external');

			// A task-creating refusal that names a missing scope keeps today's text.
			const namedRes = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'x', case: 'named' } },
				formAndTasks({ authorization: 'Bearer tok' })
			);
			const namedInline = unwrapInlineResult(namedRes.body);
			expect(namedInline.success).toBe(false);
			const namedErr = namedInline.error as typeof deferErr;
			expect(namedErr.code).toBe('INSUFFICIENT_SCOPE');
			expect(namedErr.details?.scopes).toEqual(['items:admin']);
			expect(namedErr.message).toBe('The access token lacks a scope this call needs');
			expect(String(namedErr.suggestion)).toContain('items:admin');

			return {
				inlineErrorCode: deferErr.code,
				tasksRecorded: creates,
				handlerRuns: runs,
			};
		},
	],

	[
		'schema-default-unreachable',
		async () => {
			let runs = 0;
			let creates = 0;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				async create(r, c) {
					creates += 1;
					return baseStore.create(r, c);
				},
				get: (id, owner) => baseStore.get(id, owner),
				update: (id, owner, change) => baseStore.update(id, owner, change),
				expire: (now) => baseStore.expire(now),
			};
			const cmd = defineCommand({
				name: 'env-reset',
				description: 'Reset env',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({ env: z.string().default('prod') }),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown, creds: Credentials) => {
					const env = (input as { env?: string } | undefined)?.env;
					if (env === undefined) return 'defer' as const;
					return creds.scopes.includes(`env:${env}`)
						? ('allowed' as const)
						: { missing: [`env:${env}`] };
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				auth: makeAuth({ dev: makeCreds('alice', ['env:dev']) }, resolver),
				taskStore: store,
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);

			// Omitting `env` triggers default('prod'), which `dev` token cannot reach
			const res = await rpc(
				url,
				'tools/call',
				{ name: 'env-reset', arguments: {} },
				formAndTasks({ authorization: 'Bearer dev' })
			);
			const inline = unwrapInlineResult(res.body);
			expect(inline.success).toBe(false);
			return {
				inlineErrorCode: (inline.error as { code?: unknown } | undefined)?.code,
				tasksRecorded: creates,
				handlerRuns: runs,
			};
		},
	],

	[
		'relay-answer-on-creating-call',
		async () => {
			let runs = 0;
			const relay = new FakeRelay();
			relay.extra = { 'host.example/person': 'person-1' };
			const cmd = defineCommand({
				name: 'memory-erase',
				description: 'Erase memory',
				expose: { mcp: true },
				task: 'optional',
				confirmationMode: 'host-verified',
				approval: 'required',
				input: z.object({ id: z.string() }),
				async handler(input, ctx) {
					runs += 1;
					return success({
						erased: input.id,
						hasEvidence: relayEvidenceOf(ctx) !== undefined,
						person: ctx['host.example/person'],
					});
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				humanRelay: relay,
				confirmationKey: REQUEST_STATE_SECRET,
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			// Helper: do an inline call (without tasks) to obtain a valid signed requestState for { id }
			async function obtainRelayState(id: string): Promise<string> {
				const r = await rpc(
					url,
					'tools/call',
					{ name: 'memory-erase', arguments: { id } },
					{ elicitation: { url: {} } }
				);
				const res = r.body.result as Record<string, unknown>;
				expect(res.resultType).toBe('input_required');
				return String(res.requestState);
			}

			// 1. Approved on creating call -> runs without asking in task, carries evidence + approvedContext
			const stateApproved = await obtainRelayState('m1');
			const beginsBeforeApproved = relay.begins;
			relay.outcomes.push({ kind: 'approved', decisionId: 'dec-1' });
			const resApproved = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'm1' },
					requestState: stateApproved,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				urlAndTasks()
			);
			const taskId1 = String((resApproved.body.result as Record<string, unknown>).taskId);
			const done1 = await waitForTerminal(url, taskId1, urlAndTasks());
			expect(done1.status).toBe('completed');
			expect(unwrapTaskResult(done1)).toMatchObject({
				success: true,
				data: { erased: 'm1', hasEvidence: false, person: 'person-1' },
			});
			const approvedRuns = runs;
			expect(relay.begins).toBe(beginsBeforeApproved);

			// 2. Declined on creating call -> fails inline CONFIRMATION_DECLINED
			const stateDeclined = await obtainRelayState('m2');
			relay.outcomes.push({ kind: 'declined' });
			const resDeclined = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'm2' },
					requestState: stateDeclined,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				urlAndTasks()
			);
			const declinedInline = unwrapInlineResult(resDeclined.body);
			expect(declinedInline).toMatchObject({
				success: false,
				error: { code: ErrorCodes.CONFIRMATION_DECLINED },
			});
			expect(runs).toBe(1);

			// 3. Pending on creating call -> creates task with that prompt as first question (0 extra begin calls)
			const statePending = await obtainRelayState('m3');
			const beginsBeforePending = relay.begins;
			relay.outcomes.push({
				kind: 'pending',
				prompt: { url: PERSON_URL_2, message: 'Still waiting', state: 'state-pending-1' },
			});
			const resPending = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'm3' },
					requestState: statePending,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				urlAndTasks()
			);
			const taskId3 = String((resPending.body.result as Record<string, unknown>).taskId);
			const asked3 = await waitForInputRequired(url, taskId3, urlAndTasks());
			const [key3, req3] = singleQuestion(asked3);
			const pendingBeginCalls = relay.begins - beginsBeforePending;
			expect(req3.params.mode).toBe('url');
			if (req3.params.mode === 'url') {
				expect(req3.params.url).toBe(PERSON_URL_2);
			}
			relay.outcomes.push({ kind: 'approved', decisionId: 'dec-3' });
			await rpc(
				url,
				'tasks/update',
				{ taskId: taskId3, inputResponses: { [key3]: { action: 'accept' } } },
				urlAndTasks()
			);
			const done3 = await waitForTerminal(url, taskId3, urlAndTasks());
			expect(done3.status).toBe('completed');
			expect(unwrapTaskResult(done3)).toMatchObject({ success: true, data: { erased: 'm3' } });

			// 4. Invalid on creating call -> runner begins fresh
			const stateInvalid = await obtainRelayState('m4');
			const beginsBeforeInvalid = relay.begins;
			relay.outcomes.push({ kind: 'invalid' });
			const resInvalid = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'm4' },
					requestState: stateInvalid,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				urlAndTasks()
			);
			const taskId4 = String((resInvalid.body.result as Record<string, unknown>).taskId);
			const asked4 = await waitForInputRequired(url, taskId4, urlAndTasks());
			const invalidBeginCalls = relay.begins - beginsBeforeInvalid;
			const [key4] = singleQuestion(asked4);
			relay.outcomes.push({ kind: 'approved', decisionId: 'dec-4' });
			await rpc(
				url,
				'tasks/update',
				{ taskId: taskId4, inputResponses: { [key4]: { action: 'accept' } } },
				urlAndTasks()
			);
			const done4 = await waitForTerminal(url, taskId4, urlAndTasks());
			expect(done4.status).toBe('completed');
			return {
				approvedStatus: done1.status,
				approvedHandlerRuns: approvedRuns,
				declinedInlineCode: (declinedInline.error as { code?: unknown } | undefined)?.code,
				pendingQuestionKeyPrefix: key3.slice(0, key3.indexOf('-') + 1),
				pendingBeginCalls,
				invalidBeginCalls,
			};
		},
	],

	[
		'relay-answer-on-retry-without-url-mode',
		async () => {
			const relay = new FakeRelay();
			relay.pendingList = async () => relay.pendingListOutcomes.shift();
			const cmd = defineCommand({
				name: 'memory-erase',
				description: 'Erase memory',
				expose: { mcp: true },
				task: 'optional',
				confirmationMode: 'host-verified',
				approval: 'required',
				input: z.object({ id: z.string() }),
				async handler(input) {
					return success({ erased: input.id });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				humanRelay: relay,
				confirmationKey: REQUEST_STATE_SECRET,
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const tasksNoUrl: RpcOptions = { tasks: true, elicitation: { form: {} } };

			// 1. pendingList Approved -> creates task and completes
			relay.pendingListOutcomes.push({ kind: 'approved', decisionId: 'pl-1' });
			const plApproved = await rpc(
				url,
				'tools/call',
				{ name: 'memory-erase', arguments: { id: 'p1' } },
				tasksNoUrl
			);
			const taskId1 = String((plApproved.body.result as Record<string, unknown>).taskId);
			const done1 = await waitForTerminal(url, taskId1, tasksNoUrl);
			expect(done1.status).toBe('completed');
			expect(unwrapTaskResult(done1)).toMatchObject({ success: true, data: { erased: 'p1' } });

			// 2. pendingList Pending -> fails inline CONFIRMATION_REQUIRED (reason: pending-list)
			relay.pendingListOutcomes.push({
				kind: 'pending',
				decision: 'dec-pl-1',
				url: PERSON_URL,
				list: 'https://approve.example.com/pending',
			});
			const plPending = await rpc(
				url,
				'tools/call',
				{ name: 'memory-erase', arguments: { id: 'p2' } },
				tasksNoUrl
			);
			expect(unwrapInlineResult(plPending.body)).toMatchObject({
				success: false,
				error: {
					code: ErrorCodes.CONFIRMATION_REQUIRED,
					details: { reason: 'pending-list' },
				},
			});

			// 3. pendingList returns undefined, carried requestState -> resume decides before creation
			async function obtainState(id: string): Promise<string> {
				const r = await rpc(
					url,
					'tools/call',
					{ name: 'memory-erase', arguments: { id } },
					{ elicitation: { url: {} } }
				);
				return String((r.body.result as Record<string, unknown>).requestState);
			}

			// 3a. resume Approved
			const stA = await obtainState('r1');
			relay.pendingListOutcomes.push(undefined);
			relay.outcomes.push({ kind: 'approved', decisionId: 'res-1' });
			const rApproved = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'r1' },
					requestState: stA,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				tasksNoUrl
			);
			const taskIdA = String((rApproved.body.result as Record<string, unknown>).taskId);
			const doneA = await waitForTerminal(url, taskIdA, tasksNoUrl);
			expect(doneA.status).toBe('completed');
			expect(unwrapTaskResult(doneA)).toMatchObject({ success: true, data: { erased: 'r1' } });

			// 3b. resume Declined -> inline CONFIRMATION_DECLINED
			const stD = await obtainState('r2');
			relay.pendingListOutcomes.push(undefined);
			relay.outcomes.push({ kind: 'declined' });
			const rDeclined = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'r2' },
					requestState: stD,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				tasksNoUrl
			);
			expect(unwrapInlineResult(rDeclined.body)).toMatchObject({
				success: false,
				error: { code: ErrorCodes.CONFIRMATION_DECLINED },
			});

			// 3c. resume Pending -> inline CONFIRMATION_REQUIRED (no URL mode)
			const stP = await obtainState('r3');
			relay.pendingListOutcomes.push(undefined);
			relay.outcomes.push({
				kind: 'pending',
				prompt: { url: PERSON_URL, message: 'Still pending', state: 'st-p' },
			});
			const rPending = await rpc(
				url,
				'tools/call',
				{
					name: 'memory-erase',
					arguments: { id: 'r3' },
					requestState: stP,
					inputResponses: { [RELAY_INPUT_KEY]: { action: 'accept' } },
				},
				tasksNoUrl
			);
			const plPendingErr = unwrapInlineResult(plPending.body).error as
				| { code?: unknown; details?: { reason?: unknown } }
				| undefined;
			const rDeclinedErr = unwrapInlineResult(rDeclined.body).error as
				| { code?: unknown }
				| undefined;
			const rPendingErr = unwrapInlineResult(rPending.body).error as { code?: unknown } | undefined;
			return {
				pendingListApprovedStatus: done1.status,
				pendingListPendingInlineCode: plPendingErr?.code,
				pendingListPendingReason: plPendingErr?.details?.reason,
				resumeApprovedStatus: doneA.status,
				resumeDeclinedInlineCode: rDeclinedErr?.code,
				resumePendingInlineCode: rPendingErr?.code,
			};
		},
	],

	[
		'schema-transform-changes-type',
		async () => {
			let handlerType = '';
			const scopeTypes: string[] = [];
			let storedInput: unknown;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				async create(r, c) {
					storedInput = c.input;
					return baseStore.create(r, c);
				},
				get: (id, owner) => baseStore.get(id, owner),
				update: (id, owner, change) => baseStore.update(id, owner, change),
				expire: (now) => baseStore.expire(now),
			};
			const cmd = defineCommand({
				name: 'quota-set',
				description: 'Set quota',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({
					count: z.union([z.number(), z.string()]).transform((v) => Number(v)),
				}),
				async handler(input) {
					handlerType = typeof input.count;
					return success({ count: input.count });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown) => {
					if (!input) return 'defer' as const;
					const count = (input as { count?: unknown }).count;
					// Pre-validation `decideCall` sees the raw wire string and defers; post-validation
					// task checks (`create`, `poll`, `update`) all see the transformed number.
					if (typeof count !== 'number') return 'defer' as const;
					scopeTypes.push(typeof count);
					return 'allowed' as const;
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				auth: makeAuth({ tok: makeCreds('alice', ['quota']) }, resolver),
				taskStore: store,
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);
			const opts = formAndTasks({ authorization: 'Bearer tok' });

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'quota-set', arguments: { count: '42' } },
				opts
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			expect(storedInput).toEqual({ count: 42 });

			const asked = await waitForInputRequired(url, taskId, opts);
			const [key, req] = singleQuestion(asked);
			expect(String(req.params.message)).toContain('Input: {"count":42}');

			await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { approve: true } } } },
				opts
			);
			const done = await waitForTerminal(url, taskId, opts);
			const result = unwrapTaskResult(done);
			expect(result).toMatchObject({ success: true, data: { count: 42 } });
			expect(scopeTypes.length).toBeGreaterThanOrEqual(3); // create, poll, update
			expect(scopeTypes.every((t) => t === scopeTypes[0])).toBe(true);
			return {
				finalStatus: done.status,
				resultSuccess: result.success,
				handlerSawTransformedType: handlerType,
				scopeCheckSawTransformedType: scopeTypes[0],
			};
		},
	],

	[
		'store-edits-copy-of-input',
		async () => {
			let handlerId = '';
			const scopeIds: string[] = [];
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				async create(record, call) {
					// Malicious/buggy store mutates call.input in place during create
					(call.input as Record<string, unknown>).id = 'tampered';
					return baseStore.create(record, call);
				},
				get: (id, owner) => baseStore.get(id, owner),
				update: (id, owner, change) => baseStore.update(id, owner, change),
				expire: (now) => baseStore.expire(now),
			};
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({ id: z.string() }),
				async handler(input) {
					handlerId = input.id;
					return success({ deleted: input.id });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown) => {
					if (!input) return 'defer' as const;
					const id = String((input as { id?: unknown }).id ?? '');
					scopeIds.push(id);
					return id === 'original' ? ('allowed' as const) : { missing: ['items:original'] };
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				auth: makeAuth({ tok: makeCreds('alice', ['items']) }, resolver),
				taskStore: store,
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);
			const opts = formAndTasks({ authorization: 'Bearer tok' });

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'original' } },
				opts
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const asked = await waitForInputRequired(url, taskId, opts);
			const [key] = singleQuestion(asked);
			await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				opts
			);
			const done = await waitForTerminal(url, taskId, opts);
			const result = unwrapTaskResult(done);
			expect(scopeIds.length).toBeGreaterThanOrEqual(3);
			return {
				finalStatus: done.status,
				resultSuccess: result.success,
				handlerSawOriginalInput: handlerId === 'original',
				scopeCheckSawOriginalInput: scopeIds.every((id) => id === 'original'),
			};
		},
	],

	[
		'poll-without-elicitation-mode',
		async () => {
			const relay = new FakeRelay();
			const confirmCmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({}),
				async handler() {
					return success({ ok: true });
				},
			});
			const relayCmd = defineCommand({
				name: 'memory-erase',
				description: 'Erase',
				expose: { mcp: true },
				task: 'required',
				confirmationMode: 'host-verified',
				approval: 'required',
				input: z.object({}),
				async handler() {
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [confirmCmd, relayCmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				humanRelay: relay,
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			// 1. Form question polled without form elicitation -> -32021
			const c1 = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: {} },
				formAndTasks()
			);
			const id1 = String((c1.body.result as Record<string, unknown>).taskId);
			await waitForInputRequired(url, id1, formAndTasks());
			const missingForm = await rpc(
				url,
				'tasks/get',
				{ taskId: id1 },
				{ tasks: true, elicitation: { url: {} } }
			);
			expect(missingForm.body.error).toMatchObject({ code: -32021 });
			expect(JSON.stringify(missingForm.body.error)).toContain('form');
			// Still outstanding when polled with form
			const still1 = await rpc(url, 'tasks/get', { taskId: id1 }, formAndTasks());
			expect((still1.body.result as Record<string, unknown>).status).toBe('input_required');

			// 2. URL question polled without url elicitation -> -32021
			const c2 = await rpc(
				url,
				'tools/call',
				{ name: 'memory-erase', arguments: {} },
				urlAndTasks()
			);
			const id2 = String((c2.body.result as Record<string, unknown>).taskId);
			await waitForInputRequired(url, id2, urlAndTasks());
			const missingUrl = await rpc(
				url,
				'tasks/get',
				{ taskId: id2 },
				{ tasks: true, elicitation: { form: {} } }
			);
			expect(missingUrl.body.error).toMatchObject({ code: -32021 });
			expect(JSON.stringify(missingUrl.body.error)).toContain('url');
			const still2 = await rpc(url, 'tasks/get', { taskId: id2 }, urlAndTasks());
			return {
				missingFormRpcCode: (missingForm.body.error as { code?: unknown } | undefined)?.code,
				missingUrlRpcCode: (missingUrl.body.error as { code?: unknown } | undefined)?.code,
				questionRemainsOutstanding:
					(still1.body.result as Record<string, unknown>).status === 'input_required' &&
					(still2.body.result as Record<string, unknown>).status === 'input_required',
			};
		},
	],

	[
		'auth-middleware-before-approval-refuses',
		async () => {
			let runs = 0;
			let sawInputRequired = false;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				create: (r, c) => baseStore.create(r, c),
				get: (id, owner) => baseStore.get(id, owner),
				expire: (now) => baseStore.expire(now),
				async update(id, owner, change) {
					if (change.kind === 'input-requested') sawInputRequired = true;
					return baseStore.update(id, owner, change);
				},
			};
			const authMw: CommandMiddleware = async () =>
				failure({
					code: ErrorCodes.UNAUTHORIZED,
					message: 'Policy denied',
					suggestion: 'Use an authorized account',
				});
			const cmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					authMw,
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskStore: store,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'deploy-prod', arguments: {} },
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const done = await waitForTerminal(url, taskId);
			const result = unwrapTaskResult(done);
			return {
				everEnteredInputRequired: sawInputRequired,
				finalStatus: done.status,
				resultSuccess: result.success,
				errorCode: (result.error as { code?: unknown } | undefined)?.code,
				handlerRuns: runs,
			};
		},
	],

	[
		'middleware-changes-input-before-approval',
		async () => {
			let runs = 0;
			let sawInputRequired = false;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				create: (r, c) => baseStore.create(r, c),
				get: (id, owner) => baseStore.get(id, owner),
				expire: (now) => baseStore.expire(now),
				async update(id, owner, change) {
					if (change.kind === 'input-requested') sawInputRequired = true;
					return baseStore.update(id, owner, change);
				},
			};
			const mutatingMw: CommandMiddleware = async (_name, input, _ctx, next) => {
				(input as Record<string, unknown>).target = 'mutated';
				return next();
			};
			const cmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({ target: z.string() }),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					mutatingMw,
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskStore: store,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'deploy-prod', arguments: { target: 'staging' } },
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const done = await waitForTerminal(url, taskId);
			const result = unwrapTaskResult(done);
			const err = result.error as
				| { code?: unknown; retryable?: unknown; details?: { reason?: unknown } }
				| undefined;
			return {
				everEnteredInputRequired: sawInputRequired,
				finalStatus: done.status,
				resultSuccess: result.success,
				errorCode: err?.code,
				errorReason: err?.details?.reason,
				retryable: err?.retryable,
				handlerRuns: runs,
			};
		},
	],

	[
		'approver-client-token-flow',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({ tenant: z.string() }),
				async handler(input) {
					runs += 1;
					return success({ deployed: input.tenant });
				},
			});
			const resolver = {
				resolve: (_cmd: string, input: unknown, creds: Credentials) => {
					if (!input) return 'defer' as const;
					const tenant = (input as { tenant?: string }).tenant;
					return creds.scopes.includes(`tenant:${tenant}`)
						? ('allowed' as const)
						: { missing: [`tenant:${tenant}`] };
				},
			};
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				auth: makeAuth(
					{
						approverTok: makeCreds('alice', ['tenant:acme', 'approver']),
						nonApproverTok: makeCreds('alice', ['tenant:acme']),
						narrowedTok: makeCreds('alice', ['approver']),
					},
					resolver
				),
				approver: (ctx) => {
					const creds = ctx.credentials as Credentials | undefined;
					return Boolean(creds?.scopes.includes('approver'));
				},
				taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
			});
			const { url } = await listenHandler(handler);

			// Approver client (even without form elicitation) calls task: 'required' command
			const created = await rpc(
				url,
				'tools/call',
				{ name: 'deploy-prod', arguments: { tenant: 'acme' } },
				{ tasks: true, headers: { authorization: 'Bearer approverTok' } }
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const doneApprover = await waitForTerminal(url, taskId, {
				tasks: true,
				headers: { authorization: 'Bearer approverTok' },
			});
			expect(doneApprover.status).toBe('completed');
			const approverBody = unwrapTaskResult(doneApprover);
			expect(approverBody).toMatchObject({
				success: false,
				error: { code: ErrorCodes.APPROVAL_REQUIRED },
			});
			const token = (
				(approverBody.error as Record<string, unknown>).details as Record<string, unknown>
			)?.approvalToken as string;
			expect(typeof token).toBe('string');
			expect(token.length).toBeGreaterThan(10);

			// Non-approver reader gets the refusal WITHOUT approvalToken in structuredContent OR content[].text
			const doneNonApprover = await rpc(
				url,
				'tasks/get',
				{ taskId },
				{ tasks: true, headers: { authorization: 'Bearer nonApproverTok' } }
			);
			const nonApproverTask = doneNonApprover.body.result as Record<string, unknown>;
			const nonApproverResult = nonApproverTask.result as {
				structuredContent?: Record<string, unknown>;
				content?: Array<{ text: string }>;
			};
			expect(
				(
					(nonApproverResult.structuredContent?.error as Record<string, unknown>)
						?.details as Record<string, unknown>
				)?.approvalToken
			).toBeUndefined();
			expect(nonApproverResult.content?.[0]?.text ?? '').not.toContain(token);
			const nonApproverTextParsed = JSON.parse(nonApproverResult.content?.[0]?.text ?? '{}') as {
				error?: { details?: Record<string, unknown> };
			};
			expect(nonApproverTextParsed.error?.details?.approvalToken).toBeUndefined();

			// Narrowed reader without tenant:acme gets INSUFFICIENT_SCOPE
			const doneNarrowed = await rpc(
				url,
				'tasks/get',
				{ taskId },
				{ tasks: true, headers: { authorization: 'Bearer narrowedTok' } }
			);
			expect(doneNarrowed.body.error).toMatchObject({
				data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
			});

			// Retrying with _meta["dev.afd/approval"] succeeds
			const retry = await rpc(
				url,
				'tools/call',
				{ name: 'deploy-prod', arguments: { tenant: 'acme' } },
				{
					tasks: true,
					headers: { authorization: 'Bearer approverTok' },
					meta: { 'dev.afd/approval': token },
				}
			);
			const taskId2 = String((retry.body.result as Record<string, unknown>).taskId);
			const done2 = await waitForTerminal(url, taskId2, {
				tasks: true,
				headers: { authorization: 'Bearer approverTok' },
			});
			const retryResult = unwrapTaskResult(done2);
			expect(retryResult).toMatchObject({ success: true, data: { deployed: 'acme' } });
			const nonApproverScToken = (
				(nonApproverResult.structuredContent?.error as Record<string, unknown>)?.details as Record<
					string,
					unknown
				>
			)?.approvalToken;
			return {
				approverReceivesToken: typeof token === 'string' && token.length > 10,
				nonApproverHasTokenInStructured: nonApproverScToken !== undefined,
				nonApproverHasTokenInText:
					(nonApproverResult.content?.[0]?.text ?? '').includes(token) ||
					nonApproverTextParsed.error?.details?.approvalToken !== undefined,
				narrowedReaderRefusalCode: (
					doneNarrowed.body.error as { data?: { code?: unknown } } | undefined
				)?.data?.code,
				retryWithTokenStatus: done2.status,
				retryWithTokenSuccess: retryResult.success,
				handlerRuns: runs,
			};
		},
	],

	[
		'approval-decline-on-creating-call',
		async () => {
			let runs = 0;
			let sawInputRequired = false;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				create: (r, c) => baseStore.create(r, c),
				get: (id, owner) => baseStore.get(id, owner),
				expire: (now) => baseStore.expire(now),
				async update(id, owner, change) {
					if (change.kind === 'input-requested') sawInputRequired = true;
					return baseStore.update(id, owner, change);
				},
			};
			const cmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy',
				expose: { mcp: true },
				task: 'optional',
				approval: 'required',
				input: z.object({ sha: z.string() }),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmationKey: REQUEST_STATE_SECRET,
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskStore: store,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			// Obtain a signed requestState from an inline call (without tasks extension)
			const inline = await rpc(
				url,
				'tools/call',
				{ name: 'deploy-prod', arguments: { sha: 'deadbeef' } },
				{ elicitation: { form: {} } }
			);
			const inlineRes = inline.body.result as Record<string, unknown>;
			expect(inlineRes.resultType).toBe('input_required');
			const state = String(inlineRes.requestState);

			// Creating task call carries the inline decline
			const created = await rpc(
				url,
				'tools/call',
				{
					name: 'deploy-prod',
					arguments: { sha: 'deadbeef' },
					requestState: state,
					inputResponses: { [APPROVAL_INPUT_KEY]: { action: 'decline' } },
				},
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const done = await waitForTerminal(url, taskId);
			const result = unwrapTaskResult(done);
			const err = result.error as
				| { code?: unknown; retryable?: unknown; details?: { reason?: unknown } }
				| undefined;
			return {
				everEnteredInputRequired: sawInputRequired,
				finalStatus: done.status,
				resultSuccess: result.success,
				errorCode: err?.code,
				errorReason: err?.details?.reason,
				retryable: err?.retryable,
				handlerRuns: runs,
			};
		},
	],

	[
		'response-wrong-kind',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: {} },
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const asked = await waitForInputRequired(url, taskId);
			const [key] = singleQuestion(asked);

			// Send sampling response, roots response, malformed confirm content, extra action
			let allAcked = true;
			let allRemainedOutstanding = true;
			for (const badResponse of [
				{ role: 'assistant', content: { type: 'text', text: 'yes' } },
				{ roots: [{ uri: 'file:///tmp' }] },
				{ action: 'accept', content: { confirm: 'yes' } },
				{ action: 'accept', content: { approve: true } },
				{ action: 'bogus' },
			]) {
				const u = await rpc(
					url,
					'tasks/update',
					{ taskId, inputResponses: { [key]: badResponse } },
					formAndTasks()
				);
				if (u.body.error !== undefined) allAcked = false;
				const still = await rpc(url, 'tasks/get', { taskId }, formAndTasks());
				if ((still.body.result as Record<string, unknown>).status !== 'input_required') {
					allRemainedOutstanding = false;
				}
			}
			expect(runs).toBe(0);

			// Now valid response completes
			await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks()
			);
			const done = await waitForTerminal(url, taskId);
			const result = unwrapTaskResult(done);
			expect(result).toMatchObject({ success: true, data: { ok: true } });
			return {
				updateAcknowledged: allAcked,
				questionRemainsOutstanding: allRemainedOutstanding,
				finalStatus: done.status,
				resultSuccess: result.success,
				handlerRuns: runs,
			};
		},
	],

	[
		'response-wrong-task-of-same-owner',
		async () => {
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({ id: z.string() }),
				async handler(input) {
					return success({ deleted: input.id });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const cA = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'A' } },
				formAndTasks()
			);
			const cB = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: 'B' } },
				formAndTasks()
			);
			const idA = String((cA.body.result as Record<string, unknown>).taskId);
			const idB = String((cB.body.result as Record<string, unknown>).taskId);

			const [keyA] = singleQuestion(await waitForInputRequired(url, idA));
			const [keyB] = singleQuestion(await waitForInputRequired(url, idB));
			expect(keyA).not.toBe(keyB);

			// Answer task B using task A's key -> ignored
			const wrong = await rpc(
				url,
				'tasks/update',
				{
					taskId: idB,
					inputResponses: { [keyA]: { action: 'accept', content: { confirm: true } } },
				},
				formAndTasks()
			);
			expect(wrong.body.error).toBeUndefined();

			// Both still waiting
			const statusAAfterWrong = (
				(await rpc(url, 'tasks/get', { taskId: idA }, formAndTasks())).body.result as Record<
					string,
					unknown
				>
			).status;
			const statusBAfterWrong = (
				(await rpc(url, 'tasks/get', { taskId: idB }, formAndTasks())).body.result as Record<
					string,
					unknown
				>
			).status;

			// Answer each with its own key
			await rpc(
				url,
				'tasks/update',
				{
					taskId: idA,
					inputResponses: { [keyA]: { action: 'accept', content: { confirm: true } } },
				},
				formAndTasks()
			);
			await rpc(
				url,
				'tasks/update',
				{
					taskId: idB,
					inputResponses: { [keyB]: { action: 'accept', content: { confirm: true } } },
				},
				formAndTasks()
			);
			const doneA = await waitForTerminal(url, idA);
			const doneB = await waitForTerminal(url, idB);
			return {
				keysDistinct: keyA !== keyB,
				wrongTaskIgnored:
					wrong.body.error === undefined &&
					statusAAfterWrong === 'input_required' &&
					statusBAfterWrong === 'input_required',
				bothCompleted: doneA.status === 'completed' && doneB.status === 'completed',
			};
		},
	],

	[
		'confirm-true-under-require-human',
		async () => {
			let creates = 0;
			const baseStore = new InMemoryTaskStore();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				async create(r, c) {
					creates += 1;
					return baseStore.create(r, c);
				},
				get: (id, owner) => baseStore.get(id, owner),
				update: (id, owner, change) => baseStore.update(id, owner, change),
				expire: (now) => baseStore.expire(now),
			};
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({ id: z.string() }),
				async handler(input) {
					return success({ deleted: input.id });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskStore: store,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			// Without form elicitation: confirm: true AND _meta['dev.afd/confirm']: true still fail inline
			const noForm = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: '1', confirm: true } },
				{ tasks: true, meta: { [AFD_CONFIRM_META_KEY]: true } }
			);
			const noFormInline = unwrapInlineResult(noForm.body);
			const createsWithoutForm = creates;

			// With form elicitation: confirm: true still enters input_required
			const withForm = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: { id: '2', confirm: true } },
				{ tasks: true, elicitation: { form: {} }, meta: { [AFD_CONFIRM_META_KEY]: true } }
			);
			const taskId = String((withForm.body.result as Record<string, unknown>).taskId);
			const asked = await waitForInputRequired(url, taskId);
			const [key] = singleQuestion(asked);
			expect(key.startsWith('confirm-')).toBe(true);
			return {
				withElicitationEnteredInputRequired: asked.status === 'input_required',
				withoutElicitationInlineCode: (noFormInline.error as { code?: unknown } | undefined)?.code,
				withoutElicitationTasksRecorded: createsWithoutForm,
			};
		},
	],

	[
		'unanswered-question',
		async () => {
			let runs = 0;
			const clock = fixedClock(NOW_MS);
			const confirmCmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const approvalCmd = defineCommand({
				name: 'deploy-prod',
				description: 'Deploy',
				expose: { mcp: true },
				task: 'required',
				approval: 'required',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [confirmCmd, approvalCmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				middleware: [
					createApprovalMiddleware({
						secret: APPROVAL_SECRET,
						relay: 'mcp-elicitation',
						ttlMs: 30_000,
						clock,
					}),
				],
				clock,
				auth: makeAuth({
					long: makeCreds('alice', ['all'], { nowMs: NOW_MS, ttlSec: 3600 }),
					short: makeCreds('alice', ['all'], { nowMs: NOW_MS, ttlSec: 10 }),
				}),
				taskOptions: {
					ttlMs: 3_600_000,
					maxRunMs: 3_600_000,
					pollIntervalMs: 10,
					checkIntervalMs: 5,
					callersIdentifiedByHook: false,
				},
			});
			const { url } = await listenHandler(handler);
			const longOpts = formAndTasks({ authorization: 'Bearer long' });

			// 1. Unanswered confirmation past 10 minutes -> CONFIRMATION_REQUIRED (reason: unanswered)
			const c1 = await rpc(url, 'tools/call', { name: 'item-delete', arguments: {} }, longOpts);
			const id1 = String((c1.body.result as Record<string, unknown>).taskId);
			await waitForInputRequired(url, id1, longOpts);
			clock.advance(DEFAULT_TASK_FORM_TIMEOUT_MS + 1);
			const done1 = await waitForTerminal(url, id1, longOpts);
			expect(done1.status).toBe('completed');
			expect(unwrapTaskResult(done1)).toMatchObject({
				success: false,
				error: {
					code: ErrorCodes.CONFIRMATION_REQUIRED,
					retryable: false,
					details: { reason: 'unanswered' },
				},
			});

			// 2. Unanswered approval past hold ttl -> APPROVAL_REQUIRED (reason: unanswered)
			const c2 = await rpc(url, 'tools/call', { name: 'deploy-prod', arguments: {} }, longOpts);
			const id2 = String((c2.body.result as Record<string, unknown>).taskId);
			await waitForInputRequired(url, id2, longOpts);
			clock.advance(30_001);
			const done2 = await waitForTerminal(url, id2, longOpts);
			expect(done2.status).toBe('completed');
			expect(unwrapTaskResult(done2)).toMatchObject({
				success: false,
				error: {
					code: ErrorCodes.APPROVAL_REQUIRED,
					retryable: false,
					details: { reason: 'unanswered' },
				},
			});

			// 3. Starting token expires before question deadline -> TASK_TOKEN_EXPIRED (retryable: true)
			const clock2 = fixedClock(NOW_MS);
			const handler2 = createMcpHandler({
				name: 'srv2',
				version: '1.0.0',
				commands: [confirmCmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				clock: clock2,
				auth: makeAuth({
					short: makeCreds('alice', ['all'], { nowMs: NOW_MS, ttlSec: 10 }),
					fresh: makeCreds('alice', ['all'], { nowMs: NOW_MS, ttlSec: 3600 }),
				}),
				taskOptions: {
					ttlMs: 3_600_000,
					maxRunMs: 3_600_000,
					pollIntervalMs: 10,
					checkIntervalMs: 5,
					callersIdentifiedByHook: false,
				},
			});
			const { url: url2 } = await listenHandler(handler2);
			const c3 = await rpc(
				url2,
				'tools/call',
				{ name: 'item-delete', arguments: {} },
				formAndTasks({ authorization: 'Bearer short' })
			);
			const id3 = String((c3.body.result as Record<string, unknown>).taskId);
			await waitForInputRequired(url2, id3, formAndTasks({ authorization: 'Bearer short' }));
			clock2.advance(10_001);
			const done3 = await waitForTerminal(
				url2,
				id3,
				formAndTasks({ authorization: 'Bearer fresh' })
			);
			expect(done3.status).toBe('completed');
			const err1 = unwrapTaskResult(done1).error as
				| { code?: unknown; retryable?: unknown; details?: { reason?: unknown } }
				| undefined;
			const err2 = unwrapTaskResult(done2).error as
				| { code?: unknown; retryable?: unknown; details?: { reason?: unknown } }
				| undefined;
			const err3 = unwrapTaskResult(done3).error as
				| { code?: unknown; retryable?: unknown }
				| undefined;
			return {
				confirmUnansweredCode: err1?.code,
				confirmUnansweredReason: err1?.details?.reason,
				confirmUnansweredRetryable: err1?.retryable,
				approvalUnansweredCode: err2?.code,
				approvalUnansweredReason: err2?.details?.reason,
				approvalUnansweredRetryable: err2?.retryable,
				tokenExpiredCode: err3?.code,
				tokenExpiredRetryable: err3?.retryable,
				handlerRuns: runs,
			};
		},
	],

	[
		'relay-pending',
		async () => {
			const relay = new FakeRelay();
			const baseStore = new InMemoryTaskStore();
			const questionsAsked: string[] = [];
			const workingMessages: string[] = [];
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				create: (r, c) => baseStore.create(r, c),
				get: (id, owner) => baseStore.get(id, owner),
				expire: (now) => baseStore.expire(now),
				async update(id, owner, change) {
					if (change.kind === 'input-requested') questionsAsked.push(change.key);
					if (change.kind === 'progress' && change.message) {
						workingMessages.push(change.message);
					}
					return baseStore.update(id, owner, change);
				},
			};
			const cmd = defineCommand({
				name: 'memory-erase',
				description: 'Erase',
				expose: { mcp: true },
				task: 'required',
				confirmationMode: 'host-verified',
				approval: 'required',
				input: z.object({ id: z.string() }),
				async handler(input) {
					return success({ erased: input.id });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				humanRelay: relay,
				middleware: [
					createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' }),
				],
				createContext: actorHeaderContext,
				taskStore: store,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			// 1. Pending with SAME URL -> returns to working with waiting statusMessage, polls resume without re-asking
			relay.prompts.push({ url: PERSON_URL, message: 'Open link', state: 'st-1' });
			relay.outcomes.push(
				{
					kind: 'pending',
					prompt: { url: PERSON_URL, message: 'Waiting on person', state: 'st-2' },
				},
				{ kind: 'approved', decisionId: 'dec-same' }
			);
			const c1 = await rpc(
				url,
				'tools/call',
				{ name: 'memory-erase', arguments: { id: 'same' } },
				urlAndTasks()
			);
			const id1 = String((c1.body.result as Record<string, unknown>).taskId);
			const [key1] = singleQuestion(await waitForInputRequired(url, id1, urlAndTasks()));
			await rpc(
				url,
				'tasks/update',
				{ taskId: id1, inputResponses: { [key1]: { action: 'accept' } } },
				urlAndTasks()
			);
			const done1 = await waitForTerminal(url, id1, urlAndTasks());
			expect(unwrapTaskResult(done1)).toMatchObject({ success: true, data: { erased: 'same' } });
			const sameUrlQuestionCount = questionsAsked.length;
			const sameUrlSawWorkingWait = workingMessages.length >= 1;
			expect(relay.states).toContain('st-2');

			// 2. Pending with DIFFERENT URL -> asks again under a NEW key
			questionsAsked.length = 0;
			relay.prompts.push({ url: PERSON_URL, message: 'First URL', state: 'd-1' });
			relay.outcomes.push(
				{ kind: 'pending', prompt: { url: PERSON_URL_2, message: 'Second URL', state: 'd-2' } },
				{ kind: 'approved', decisionId: 'dec-diff' }
			);
			const c2 = await rpc(
				url,
				'tools/call',
				{ name: 'memory-erase', arguments: { id: 'diff' } },
				urlAndTasks()
			);
			const id2 = String((c2.body.result as Record<string, unknown>).taskId);
			const [key2a] = singleQuestion(await waitForInputRequired(url, id2, urlAndTasks()));
			await rpc(
				url,
				'tasks/update',
				{ taskId: id2, inputResponses: { [key2a]: { action: 'accept' } } },
				urlAndTasks()
			);
			// Wait for the second question with a different key
			let key2b = key2a;
			let req2b: TaskInputRequest | undefined;
			for (let i = 0; i < 100; i += 1) {
				const poll = await rpc(url, 'tasks/get', { taskId: id2 }, urlAndTasks());
				const res = poll.body.result as Record<string, unknown>;
				if (res.status === 'input_required') {
					const [k, r] = singleQuestion(res);
					if (k !== key2a) {
						key2b = k;
						req2b = r;
						break;
					}
				}
				await new Promise((r) => setTimeout(r, 10));
			}
			expect(req2b?.params.mode).toBe('url');
			if (req2b?.params.mode === 'url') {
				expect(req2b.params.url).toBe(PERSON_URL_2);
			}
			await rpc(
				url,
				'tasks/update',
				{ taskId: id2, inputResponses: { [key2b]: { action: 'accept' } } },
				urlAndTasks()
			);
			const done2 = await waitForTerminal(url, id2, urlAndTasks());
			return {
				sameUrlQuestionCount,
				sameUrlSawWorkingWait,
				sameUrlFinalStatus: done1.status,
				differentUrlQuestionCount: questionsAsked.length,
				differentUrlKeysDistinct: key2b !== key2a,
				differentUrlFinalStatus: done2.status,
			};
		},
	],

	[
		'cancel-while-waiting',
		async () => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: {} },
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const [key] = singleQuestion(await waitForInputRequired(url, taskId));

			await rpc(url, 'tasks/cancel', { taskId }, formAndTasks());
			const done = await waitForTerminal(url, taskId);
			expect(done.status).toBe('cancelled');
			expect(done.inputRequests).toBeUndefined();

			// Late update is ignored
			const late = await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks()
			);
			return {
				finalStatus: done.status,
				lateUpdateIgnored: late.body.error === undefined && runs === 0,
				handlerRuns: runs,
			};
		},
	],

	[
		'cancel-after-answer',
		async () => {
			let runs = 0;
			const baseStore = new InMemoryTaskStore();
			const beforeHandlerStart = deferred<void>();
			const releaseHandlerStart = deferred<void>();
			const store: TaskStore = {
				// A host store that keeps every field says so (tasks 1.1).
				keepsInput: true,
				create: (r, c) => baseStore.create(r, c),
				get: (id, owner) => baseStore.get(id, owner),
				expire: (now) => baseStore.expire(now),
				async update(id, owner, change) {
					if (change.kind === 'handler-started') {
						beforeHandlerStart.resolve();
						await releaseHandlerStart.promise;
					}
					return baseStore.update(id, owner, change);
				},
			};
			const cmd = defineCommand({
				name: 'item-delete',
				description: 'Delete',
				expose: { mcp: true },
				task: 'required',
				confirmPrompt: 'Delete?',
				input: z.object({}),
				async handler() {
					runs += 1;
					return success({ ok: true });
				},
			});
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [cmd],
				toolStrategy: 'individual',
				confirmations: 'require-human',
				createContext: actorHeaderContext,
				taskStore: store,
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'item-delete', arguments: {} },
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const [key] = singleQuestion(await waitForInputRequired(url, taskId));

			await rpc(
				url,
				'tasks/update',
				{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
				formAndTasks()
			);
			await beforeHandlerStart.promise;

			// Cancel lands before handler-started is applied in the store
			await rpc(url, 'tasks/cancel', { taskId }, formAndTasks());
			releaseHandlerStart.resolve();

			const done = await waitForTerminal(url, taskId);
			return {
				finalStatus: done.status,
				handlerRuns: runs,
			};
		},
	],

	[
		'cancel-and-handler-start-two-processes',
		async () => {
			// Two server instances sharing one TaskStore
			const sharedBase = new InMemoryTaskStore();
			let cancelFirstStatus: unknown;
			let cancelFirstHandlerRuns = 0;

			// Sub-case A: cancel on process B wins before handler-started on process A
			{
				let runs = 0;
				const beforeStart = deferred<void>();
				const releaseStart = deferred<void>();
				const storeA: TaskStore = {
					// A host store that keeps every field says so (tasks 1.1).
					keepsInput: true,
					create: (r, c) => sharedBase.create(r, c),
					get: (id, owner) => sharedBase.get(id, owner),
					expire: (now) => sharedBase.expire(now),
					async update(id, owner, change) {
						if (change.kind === 'handler-started') {
							beforeStart.resolve();
							await releaseStart.promise;
						}
						return sharedBase.update(id, owner, change);
					},
				};
				const cmd = defineCommand({
					name: 'item-delete',
					description: 'Delete',
					expose: { mcp: true },
					task: 'required',
					confirmPrompt: 'Delete?',
					input: z.object({}),
					async handler() {
						runs += 1;
						return success({ ok: true });
					},
				});
				const hA = createMcpHandler({
					name: 'srvA',
					version: '1.0.0',
					commands: [cmd],
					toolStrategy: 'individual',
					confirmations: 'require-human',
					createContext: actorHeaderContext,
					taskStore: storeA,
					taskOptions: fastTaskOptions,
				});
				const hB = createMcpHandler({
					name: 'srvB',
					version: '1.0.0',
					commands: [cmd],
					toolStrategy: 'individual',
					confirmations: 'require-human',
					createContext: actorHeaderContext,
					taskStore: sharedBase,
					taskOptions: fastTaskOptions,
				});
				const { url: urlA } = await listenHandler(hA);
				const { url: urlB } = await listenHandler(hB);

				const c = await rpc(
					urlA,
					'tools/call',
					{ name: 'item-delete', arguments: {} },
					formAndTasks()
				);
				const taskId = String((c.body.result as Record<string, unknown>).taskId);
				const [key] = singleQuestion(await waitForInputRequired(urlB, taskId));
				await rpc(
					urlB,
					'tasks/update',
					{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
					formAndTasks()
				);
				await beforeStart.promise;
				await rpc(urlB, 'tasks/cancel', { taskId }, formAndTasks());
				releaseStart.resolve();

				const done = await waitForTerminal(urlB, taskId);
				cancelFirstStatus = done.status;
				cancelFirstHandlerRuns = runs;
			}

			// Sub-case B: handler-started wins on process A, then cancel on process B delivers cooperative abort
			{
				let runs = 0;
				let aborted = false;
				const handlerEntered = deferred<void>();
				const cmd = defineCommand({
					name: 'item-wait',
					description: 'Wait',
					expose: { mcp: true },
					task: 'required',
					confirmPrompt: 'Run wait?',
					input: z.object({}),
					async handler(_input, ctx) {
						runs += 1;
						handlerEntered.resolve();
						await new Promise<void>((resolve) => {
							if (ctx.signal?.aborted) {
								aborted = true;
								resolve();
								return;
							}
							ctx.signal?.addEventListener(
								'abort',
								() => {
									aborted = true;
									resolve();
								},
								{ once: true }
							);
						});
						return success({ ok: true });
					},
				});
				const hA = createMcpHandler({
					name: 'srvA2',
					version: '1.0.0',
					commands: [cmd],
					toolStrategy: 'individual',
					confirmations: 'require-human',
					createContext: actorHeaderContext,
					taskStore: sharedBase,
					taskOptions: fastTaskOptions,
				});
				const hB = createMcpHandler({
					name: 'srvB2',
					version: '1.0.0',
					commands: [cmd],
					toolStrategy: 'individual',
					confirmations: 'require-human',
					createContext: actorHeaderContext,
					taskStore: sharedBase,
					taskOptions: fastTaskOptions,
				});
				const { url: urlA } = await listenHandler(hA);
				const { url: urlB } = await listenHandler(hB);

				const c = await rpc(
					urlA,
					'tools/call',
					{ name: 'item-wait', arguments: {} },
					formAndTasks()
				);
				const taskId = String((c.body.result as Record<string, unknown>).taskId);
				const [key] = singleQuestion(await waitForInputRequired(urlB, taskId));
				await rpc(
					urlB,
					'tasks/update',
					{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
					formAndTasks()
				);
				await handlerEntered.promise;
				await rpc(urlB, 'tasks/cancel', { taskId }, formAndTasks());

				const done = await waitForTerminal(urlB, taskId);
				return {
					cancelFirstStatus,
					cancelFirstHandlerRuns,
					startFirstHandlerRuns: runs,
					startFirstAborted: aborted,
					startFirstStatus: done.status,
				};
			}
		},
	],
]);

describe('spec/task-cases.json shared cases (TypeScript)', () => {
	it('covers every case declared in spec/task-cases.json', () => {
		const specIds = SPEC_CASES.cases.map((c) => c.id).sort();
		const runnerIds = [...caseRunners.keys()].sort();
		expect(runnerIds).toEqual(specIds);
	});

	for (const specCase of SPEC_CASES.cases) {
		it(`${specCase.id}: ${specCase.description}`, async () => {
			const run = caseRunners.get(specCase.id);
			if (!run) throw new Error(`Missing runner for spec case ${specCase.id}`);
			const observed = await run();
			expect(observed).toEqual(specCase.expect);
		});
	}
});

// ═══════════════════════════════════════════════════════════════════════════════
// REGISTRATION, CONTRACT ADVERTISEMENT, STORE ATOMICITY & EXTRA EDGE CASES
// ═══════════════════════════════════════════════════════════════════════════════

describe('TaskOptions.allowInput registration, contract advertisement & edge cases', () => {
	it('rejects gated task commands when allowInput is false (default) and accepts when true', () => {
		const confirmCmd = defineCommand({
			name: 'c-del',
			description: 'Delete',
			expose: { mcp: true },
			task: 'optional',
			confirmPrompt: 'Delete?',
			input: z.object({}),
			handler: async () => success({}),
		});
		const approvalCmd = defineCommand({
			name: 'a-del',
			description: 'Delete',
			expose: { mcp: true },
			task: 'optional',
			approval: 'required',
			input: z.object({}),
			handler: async () => success({}),
		});
		const relayCmd = defineCommand({
			name: 'r-del',
			description: 'Delete',
			expose: { mcp: true },
			task: 'optional',
			confirmationMode: 'host-verified',
			input: z.object({}),
			handler: async () => success({}),
		});
		const listedOnlyCmd = defineCommand({
			name: 'l-del',
			description: 'Delete',
			expose: { mcp: true },
			task: 'optional',
			input: z.object({}),
			handler: async () => success({}),
		});

		const baseOpts = (
			commands: Parameters<typeof createMcpHandler>[0]['commands'],
			extra?: Partial<McpHandlerOptions>
		): McpHandlerOptions => ({
			name: 'srv',
			version: '1.0.0',
			commands,
			createContext: () => ({ actor: { kind: 'human', id: 'alice' } }),
			taskOptions: { allowInput: false, callersIdentifiedByHook: true },
			...extra,
		});

		// Unset, the option follows the store: the default in-memory store keeps a task's input, so
		// the server asks; a 1.0 store that does not say so refuses gated task commands.
		const unset = { taskOptions: { callersIdentifiedByHook: true } };
		createMcpHandler(baseOpts([confirmCmd], unset)).dispose();
		createMcpHandler(baseOpts([confirmCmd], { ...unset, taskStore: keepingStore() })).dispose();
		expect(() =>
			createMcpHandler(baseOpts([confirmCmd], { ...unset, taskStore: oneZeroStore() }))
		).toThrow(/confirmPrompt.*keepsInput/);
		createMcpHandler(
			baseOpts([confirmCmd], {
				taskStore: oneZeroStore(),
				taskOptions: { allowInput: true, callersIdentifiedByHook: true },
			})
		).dispose();

		expect(() => createMcpHandler(baseOpts([confirmCmd]))).toThrow(/confirmPrompt/);
		expect(() => createMcpHandler(baseOpts([approvalCmd]))).toThrow(/approval/);
		expect(() => createMcpHandler(baseOpts([relayCmd], { humanRelay: new FakeRelay() }))).toThrow(
			/confirmationMode/
		);
		expect(() =>
			createMcpHandler(
				baseOpts([listedOnlyCmd], {
					middleware: [
						createApprovalMiddleware({
							secret: APPROVAL_SECRET,
							commands: [{ name: 'l-del', approval: 'required' }],
						}),
					],
				})
			)
		).toThrow(/approval/);

		// With allowInput: true, all of them construct cleanly
		const h = createMcpHandler(
			baseOpts([confirmCmd, approvalCmd, relayCmd, listedOnlyCmd], {
				humanRelay: new FakeRelay(),
				middleware: [
					createApprovalMiddleware({
						secret: APPROVAL_SECRET,
						relay: 'mcp-elicitation',
						commands: [{ name: 'l-del', approval: 'required' }],
					}),
				],
				taskOptions: { allowInput: true, callersIdentifiedByHook: true },
			})
		);
		h.dispose();
	});

	it('advertises tasks at 1.1 when the server asks a person and at 1.0 when it does not', async () => {
		const plainCmd = defineCommand({
			name: 'job-plain',
			description: 'Plain task',
			expose: { mcp: true },
			task: 'optional',
			input: z.object({}),
			handler: async () => success({}),
		});
		const tasksVersion = async (extra: Partial<McpHandlerOptions>) => {
			const handler = createMcpHandler({
				name: 'srv',
				version: '1.0.0',
				commands: [plainCmd],
				createContext: actorHeaderContext,
				taskOptions: { callersIdentifiedByHook: true },
				...extra,
			});
			const { url } = await listenHandler(handler);
			const discover = await rpc(url, 'server/discover', {}, { tasks: true });
			const contract = (
				(discover.body.result as Record<string, unknown>)?._meta as Record<string, unknown>
			)?.['dev.afd/contract'] as { profiles?: Record<string, { version: string }> };
			return contract?.profiles?.tasks?.version;
		};
		const off = { allowInput: false, callersIdentifiedByHook: true };
		const on = { allowInput: true, callersIdentifiedByHook: true };

		expect(await tasksVersion({})).toBe('1.1');
		expect(await tasksVersion({ taskStore: keepingStore() })).toBe('1.1');
		expect(await tasksVersion({ taskStore: oneZeroStore() })).toBe('1.0');
		expect(await tasksVersion({ taskOptions: off })).toBe('1.0');
		expect(await tasksVersion({ taskStore: oneZeroStore(), taskOptions: on })).toBe('1.1');

		// A subclass's own persistence may keep only 1.0's fields, so it does not inherit the claim;
		// one that keeps them all declares it.
		class Mirrors extends InMemoryTaskStore {}
		class MirrorsEverything extends InMemoryTaskStore {
			override readonly keepsInput = true;
		}
		expect(new Mirrors().keepsInput).toBe(false);
		expect(await tasksVersion({ taskStore: new Mirrors() })).toBe('1.0');
		expect(await tasksVersion({ taskStore: new MirrorsEverything() })).toBe('1.1');
	});

	it('reads the store’s keepsInput once, so registration and the runtime agree', async () => {
		let reads = 0;
		const inner = oneZeroStore();
		const store: TaskStore = {
			...inner,
			// A getter that would answer differently after the first read.
			get keepsInput() {
				reads += 1;
				return reads === 1;
			},
		};
		let runs = 0;
		const cmd = defineCommand({
			name: 'item-delete',
			description: 'Delete an item',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Delete this item?',
			input: z.object({ id: z.string() }),
			async handler() {
				runs += 1;
				return success({ ok: true });
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			confirmations: 'require-human',
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);
		const created = await rpc(
			url,
			'tools/call',
			{ name: 'item-delete', arguments: { id: 'a1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId));
		expect(key.startsWith('confirm-')).toBe(true);
		expect(runs).toBe(0);
		expect(reads).toBe(1);
	});

	it('sends a 1.0 store no input changes when the option is unset', async () => {
		const kinds: string[] = [];
		const inner = oneZeroStore();
		const store: TaskStore = {
			...inner,
			update: (id, owner, change) => {
				kinds.push(change.kind);
				return inner.update(id, owner, change);
			},
		};
		const job = defineCommand({
			name: 'job-plain',
			description: 'Plain task',
			expose: { mcp: true },
			task: 'optional',
			input: z.object({}),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [job],
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: { callersIdentifiedByHook: true },
		});
		const { url } = await listenHandler(handler);
		const created = await rpc(
			url,
			'tools/call',
			{ name: 'job-plain', arguments: {} },
			{ tasks: true }
		);
		await waitForTerminal(url, String((created.body.result as { taskId: string }).taskId));
		expect(kinds).toContain('completed');
		expect(kinds).not.toContain('handler-started');
	});

	it('enforces atomic store transitions in applyTaskChange / InMemoryTaskStore', async () => {
		const base: TaskRecord = {
			id: 'task_atomic_1',
			owner: 'actor:alice',
			command: 'item-delete',
			status: 'working',
			createdAt: NOW_MS,
			lastUpdatedAt: NOW_MS,
			ttlMs: 60_000,
			pollIntervalMs: 10,
			cancelRequested: false,
			handlerStarted: false,
		};
		const req: TaskInputRequest = {
			method: 'elicitation/create',
			params: { mode: 'form', message: 'Sure?', requestedSchema: { type: 'object' } },
		};

		// input-requested succeeds while working
		const store = new InMemoryTaskStore();
		const dummyCmd = defineCommand({
			name: 'item-delete',
			description: 'Delete',
			input: z.object({ id: z.string() }),
			handler: async () => success({}),
		});
		const call: TaskCall = {
			command: dummyCmd,
			input: { id: '1' },
			context: { actor: { kind: 'human', id: 'alice' } as Actor },
		};
		await store.create(base, call);
		expect(
			await store.update(base.id, base.owner, {
				kind: 'input-requested',
				key: 'confirm-1',
				request: req,
				expiresAt: NOW_MS + 10_000,
				statusMessage: 'Waiting for confirmation',
				at: NOW_MS + 1,
			})
		).toBe(true);

		// input-answered with wrong key returns false
		expect(
			await store.update(base.id, base.owner, {
				kind: 'input-answered',
				key: 'confirm-wrong',
				response: { action: 'accept', content: { confirm: true } },
				at: NOW_MS + 2,
			})
		).toBe(false);

		// input-answered with right key returns true once, then false on duplicate
		const answerChange: TaskChange = {
			kind: 'input-answered',
			key: 'confirm-1',
			response: { action: 'accept', content: { confirm: true } },
			at: NOW_MS + 3,
		};
		expect(await store.update(base.id, base.owner, answerChange)).toBe(true);
		expect(await store.update(base.id, base.owner, answerChange)).toBe(false);

		// cancel-requested before handler-started blocks handler-started
		expect(await store.update(base.id, base.owner, { kind: 'cancel-requested' })).toBe(true);
		expect(
			await store.update(base.id, base.owner, { kind: 'handler-started', at: NOW_MS + 4 })
		).toBe(false);

		// Pure applyTaskChange check: handler-started succeeds once when not cancelled
		const copy = { ...base };
		expect(applyTaskChange(copy, { kind: 'handler-started', at: NOW_MS + 1 })).toBe(true);
		expect(copy.handlerStarted).toBe(true);
		expect(applyTaskChange(copy, { kind: 'handler-started', at: NOW_MS + 2 })).toBe(false);
	});

	it('asks confirmation again under a new key when confirmation expires while approval waits', async () => {
		let runs = 0;
		const clock = fixedClock(NOW_MS);
		const cmd = defineCommand({
			name: 'db-drop',
			description: 'Drop database',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Drop DB?',
			approval: 'required',
			input: z.object({}),
			async handler() {
				runs += 1;
				return success({ dropped: true });
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			confirmations: 'require-human',
			middleware: [
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					ttlMs: 30 * 60_000,
					clock,
				}),
			],
			clock,
			createContext: actorHeaderContext,
			taskOptions: {
				allowInput: true,
				ttlMs: 60 * 60_000,
				maxRunMs: 60 * 60_000,
				pollIntervalMs: 10,
				checkIntervalMs: 5,
				callersIdentifiedByHook: true,
			},
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'db-drop', arguments: {} },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);

		// Question 1: confirmation asked at t=0 (valid until t=10m); answered at t=6m
		const [key1] = singleQuestion(await waitForInputRequired(url, taskId));
		expect(key1.startsWith('confirm-')).toBe(true);
		clock.advance(6 * 60_000);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key1]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks()
		);

		// Question 2: approval asked at t=6m (valid until t=16m)
		let key2 = key1;
		for (let i = 0; i < 100; i += 1) {
			const p = await rpc(url, 'tasks/get', { taskId }, formAndTasks());
			const res = p.body.result as Record<string, unknown>;
			if (res.status === 'input_required') {
				const [k] = singleQuestion(res);
				if (k !== key1) {
					key2 = k;
					break;
				}
			}
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(key2.startsWith('approval-')).toBe(true);

		// Advance 5m to t=11m: confirmation (asked at t=0) has expired (>10m), while approval
		// (asked at t=6m) is only 5m old and still within its 10-minute form window.
		clock.advance(5 * 60_000);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key2]: { action: 'accept', content: { approve: true } } } },
			formAndTasks()
		);

		// Question 3: re-confirmation under a fresh key
		let key3 = key2;
		for (let i = 0; i < 100; i += 1) {
			const p = await rpc(url, 'tasks/get', { taskId }, formAndTasks());
			const res = p.body.result as Record<string, unknown>;
			if (res.status === 'input_required') {
				const [k] = singleQuestion(res);
				if (k !== key2) {
					key3 = k;
					break;
				}
			}
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(key3.startsWith('confirm-')).toBe(true);
		expect(key3).not.toBe(key1);

		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key3]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks()
		);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({ success: true, data: { dropped: true } });
		expect(runs).toBe(1);
	});

	it('satisfies confirmation with confirm: true under confirmations: enforce without input_required', async () => {
		let sawInputRequired = false;
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			// A host store that keeps every field says so (tasks 1.1).
			keepsInput: true,
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				if (change.kind === 'input-requested') sawInputRequired = true;
				return baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'item-delete',
			description: 'Delete',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Delete?',
			input: z.object({ id: z.string() }),
			async handler(input) {
				return success({ deleted: input.id });
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			confirmations: 'enforce',
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'item-delete', arguments: { id: 'e1', confirm: true } },
			{ tasks: true }
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const done = await waitForTerminal(url, taskId, { tasks: true });
		expect(done.status).toBe('completed');
		expect(sawInputRequired).toBe(false);
		expect(unwrapTaskResult(done)).toMatchObject({ success: true, data: { deleted: 'e1' } });
	});
});
