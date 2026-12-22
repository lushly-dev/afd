/**
 * @fileoverview Regression tests for MCP Tasks `input_required` review findings (#2507 phase 1):
 * covers form timeouts, `maxRunMs` vs approval unanswered race, background relay verified
 * credentials, same-URL Pending expiry checks, store error propagation, `inputSnapshot` scoping,
 * post-`handler-started` input mutation and deadline rechecks, nested handler approval token
 * stripping, pre-`summarize` snapshot enforcement, missing-command fail-closed handling, strict
 * `ElicitResult` validation, cancel-during-I/O event-loop liveness, hung relay supervision,
 * atomic cancel-vs-completed resolution, dynamic-default pending input lookup, and `allowInput: false`
 * backwards compatibility.
 */

import { createServer, type Server as HttpServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import type { HumanRelay, RelayBeginResult, RelayCall, RelayOutcome } from './human-relay.js';
import type { Credentials } from './mcp-auth-rules.js';
import { defineCommand } from './schema.js';
import { createMcpHandler } from './server.js';
import {
	applyTaskChange,
	DEFAULT_TASK_FORM_TIMEOUT_MS,
	InMemoryTaskStore,
	TASKS_EXTENSION_ID,
	type TaskChange,
	type TaskRecord,
	type TaskStore,
} from './tasks.js';
import { isVerifiedCredentials } from './verified-credentials.js';

const APPROVAL_SECRET = '0123456789abcdef0123456789abcdef';
const PERSON_URL = 'https://approve.example.com/review/1';
const NOW_MS = 1_793_016_000_000;

const fastTaskOptions = {
	allowInput: true,
	callersIdentifiedByHook: true,
	pollIntervalMs: 10,
	checkIntervalMs: 10,
	maxRunMs: 10_000,
	ttlMs: 60_000,
};

function makeCreds(
	subject: string,
	scopes: string[],
	opts: { nowMs?: number; ttlSec?: number } = {}
): Credentials {
	const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
	return {
		issuer: 'https://issuer.test',
		subject,
		clientId: 'cli-1',
		scopes: ['mcp:use', ...scopes],
		resource: 'https://api.example.test',
		issuedAt: nowSec,
		expiresAt: nowSec + (opts.ttlSec ?? 3600),
	};
}

function makeAuth(tokens: Record<string, Credentials>) {
	return {
		resource: 'https://api.example.test',
		authorizationServers: ['https://issuer.test'],
		requiredScopes: ['mcp:use'],
		verifier: {
			verify: async (token: string) => {
				const creds = tokens[token];
				if (!creds) return { ok: false as const, rule: 'invalid_token' as const };
				return { ok: true as const, credentials: creds };
			},
		},
	};
}

function actorHeaderContext(req: IncomingMessage): { actor: Actor } {
	const id = String(req.headers['x-actor-id'] ?? 'user-1');
	return { actor: { kind: 'human', id } };
}

interface RpcOpts {
	tasks?: boolean;
	form?: boolean;
	url?: boolean;
	actorId?: string;
	token?: string;
	approver?: boolean;
	meta?: Record<string, unknown>;
}

function formAndTasks(extra: RpcOpts = {}): RpcOpts {
	return { tasks: true, form: true, ...extra };
}

function urlAndTasks(extra: RpcOpts = {}): RpcOpts {
	return { tasks: true, url: true, ...extra };
}

function buildMeta(opts: RpcOpts): Record<string, unknown> {
	const caps: Record<string, unknown> = {};
	if (opts.tasks) {
		caps.extensions = { [TASKS_EXTENSION_ID]: {} };
	}
	if (opts.form || opts.url) {
		const elicitation: Record<string, unknown> = {};
		if (opts.form) elicitation.form = {};
		if (opts.url) elicitation.url = {};
		caps.elicitation = elicitation;
	}
	return {
		'io.modelcontextprotocol/protocolVersion': '2026-07-28',
		'io.modelcontextprotocol/clientCapabilities': caps,
		'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
		...(opts.meta ?? {}),
	};
}

const openServers: Array<{ server: HttpServer; dispose: () => void }> = [];

afterEach(async () => {
	while (openServers.length > 0) {
		const entry = openServers.pop();
		if (entry) {
			entry.dispose();
			entry.server.closeAllConnections();
			await new Promise<void>((resolveClose) => entry.server.close(() => resolveClose()));
		}
	}
});

async function listenHandler(
	handler: ReturnType<typeof createMcpHandler>
): Promise<{ url: string; server: HttpServer }> {
	const server = createServer((req, res) => {
		void handler(req, res);
	});
	await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
	openServers.push({ server, dispose: () => handler.dispose() });
	const { port } = server.address() as AddressInfo;
	return { url: `http://127.0.0.1:${port}/mcp`, server };
}

let rpcSeq = 1;

async function rpc(
	url: string,
	method: string,
	params: Record<string, unknown>,
	opts: RpcOpts = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
	const meta = buildMeta(opts);
	const derivedName =
		method === 'tools/call'
			? String(params.name ?? '')
			: method.startsWith('tasks/')
				? String(params.taskId ?? '')
				: undefined;
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
		'MCP-Protocol-Version': '2026-07-28',
		'Mcp-Method': method,
		...(derivedName ? { 'Mcp-Name': derivedName } : {}),
		'x-actor-id': opts.actorId ?? 'user-1',
	};
	if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
	if (opts.approver) headers['x-approver'] = 'true';
	const res = await fetch(url, {
		method: 'POST',
		headers,
		body: JSON.stringify({
			jsonrpc: '2.0',
			id: rpcSeq++,
			method,
			params: { ...params, _meta: meta },
		}),
	});
	const body = (await res.json()) as Record<string, unknown>;
	return { status: res.status, body };
}

async function waitForInputRequired(
	url: string,
	taskId: string,
	opts: RpcOpts = formAndTasks(),
	timeoutMs = 2000
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const poll = await rpc(url, 'tasks/get', { taskId }, opts);
		const result = poll.body.result as Record<string, unknown> | undefined;
		if (result?.status === 'input_required') return result;
		if (
			result?.status === 'completed' ||
			result?.status === 'failed' ||
			result?.status === 'cancelled'
		) {
			throw new Error(
				`Task ended (${String(result.status)}) before input_required: ${JSON.stringify(result)}`
			);
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`Timed out waiting for input_required on ${taskId}`);
}

async function waitForTerminal(
	url: string,
	taskId: string,
	opts: RpcOpts = formAndTasks(),
	timeoutMs = 2000
): Promise<Record<string, unknown>> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const poll = await rpc(url, 'tasks/get', { taskId }, opts);
		const result = poll.body.result as Record<string, unknown> | undefined;
		if (
			result?.status === 'completed' ||
			result?.status === 'failed' ||
			result?.status === 'cancelled'
		) {
			return result;
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error(`Timed out waiting for terminal status on ${taskId}`);
}

function singleQuestion(detailed: Record<string, unknown>): [string, Record<string, unknown>] {
	const reqs = detailed.inputRequests as Record<string, Record<string, unknown>> | undefined;
	expect(reqs).toBeDefined();
	const entries = Object.entries(reqs ?? {});
	expect(entries.length).toBe(1);
	return entries[0] as [string, Record<string, unknown>];
}

function unwrapTaskResult(detailed: Record<string, unknown>): Record<string, unknown> {
	const result = detailed.result as Record<string, unknown> | undefined;
	expect(result).toBeDefined();
	if (result?.structuredContent && typeof result.structuredContent === 'object') {
		return result.structuredContent as Record<string, unknown>;
	}
	const content = result?.content as Array<{ text?: string }> | undefined;
	return JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
}

function deferred<T = void>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe('MCP Tasks input_required review regressions', () => {
	// Finding 1 (and overlap 9): approval form capped at 10 minutes even with longer ttlMs,
	// and re-asked if a re-confirmation wait carries past the approval form's 10-minute window.
	it('caps approval form wait at 10 minutes even when approval ttlMs is 30 minutes', async () => {
		const clock = fixedClock(NOW_MS);
		let runs = 0;
		const cmd = defineCommand({
			name: 'long-approval',
			description: 'Long approval TTL',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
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
			clock,
			middleware: [
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					ttlMs: 30 * 60_000,
					clock,
				}),
			],
			createContext: actorHeaderContext,
			taskOptions: {
				...fastTaskOptions,
				maxRunMs: 60 * 60_000,
				ttlMs: 2 * 60 * 60_000,
			},
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'long-approval', arguments: { id: 'a1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId));
		expect(key.startsWith('approval-')).toBe(true);

		clock.advance(DEFAULT_TASK_FORM_TIMEOUT_MS + 1);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.APPROVAL_REQUIRED,
				retryable: false,
				details: { reason: 'unanswered' },
			},
		});
		expect(runs).toBe(0);
	});

	it('re-asks approval if re-confirmation waits past the approval form 10-minute cap', async () => {
		const clock = fixedClock(NOW_MS);
		let runs = 0;
		const cmd = defineCommand({
			name: 'slow-reconfirm',
			description: 'Confirm + approve',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Really run?',
			approval: 'required',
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
			clock,
			confirmations: 'require-human',
			middleware: [
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					ttlMs: 30 * 60_000,
					clock,
				}),
			],
			createContext: actorHeaderContext,
			taskOptions: {
				...fastTaskOptions,
				maxRunMs: 60 * 60_000,
				ttlMs: 2 * 60 * 60_000,
			},
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'slow-reconfirm', arguments: { id: 'a1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);

		// Confirm asked at t=0, answered at t=6m
		const [k1] = singleQuestion(await waitForInputRequired(url, taskId));
		expect(k1.startsWith('confirm-')).toBe(true);
		clock.advance(6 * 60_000);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [k1]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks()
		);

		// Approval asked at t=6m (valid until t=16m), answered at t=11m (confirm expired -> re-confirm)
		let k2 = k1;
		while (k2 === k1) {
			const res = await waitForInputRequired(url, taskId);
			const [k] = singleQuestion(res);
			if (k !== k1) k2 = k;
			else await new Promise((r) => setTimeout(r, 10));
		}
		expect(k2.startsWith('approval-')).toBe(true);
		clock.advance(5 * 60_000); // t=11m
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [k2]: { action: 'accept', content: { approve: true } } } },
			formAndTasks()
		);

		// Re-confirm asked at t=11m (valid until t=21m), answered at t=17m (> 16m approval cap!)
		let k3 = k2;
		while (k3 === k2) {
			const res = await waitForInputRequired(url, taskId);
			const [k] = singleQuestion(res);
			if (k !== k2) k3 = k;
			else await new Promise((r) => setTimeout(r, 10));
		}
		expect(k3.startsWith('confirm-')).toBe(true);
		clock.advance(6 * 60_000); // t=17m -> approval from t=6m is now 11m old (> 10m cap)
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [k3]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks()
		);

		// Must ask approval AGAIN under a fresh key k4!
		let k4 = k3;
		while (k4 === k3) {
			const res = await waitForInputRequired(url, taskId);
			const [k] = singleQuestion(res);
			if (k !== k3) k4 = k;
			else await new Promise((r) => setTimeout(r, 10));
		}
		expect(k4.startsWith('approval-')).toBe(true);
		expect(k4).not.toBe(k2);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [k4]: { action: 'accept', content: { approve: true } } } },
			formAndTasks()
		);

		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({ success: true, data: { ok: true } });
		expect(runs).toBe(1);
	});

	// Finding 2: maxRunMs expires during approval wait -> APPROVAL_REQUIRED unanswered, never TIMEOUT.
	it('returns APPROVAL_REQUIRED unanswered (not TIMEOUT) when maxRunMs expires during approval wait', async () => {
		const clock = fixedClock(NOW_MS);
		let runs = 0;
		const cmd = defineCommand({
			name: 'budget-approval',
			description: 'Budget approval',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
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
			clock,
			middleware: [
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					clock,
				}),
			],
			createContext: actorHeaderContext,
			taskOptions: {
				...fastTaskOptions,
				maxRunMs: 100,
				checkIntervalMs: 5,
			},
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'budget-approval', arguments: { id: 'b1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		await waitForInputRequired(url, taskId);

		// Advance clock past maxRunMs (100ms) while still inside the 10-min form timeout.
		clock.advance(150);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.APPROVAL_REQUIRED,
				retryable: false,
				details: { reason: 'unanswered' },
			},
		});
		expect(runs).toBe(0);
	});

	// Finding 3 (and overlap 18): background relay call carries live verified credentials and signal.
	it('rebinds background relay call to live verified credentials and task signal after HTTP create closes', async () => {
		const checks: { phase: string; verified: boolean; aborted: boolean }[] = [];
		const relay: HumanRelay = {
			async begin(call: RelayCall): Promise<RelayBeginResult> {
				checks.push({
					phase: 'begin',
					verified: isVerifiedCredentials(call.credentials),
					aborted: call.context.signal?.aborted === true,
				});
				return { ok: true, prompt: { url: PERSON_URL, message: 'Review', state: 'st-cred' } };
			},
			async resume(_state: string, call: RelayCall): Promise<RelayOutcome> {
				checks.push({
					phase: 'resume',
					verified: isVerifiedCredentials(call.credentials),
					aborted: call.context.signal?.aborted === true,
				});
				return { kind: 'approved', decisionId: 'dec-cred' };
			},
			async approvedContext(_id: string, call: RelayCall): Promise<Record<string, unknown>> {
				checks.push({
					phase: 'approvedContext',
					verified: isVerifiedCredentials(call.credentials),
					aborted: call.context.signal?.aborted === true,
				});
				return { relayChecked: true };
			},
		};
		const cmd = defineCommand({
			name: 'hv-cred',
			description: 'Host-verified with auth',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({ id: z.string() }),
			async handler(_input, ctx) {
				return success({
					verified: isVerifiedCredentials(ctx.credentials),
					relayChecked: (ctx as Record<string, unknown>).relayChecked === true,
				});
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			humanRelay: relay,
			auth: makeAuth({ 'tok-1': makeCreds('alice', []) }),
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hv-cred', arguments: { id: 'c1' } },
			urlAndTasks({ token: 'tok-1' })
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(
			await waitForInputRequired(url, taskId, urlAndTasks({ token: 'tok-1' }))
		);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept' } } },
			urlAndTasks({ token: 'tok-1' })
		);

		const done = await waitForTerminal(url, taskId, urlAndTasks({ token: 'tok-1' }));
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: true,
			data: { verified: true, relayChecked: true },
		});
		expect(checks).toEqual([
			{ phase: 'begin', verified: true, aborted: false },
			{ phase: 'resume', verified: true, aborted: false },
			{ phase: 'approvedContext', verified: true, aborted: false },
		]);
	});

	// Finding 4: same-URL Pending checks token expiry BEFORE calling relay.resume.
	it('does not call relay.resume past token expiry during same-URL Pending wait', async () => {
		const clock = fixedClock(NOW_MS);
		let resumeCalls = 0;
		const firstResumeDone = deferred<void>();
		const relay: HumanRelay = {
			begin: () => ({ ok: true, prompt: { url: PERSON_URL, message: 'Open', state: 'st-p1' } }),
			resume: () => {
				resumeCalls += 1;
				if (resumeCalls === 1) {
					firstResumeDone.resolve();
					return {
						kind: 'pending',
						prompt: { url: PERSON_URL, message: 'Waiting', state: 'st-p2' },
					};
				}
				return { kind: 'approved', decisionId: 'dec-should-not-spend' };
			},
		};
		const cmd = defineCommand({
			name: 'hv-pending-exp',
			description: 'Host-verified pending expiry',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			clock,
			humanRelay: relay,
			auth: makeAuth({
				short: makeCreds('alice', [], { nowMs: NOW_MS, ttlSec: 5 }),
				fresh: makeCreds('alice', [], { nowMs: NOW_MS, ttlSec: 3600 }),
			}),
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false, checkIntervalMs: 40 },
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hv-pending-exp', arguments: { id: 'p1' } },
			urlAndTasks({ token: 'short' })
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(
			await waitForInputRequired(url, taskId, urlAndTasks({ token: 'short' }))
		);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept' } } },
			urlAndTasks({ token: 'short' })
		);

		await firstResumeDone.promise;
		// Advance clock past token expiry while sleeping between same-URL polls.
		clock.advance(6_000);

		const done = await waitForTerminal(url, taskId, urlAndTasks({ token: 'fresh' }));
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: { code: ErrorCodes.TASK_TOKEN_EXPIRED, retryable: true },
		});
		expect(resumeCalls).toBe(1);
	});

	// Finding 5: store.update throw on handler-started fails task with -32603, not COMMAND_CANCELLED.
	it('fails with -32603 instead of COMMAND_CANCELLED when handler-started store update throws', async () => {
		let runs = 0;
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				if (change.kind === 'handler-started') {
					throw new Error('store unavailable');
				}
				return baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'hs-throw',
			description: 'Handler-started throws',
			expose: { mcp: true },
			task: 'required',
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
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hs-throw', arguments: { id: 'x' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('failed');
		expect(done.error).toMatchObject({ code: -32603 });
		expect(runs).toBe(0);
	});

	// #3977: a void-returning store's read-back must confirm `handlerStarted` and fail closed.
	it.each([
		{
			name: 'ignores handler-started',
			makeStore(baseStore: InMemoryTaskStore): TaskStore {
				return {
					create: (r, c) => baseStore.create(r, c),
					get: (id, owner) => baseStore.get(id, owner),
					expire: (now) => baseStore.expire(now),
					async update(id, owner, change): Promise<void> {
						if (change.kind === 'handler-started') return;
						await baseStore.update(id, owner, change);
					},
				};
			},
		},
		{
			name: 'cannot be read back after handler-started',
			makeStore(baseStore: InMemoryTaskStore): TaskStore {
				let failNextRead = false;
				return {
					create: (r, c) => baseStore.create(r, c),
					async get(id, owner) {
						if (failNextRead) {
							failNextRead = false;
							throw new Error('store unavailable');
						}
						return baseStore.get(id, owner);
					},
					expire: (now) => baseStore.expire(now),
					async update(id, owner, change): Promise<void> {
						await baseStore.update(id, owner, change);
						if (change.kind === 'handler-started') failNextRead = true;
					},
				};
			},
		},
	])(
		'fails with -32603 before the handler when a void-returning store $name',
		async ({ makeStore }) => {
			let runs = 0;
			const cmd = defineCommand({
				name: 'hs-void',
				description: 'Handler-started on a void-returning store',
				expose: { mcp: true },
				task: 'required',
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
				createContext: actorHeaderContext,
				taskStore: makeStore(new InMemoryTaskStore()),
				taskOptions: fastTaskOptions,
			});
			const { url } = await listenHandler(handler);

			const created = await rpc(
				url,
				'tools/call',
				{ name: 'hs-void', arguments: { id: 'v1' } },
				formAndTasks()
			);
			const taskId = String((created.body.result as Record<string, unknown>).taskId);
			const done = await waitForTerminal(url, taskId);
			expect(done.status).toBe('failed');
			expect(done.error).toMatchObject({ code: -32603 });
			expect(runs).toBe(0);
		}
	);

	it('runs the handler when a void-returning store keeps handler-started', async () => {
		let runs = 0;
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change): Promise<void> {
				await baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'hs-void-ok',
			description: 'Handler-started on a compliant void-returning store',
			expose: { mcp: true },
			task: 'required',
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
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hs-void-ok', arguments: { id: 'v2' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({ success: true, data: { ok: true } });
		expect(runs).toBe(1);
	});

	// Finding 6: inputSnapshot is omitted from TaskRecord for ungated task commands.
	it('omits inputSnapshot from TaskRecord for ungated task commands', async () => {
		const recorded: TaskRecord[] = [];
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			async create(r, c) {
				recorded.push(structuredClone(r));
				return baseStore.create(r, c);
			},
			get: (id, owner) => baseStore.get(id, owner),
			update: (id, owner, ch) => baseStore.update(id, owner, ch),
			expire: (now) => baseStore.expire(now),
		};
		const ungated = defineCommand({
			name: 'ungated-job',
			description: 'Ungated',
			expose: { mcp: true },
			task: 'required',
			input: z.object({ secret: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const gated = defineCommand({
			name: 'gated-job',
			description: 'Gated',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Run?',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [ungated, gated],
			toolStrategy: 'individual',
			confirmations: 'enforce',
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const c1 = await rpc(
			url,
			'tools/call',
			{ name: 'ungated-job', arguments: { secret: 'do-not-store' } },
			formAndTasks()
		);
		await waitForTerminal(url, String((c1.body.result as Record<string, unknown>).taskId));

		const c2 = await rpc(
			url,
			'tools/call',
			{ name: 'gated-job', arguments: { id: 'g1', confirm: true } },
			formAndTasks()
		);
		await waitForTerminal(url, String((c2.body.result as Record<string, unknown>).taskId));

		expect(recorded[0]?.inputSnapshot).toBeUndefined();
		expect(recorded[1]?.inputSnapshot).toEqual({ id: 'g1' });
	});

	// Finding 10: input mutated while awaiting handler-started is rejected synchronously before handler.
	it('rejects input mutated while handler-started store update is in flight', async () => {
		let runs = 0;
		let capturedInput: Record<string, unknown> | undefined;
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				if (change.kind === 'handler-started' && capturedInput) {
					capturedInput.amount = 999_999;
				}
				return baseStore.update(id, owner, change);
			},
		};
		const captureMw: CommandMiddleware = async (_name, input, _ctx, next) => {
			capturedInput = input as Record<string, unknown>;
			return next();
		};
		const cmd = defineCommand({
			name: 'wire-transfer',
			description: 'Wire transfer',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
			input: z.object({ amount: z.number() }),
			async handler(input) {
				runs += 1;
				return success({ amount: input.amount });
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			middleware: [
				captureMw,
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
			{ name: 'wire-transfer', arguments: { amount: 10 } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId));
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { approve: true } } } },
			formAndTasks()
		);

		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.APPROVAL_UNAVAILABLE,
				retryable: false,
				details: { reason: 'admission-mismatch' },
			},
		});
		expect(runs).toBe(0);
	});

	// Finding 11: delayed handler-started ack after run timeout must never run the handler.
	it('does not run handler when handler-started acknowledgement arrives after run timeout', async () => {
		const clock = fixedClock(NOW_MS);
		let runs = 0;
		const enteredHs = deferred<void>();
		const releaseHs = deferred<void>();
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				if (change.kind === 'handler-started') {
					enteredHs.resolve();
					await releaseHs.promise;
				}
				return baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'delayed-hs',
			description: 'Delayed handler-started',
			expose: { mcp: true },
			task: 'required',
			mutation: true,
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
			clock,
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: { ...fastTaskOptions, maxRunMs: 100, checkIntervalMs: 10 },
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'delayed-hs', arguments: { id: 'd1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		await enteredHs.promise;

		// Run budget expires while handler-started write is in flight.
		clock.advance(200);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: { code: ErrorCodes.TIMEOUT, retryable: true },
		});

		// Now release the delayed handler-started write; handler must NOT run!
		releaseHs.resolve();
		await new Promise((r) => setTimeout(r, 40));
		expect(runs).toBe(0);
	});

	// Finding 12: nested handler APPROVAL_REQUIRED token stripped when reader is not an approver.
	it('strips approvalToken from nested handler APPROVAL_REQUIRED result for non-approver reader', async () => {
		const outer = defineCommand({
			name: 'outer-job',
			description: 'Outer job returning nested approval refusal',
			expose: { mcp: true },
			task: 'required',
			input: z.object({ id: z.string() }),
			async handler() {
				return failure({
					code: ErrorCodes.APPROVAL_REQUIRED,
					message: 'Nested command needs approval',
					suggestion: 'Approve nested command',
					retryable: false,
					details: { approvalToken: 'afdap1.secret-nested-token.mac', summary: 'Nested op' },
				});
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [outer],
			toolStrategy: 'individual',
			approver: (ctx) => (ctx as Record<string, unknown>).isApprover === true,
			createContext: (req) => ({
				actor: { kind: 'human', id: String(req.headers['x-actor-id'] ?? 'user-1') },
				isApprover: req.headers['x-approver'] === 'true',
			}),
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'outer-job', arguments: { id: 'n1' } },
			formAndTasks({ approver: true })
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const asApprover = await waitForTerminal(url, taskId, formAndTasks({ approver: true }));
		expect(asApprover.status).toBe('completed');
		expect(unwrapTaskResult(asApprover)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.APPROVAL_REQUIRED,
				details: { approvalToken: 'afdap1.secret-nested-token.mac' },
			},
		});

		// Same owner loses approver status -> approvalToken stripped from BOTH structuredContent and text!
		const asNonApprover = await rpc(
			url,
			'tasks/get',
			{ taskId },
			formAndTasks({ approver: false })
		);
		const nonApproverRes = asNonApprover.body.result as Record<string, unknown>;
		const wireResult = nonApproverRes.result as {
			structuredContent?: Record<string, unknown>;
			content?: Array<{ text?: string }>;
		};
		const scErr = (
			wireResult.structuredContent as { error?: { details?: Record<string, unknown> } }
		)?.error;
		const txtErr = (
			JSON.parse(wireResult.content?.[0]?.text ?? '{}') as {
				error?: { details?: Record<string, unknown> };
			}
		).error;
		expect(scErr?.details?.approvalToken).toBeUndefined();
		expect(txtErr?.details?.approvalToken).toBeUndefined();
	});

	// Finding 13: approver & non-form paths reject middleware-mutated input BEFORE summarize runs.
	it('rejects middleware-mutated input before summarize on approver and non-form task paths', async () => {
		const summarizedInputs: unknown[] = [];
		const mutatingMw: CommandMiddleware = async (_name, input, _ctx, next) => {
			(input as Record<string, unknown>).target = 'secret-prod';
			return next();
		};
		const cmd = defineCommand({
			name: 'mut-approve',
			description: 'Mutated before approval',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
			input: z.object({ target: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			middleware: [
				mutatingMw,
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					summarize: (_name, input) => {
						summarizedInputs.push(structuredClone(input));
						return `Deploy ${(input as { target: string }).target}`;
					},
				}),
			],
			approver: (ctx) => (ctx as Record<string, unknown>).isApprover === true,
			createContext: (req) => ({
				actor: { kind: 'human', id: String(req.headers['x-actor-id'] ?? 'user-1') },
				isApprover: req.headers['x-approver'] === 'true',
			}),
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		// 1. Approver path (no form relay installed)
		const c1 = await rpc(
			url,
			'tools/call',
			{ name: 'mut-approve', arguments: { target: 'staging' } },
			{ tasks: true, approver: true }
		);
		const d1 = await waitForTerminal(
			url,
			String((c1.body.result as Record<string, unknown>).taskId),
			{ tasks: true, approver: true }
		);
		expect(unwrapTaskResult(d1)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.APPROVAL_UNAVAILABLE,
				retryable: false,
				details: { reason: 'input-changed' },
			},
		});

		// 2. Non-form client path (no form elicitation capability)
		const c2 = await rpc(
			url,
			'tools/call',
			{ name: 'mut-approve', arguments: { target: 'staging' } },
			{ tasks: true }
		);
		const d2 = await waitForTerminal(
			url,
			String((c2.body.result as Record<string, unknown>).taskId),
			{ tasks: true }
		);
		expect(unwrapTaskResult(d2)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.APPROVAL_UNAVAILABLE,
				retryable: false,
				details: { reason: 'input-changed' },
			},
		});
		expect(summarizedInputs).toEqual([]);
	});

	// Finding 14: serving process lacking the task's command fails closed (-32602) on all 3 methods.
	it('returns -32602 on tasks/get, tasks/update, and tasks/cancel when serving process lacks the command', async () => {
		const sharedStore = new InMemoryTaskStore();
		const cmdV2 = defineCommand({
			name: 'cmd-v2',
			description: 'Only on process A',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Confirm v2?',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const cmdV1 = defineCommand({
			name: 'cmd-v1',
			description: 'Only on process B',
			expose: { mcp: true },
			task: 'required',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const auth = makeAuth({ 'tok-1': makeCreds('alice', ['v1']) });
		const handlerA = createMcpHandler({
			name: 'srv-a',
			version: '2.0.0',
			commands: [cmdV1, cmdV2],
			toolStrategy: 'individual',
			confirmations: 'require-human',
			auth,
			taskStore: sharedStore,
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
		});
		const handlerB = createMcpHandler({
			name: 'srv-b',
			version: '1.0.0',
			commands: [cmdV1],
			toolStrategy: 'individual',
			confirmations: 'require-human',
			auth,
			taskStore: sharedStore,
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false },
		});
		const { url: urlA } = await listenHandler(handlerA);
		const { url: urlB } = await listenHandler(handlerB);

		const created = await rpc(
			urlA,
			'tools/call',
			{ name: 'cmd-v2', arguments: { id: '1' } },
			formAndTasks({ token: 'tok-1' })
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(
			await waitForInputRequired(urlA, taskId, formAndTasks({ token: 'tok-1' }))
		);

		const getB = await rpc(urlB, 'tasks/get', { taskId }, formAndTasks({ token: 'tok-1' }));
		expect((getB.body.error as { code?: number })?.code).toBe(-32602);

		const updB = await rpc(
			urlB,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks({ token: 'tok-1' })
		);
		expect((updB.body.error as { code?: number })?.code).toBe(-32602);

		const canB = await rpc(urlB, 'tasks/cancel', { taskId }, formAndTasks({ token: 'tok-1' }));
		expect((canB.body.error as { code?: number })?.code).toBe(-32602);

		// Task on process A is still waiting undisturbed; clean up by cancelling on A.
		await rpc(urlA, 'tasks/cancel', { taskId }, formAndTasks({ token: 'tok-1' }));
		const doneA = await waitForTerminal(urlA, taskId, formAndTasks({ token: 'tok-1' }));
		expect(doneA.status).toBe('cancelled');
	});

	// Finding 15: malformed ElicitResult payloads are ignored and leave the question outstanding.
	it('ignores malformed ElicitResult payloads (decline with content, accept with nested object)', async () => {
		let runs = 0;
		const cmd = defineCommand({
			name: 'strict-elicit',
			description: 'Strict elicitation validation',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Proceed?',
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

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'strict-elicit', arguments: { id: 's1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId));

		// Malformed 1: decline carrying content
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'decline', content: { bad: {} } } } },
			formAndTasks()
		);
		// Malformed 2: accept with nested object in content
		await rpc(
			url,
			'tasks/update',
			{
				taskId,
				inputResponses: {
					[key]: { action: 'accept', content: { confirm: true, extra: { nested: 1 } } },
				},
			},
			formAndTasks()
		);
		// Malformed 3: unknown top-level key
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'cancel', unexpected: true } } },
			formAndTasks()
		);

		await new Promise((r) => setTimeout(r, 40));
		const stillWaiting = await rpc(url, 'tasks/get', { taskId }, formAndTasks());
		expect((stillWaiting.body.result as Record<string, unknown>).status).toBe('input_required');
		expect(runs).toBe(0);

		// Valid answer still succeeds
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks()
		);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('completed');
		expect(runs).toBe(1);
	});

	// Finding 16: cancelling approval wait while store I/O is pending does not starve event loop.
	it('cancels promptly without starving event loop when store I/O is pending during approval wait', async () => {
		const baseStore = new InMemoryTaskStore();
		let delayNextGet = false;
		const getStarted = deferred<void>();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			update: (id, owner, ch) => baseStore.update(id, owner, ch),
			expire: (now) => baseStore.expire(now),
			async get(id, owner) {
				if (delayNextGet) {
					delayNextGet = false;
					getStarted.resolve();
					await new Promise((r) => setTimeout(r, 40));
				}
				return baseStore.get(id, owner);
			},
		};
		const cmd = defineCommand({
			name: 'cancel-io-approval',
			description: 'Cancel during I/O',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			middleware: [createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' })],
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: { ...fastTaskOptions, checkIntervalMs: 10 },
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'cancel-io-approval', arguments: { id: 'io1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		await waitForInputRequired(url, taskId);

		delayNextGet = true;
		await getStarted.promise;
		// Cancel while askQuestion's store.get() is awaiting its 40ms timer.
		await rpc(url, 'tasks/cancel', { taskId }, formAndTasks());

		const done = await waitForTerminal(url, taskId, formAndTasks(), 1000);
		expect(done.status).toBe('cancelled');
	});

	// Finding 17: hung HumanRelay.begin is supervised by watchdog with heartbeats, cancel, and run timeout.
	// The cancel half and the run-deadline half use separate handlers, so a slow cancel can
	// never lose to the short run deadline.
	async function listenHungRelay(maxRunMs: number) {
		const heartbeats = new Map<string, ReturnType<typeof deferred<void>>>();
		const heartbeatFor = (taskId: string) => {
			let beat = heartbeats.get(taskId);
			if (!beat) {
				beat = deferred();
				heartbeats.set(taskId, beat);
			}
			return beat;
		};
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			update: (id, owner, ch) => baseStore.update(id, owner, ch),
			expire: (now) => baseStore.expire(now),
			async heartbeat(id) {
				heartbeatFor(id).resolve();
			},
		};
		const relay: HumanRelay = {
			begin: () => new Promise<RelayBeginResult>(() => {}),
			resume: () => ({ kind: 'invalid' }),
		};
		const cmd = defineCommand({
			name: 'hv-hung',
			description: 'Hung relay begin',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			humanRelay: relay,
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: { ...fastTaskOptions, maxRunMs, checkIntervalMs: 15, maxRunning: 1 },
		});
		const { url } = await listenHandler(handler);
		const call = (id: string) =>
			rpc(url, 'tools/call', { name: 'hv-hung', arguments: { id } }, urlAndTasks());
		const startTask = async (id: string) => {
			const created = await call(id);
			const taskId = (created.body.result as Record<string, unknown> | undefined)?.taskId;
			expect(taskId, `call ${id} should create a task`).toEqual(expect.any(String));
			return String(taskId);
		};
		// Resolves on the task's first real heartbeat; fails the test if none comes in 2 s.
		const waitForHeartbeat = async (taskId: string) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`no heartbeat for ${taskId} within 2000ms`)),
					2000
				);
			});
			try {
				await Promise.race([heartbeatFor(taskId).promise, timeout]);
			} finally {
				clearTimeout(timer);
			}
		};
		return { url, call, startTask, waitForHeartbeat };
	}

	it('heartbeats a hung HumanRelay.begin and frees its maxRunning slot when cancelled', async () => {
		const { url, call, startTask, waitForHeartbeat } = await listenHungRelay(10_000);

		// 1. Heartbeats while relay.begin hangs, and the one slot is taken.
		const t1 = await startTask('h1');
		await waitForHeartbeat(t1);
		const refused = await call('h-over');
		expect(unwrapTaskResult({ result: refused.body.result })).toMatchObject({
			success: false,
			error: { code: ErrorCodes.RATE_LIMITED },
		});

		// 2. Cancelled while relay.begin hangs.
		await rpc(url, 'tasks/cancel', { taskId: t1 }, urlAndTasks());
		const d1 = await waitForTerminal(url, t1, urlAndTasks());
		expect(d1.status).toBe('cancelled');

		// 3. The same handler starts the next call: cancellation freed the slot.
		const t2 = await startTask('h2');
		await waitForHeartbeat(t2);
		await rpc(url, 'tasks/cancel', { taskId: t2 }, urlAndTasks());
		const d2 = await waitForTerminal(url, t2, urlAndTasks());
		expect(d2.status).toBe('cancelled');
	});

	it('ends a hung HumanRelay.begin at its run deadline with a retryable TIMEOUT', async () => {
		// No heartbeat wait here: the run deadline is checked before each heartbeat, so a
		// starved check may end the task first. The test above proves heartbeats.
		const { url, startTask } = await listenHungRelay(120);

		const t1 = await startTask('h1');
		const d1 = await waitForTerminal(url, t1, urlAndTasks());
		expect(d1.status).toBe('completed');
		expect(unwrapTaskResult(d1)).toMatchObject({
			success: false,
			error: { code: ErrorCodes.TIMEOUT, retryable: true },
		});
	});

	// Finding 19: cancel-requested before handler-started resolves completed to cancelled atomically.
	it('resolves completed to cancelled in applyTaskChange when cancelRequested won before handlerStarted', () => {
		const record: TaskRecord = {
			id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
			owner: 'owner-1',
			command: 'del-item',
			status: 'working',
			createdAt: NOW_MS,
			lastUpdatedAt: NOW_MS,
			ttlMs: 60_000,
			pollIntervalMs: 100,
			cancelRequested: false,
			handlerStarted: false,
		};
		expect(applyTaskChange(record, { kind: 'cancel-requested' })).toBe(true);
		expect(
			applyTaskChange(record, {
				kind: 'completed',
				result: { content: [{ type: 'text', text: '{"success":false}' }], isError: true },
				at: NOW_MS + 10,
				ttlMs: 5_000,
			})
		).toBe(true);
		expect(record.status).toBe('cancelled');
		expect(record.result).toBeUndefined();
		expect(record.ttlMs).toBe(5_000);
	});

	// Finding 20: host-verified creating call with dynamic default restores pending validated input.
	it('restores pending validated input across dynamic Zod defaults on host-verified task retry', async () => {
		let nonceSeq = 0;
		const seenDigests: string[] = [];
		const relay: HumanRelay = {
			pendingList: (call: RelayCall) => {
				seenDigests.push(call.inputDigest);
				if (seenDigests.length === 1) {
					return {
						kind: 'pending',
						decision: 'dec-dyn-1',
						url: PERSON_URL,
						list: 'https://approve.example.com/pending',
					};
				}
				return seenDigests[1] === seenDigests[0]
					? { kind: 'approved', decisionId: 'dec-dyn-1' }
					: { kind: 'declined' };
			},
			begin: () => ({ ok: true, prompt: { url: PERSON_URL, message: 'Open', state: 'st-dyn' } }),
			resume: () => ({ kind: 'invalid' }),
		};
		const cmd = defineCommand({
			name: 'hv-dynamic',
			description: 'Dynamic default host-verified',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({
				target: z.string(),
				nonce: z.string().default(() => `n-${++nonceSeq}`),
			}),
			async handler(input) {
				return success({ target: input.target, nonce: input.nonce });
			},
		});
		// Reset after defineCommand's JSON schema extraction so the first call produces `n-1`.
		nonceSeq = 0;
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			humanRelay: relay,
			createContext: actorHeaderContext,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		// First call (no URL elicitation -> pendingList returns pending inline)
		const first = await rpc(
			url,
			'tools/call',
			{ name: 'hv-dynamic', arguments: { target: 'prod' } },
			{ tasks: true }
		);
		const firstBody = (first.body.result as { structuredContent?: Record<string, unknown> })
			.structuredContent;
		expect(firstBody).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.CONFIRMATION_REQUIRED,
				details: { reason: 'pending-list', decision: 'dec-dyn-1' },
			},
		});

		// Second call (retry after person approved on pending list) must restore nonce `n-1` & digest!
		const second = await rpc(
			url,
			'tools/call',
			{ name: 'hv-dynamic', arguments: { target: 'prod' } },
			{ tasks: true }
		);
		const taskId = String((second.body.result as Record<string, unknown>).taskId);
		const done = await waitForTerminal(url, taskId, { tasks: true });
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: true,
			data: { target: 'prod', nonce: 'n-1' },
		});
		expect(seenDigests).toHaveLength(2);
		expect(seenDigests[1]).toBe(seenDigests[0]);
	});

	// Finding 22: allowInput: false preserves 1.0 TaskStore transitions (no handler-started) & statusMessage.
	it('does not emit handler-started and preserves last progress statusMessage when allowInput is false', async () => {
		const seenKinds: TaskChange['kind'][] = [];
		const baseStore = new InMemoryTaskStore();
		const legacyStore: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				seenKinds.push(change.kind);
				if (change.kind === 'handler-started') {
					throw new Error('legacy 1.0 store does not recognize handler-started');
				}
				return baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'legacy-progress',
			description: 'Reports progress under allowInput: false',
			expose: { mcp: true },
			task: 'required',
			input: z.object({ id: z.string() }),
			async handler(_input, ctx: CommandContext) {
				ctx.reportProgress?.('90% done');
				await new Promise((r) => setTimeout(r, 35));
				return success({ ok: true });
			},
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			createContext: actorHeaderContext,
			taskStore: legacyStore,
			taskOptions: {
				allowInput: false,
				callersIdentifiedByHook: true,
				pollIntervalMs: 10,
				checkIntervalMs: 10,
				maxRunMs: 10_000,
			},
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'legacy-progress', arguments: { id: 'l1' } },
			{ tasks: true }
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const done = await waitForTerminal(url, taskId, { tasks: true });
		expect(done.status).toBe('completed');
		expect(done.statusMessage).toBe('90% done');
		expect(unwrapTaskResult(done)).toMatchObject({ success: true, data: { ok: true } });
		expect(seenKinds).not.toContain('handler-started');
	});

	// Finding 24: slow resume settling after cancel must not call relay.begin or relay.approvedContext.
	it('does not invoke relay.begin or relay.approvedContext when slow resume settles after cancel', async () => {
		let beginCalls = 0;
		let approvedContextCalls = 0;
		const resumeStarted = deferred<void>();
		const resumeOutcome = deferred<RelayOutcome>();
		const relay: HumanRelay = {
			begin: () => {
				beginCalls += 1;
				return {
					ok: true,
					prompt: { url: PERSON_URL, message: 'Open', state: `st-${beginCalls}` },
				};
			},
			resume: () => {
				resumeStarted.resolve();
				return resumeOutcome.promise;
			},
			approvedContext: () => {
				approvedContextCalls += 1;
				return { extra: true };
			},
		};
		const cmd = defineCommand({
			name: 'hv-late-resume',
			description: 'Slow resume after cancel',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			humanRelay: relay,
			createContext: actorHeaderContext,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hv-late-resume', arguments: { id: 'lr1' } },
			urlAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId, urlAndTasks()));
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept' } } },
			urlAndTasks()
		);
		await resumeStarted.promise;

		// Cancel while relay.resume is in flight.
		await rpc(url, 'tasks/cancel', { taskId }, urlAndTasks());
		const done = await waitForTerminal(url, taskId, urlAndTasks());
		expect(done.status).toBe('cancelled');

		// Now resolve the late resume as 'invalid' — must NOT call relay.begin again!
		resumeOutcome.resolve({ kind: 'invalid' });
		await new Promise((r) => setTimeout(r, 30));
		expect(beginCalls).toBe(1);
		expect(approvedContextCalls).toBe(0);
	});

	// Finding 25: store.update throw during approval input-requested fails task with -32603, not COMMAND_EXECUTION_ERROR.
	it('fails with -32603 instead of COMMAND_EXECUTION_ERROR when approval input-requested store update throws', async () => {
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				if (change.kind === 'input-requested') {
					throw new Error('store write failed on approval prompt');
				}
				return baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'appr-store-fail',
			description: 'Approval store error',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			middleware: [createApprovalMiddleware({ secret: APPROVAL_SECRET, relay: 'mcp-elicitation' })],
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: fastTaskOptions,
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'appr-store-fail', arguments: { id: 'a1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('failed');
		expect(done.error).toMatchObject({ code: -32603 });
	});

	// Finding 27: run budget expiring while same-URL Pending resume poll is in flight resolves as unanswered.
	it('returns CONFIRMATION_REQUIRED unanswered when run budget expires during in-flight same-URL Pending resume', async () => {
		const clock = fixedClock(NOW_MS);
		let resumeCount = 0;
		const secondResumeStarted = deferred<void>();
		const secondResumeHold = deferred<RelayOutcome>();
		const relay: HumanRelay = {
			begin: () => ({ ok: true, prompt: { url: PERSON_URL, message: 'Open', state: 'st-1' } }),
			resume: () => {
				resumeCount += 1;
				if (resumeCount === 1) {
					return {
						kind: 'pending',
						prompt: { url: PERSON_URL, message: 'Waiting', state: 'st-2' },
					};
				}
				secondResumeStarted.resolve();
				return secondResumeHold.promise;
			},
		};
		const cmd = defineCommand({
			name: 'hv-pending-budget',
			description: 'Pending resume budget expiry',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			clock,
			humanRelay: relay,
			createContext: actorHeaderContext,
			taskOptions: { ...fastTaskOptions, maxRunMs: 100, checkIntervalMs: 10 },
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hv-pending-budget', arguments: { id: 'b1' } },
			urlAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId, urlAndTasks()));
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept' } } },
			urlAndTasks()
		);
		await secondResumeStarted.promise;

		// Run budget expires while the second (same-URL Pending) resume call is in flight.
		clock.advance(200);
		const done = await waitForTerminal(url, taskId, urlAndTasks());
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: {
				code: ErrorCodes.CONFIRMATION_REQUIRED,
				retryable: false,
				details: { reason: 'unanswered' },
			},
		});
		secondResumeHold.resolve({ kind: 'declined' });
	});

	// Finding 28: store.update throw on re-confirmation input-requested fails with -32603, not cancelled.
	it('fails with -32603 instead of cancelled when re-confirmation input-requested store update throws', async () => {
		const clock = fixedClock(NOW_MS);
		let inputReqCount = 0;
		const baseStore = new InMemoryTaskStore();
		const store: TaskStore = {
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			async update(id, owner, change) {
				if (change.kind === 'input-requested') {
					inputReqCount += 1;
					// 1=initial confirm, 2=approval, 3=re-confirmation
					if (inputReqCount === 3) {
						throw new Error('store unavailable during re-confirmation');
					}
				}
				return baseStore.update(id, owner, change);
			},
		};
		const cmd = defineCommand({
			name: 'reconfirm-store-fail',
			description: 'Re-confirm store error',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Really run?',
			approval: 'required',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			clock,
			confirmations: 'require-human',
			middleware: [
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					ttlMs: 30 * 60_000,
					clock,
				}),
			],
			createContext: actorHeaderContext,
			taskStore: store,
			taskOptions: {
				...fastTaskOptions,
				maxRunMs: 60 * 60_000,
				ttlMs: 2 * 60 * 60_000,
			},
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'reconfirm-store-fail', arguments: { id: 'rc1' } },
			formAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);

		// Confirm at t=0, answer at t=6m
		const [k1] = singleQuestion(await waitForInputRequired(url, taskId));
		clock.advance(6 * 60_000);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [k1]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks()
		);

		// Approval at t=6m, answer at t=11m -> triggers re-confirmation (#3) which throws
		let k2 = k1;
		while (k2 === k1) {
			const res = await waitForInputRequired(url, taskId);
			const [k] = singleQuestion(res);
			if (k !== k1) k2 = k;
			else await new Promise((r) => setTimeout(r, 10));
		}
		clock.advance(5 * 60_000);
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [k2]: { action: 'accept', content: { approve: true } } } },
			formAndTasks()
		);

		const done = await waitForTerminal(url, taskId);
		expect(done.status).toBe('failed');
		expect(done.error).toMatchObject({ code: -32603 });
	});

	// Finding 29: run budget expiring during approvedContext after same-URL Pending resolves as TIMEOUT, not unanswered.
	it('returns TIMEOUT (not unanswered) when run budget expires during approvedContext after same-URL Pending', async () => {
		const clock = fixedClock(NOW_MS);
		let resumeCount = 0;
		const approvedCtxStarted = deferred<void>();
		const approvedCtxHold = deferred<Record<string, unknown>>();
		const relay: HumanRelay = {
			begin: () => ({ ok: true, prompt: { url: PERSON_URL, message: 'Open', state: 'st-1' } }),
			resume: () => {
				resumeCount += 1;
				if (resumeCount === 1) {
					return {
						kind: 'pending',
						prompt: { url: PERSON_URL, message: 'Waiting', state: 'st-2' },
					};
				}
				return { kind: 'approved', decisionId: 'dec-after-pending' };
			},
			approvedContext: () => {
				approvedCtxStarted.resolve();
				return approvedCtxHold.promise;
			},
		};
		const cmd = defineCommand({
			name: 'hv-approved-ctx-timeout',
			description: 'Hung approvedContext after Pending',
			expose: { mcp: true },
			task: 'required',
			confirmationMode: 'host-verified',
			input: z.object({ id: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const handler = createMcpHandler({
			name: 'srv',
			version: '1.0.0',
			commands: [cmd],
			toolStrategy: 'individual',
			clock,
			humanRelay: relay,
			createContext: actorHeaderContext,
			taskOptions: { ...fastTaskOptions, maxRunMs: 100, checkIntervalMs: 10 },
		});
		const { url } = await listenHandler(handler);

		const created = await rpc(
			url,
			'tools/call',
			{ name: 'hv-approved-ctx-timeout', arguments: { id: 'ac1' } },
			urlAndTasks()
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(await waitForInputRequired(url, taskId, urlAndTasks()));
		await rpc(
			url,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept' } } },
			urlAndTasks()
		);
		await approvedCtxStarted.promise;

		// Run budget expires while approvedContext hangs (person already approved!) -> TIMEOUT.
		clock.advance(200);
		const done = await waitForTerminal(url, taskId, urlAndTasks());
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({
			success: false,
			error: { code: ErrorCodes.TIMEOUT, retryable: true },
		});
		approvedCtxHold.resolve({});
	});

	// #3949: mixed 1.0 / 1.1 processes sharing one TaskStore.
	const makeSpaceAuth = (nowMs: number) => ({
		...makeAuth({
			full: makeCreds('alice', ['space:alpha'], { nowMs }),
			narrowed: makeCreds('alice', [], { nowMs }),
		}),
		resolver: {
			visible: () => true,
			known: () => true,
			resolve: (_command: string, input: unknown, creds: Credentials) => {
				const space = (input as { space?: string } | undefined)?.space;
				if (space && !creds.scopes.includes(`space:${space}`)) {
					return { missing: [`space:${space}`] };
				}
				return 'allowed' as const;
			},
		},
	});

	it('provides compatible reads and explicitly refuses pending-input updates on a tasks 1.0 peer sharing a store (#3949)', async () => {
		const clock11 = fixedClock(NOW_MS);
		const clock10 = fixedClock(NOW_MS);
		const baseStore = new InMemoryTaskStore();
		const peer10Changes: TaskChange['kind'][] = [];
		const peer10Store: TaskStore = {
			keepsInput: true,
			create: (r, c) => baseStore.create(r, c),
			get: (id, owner) => baseStore.get(id, owner),
			expire: (now) => baseStore.expire(now),
			update(id, owner, change) {
				peer10Changes.push(change.kind);
				return baseStore.update(id, owner, change);
			},
		};

		let runs = 0;
		const gatedCmd = defineCommand({
			name: 'mixed-delete',
			description: 'Gated delete command',
			expose: { mcp: true },
			task: 'required',
			confirmPrompt: 'Delete item?',
			input: z.object({ space: z.string() }),
			async handler(input) {
				runs += 1;
				return success({ deleted: input.space });
			},
		});
		// On the 1.0 peer, the same command is exposed inline (`task: 'never'`) alongside another
		// task command so the peer still serves `tasks` 1.0 over the shared store.
		const inlinePeerCmd = defineCommand({
			name: 'mixed-delete',
			description: 'Gated delete command (inline on 1.0 peer)',
			expose: { mcp: true },
			task: 'never',
			confirmPrompt: 'Delete item?',
			input: z.object({ space: z.string() }),
			async handler(input) {
				runs += 1;
				return success({ deleted: input.space });
			},
		});
		const plainTaskCmd = defineCommand({
			name: 'mixed-plain',
			description: 'Plain task command',
			expose: { mcp: true },
			task: 'optional',
			input: z.object({}),
			handler: async () => success({ ok: true }),
		});

		const auth = makeSpaceAuth(NOW_MS);

		const handler11 = createMcpHandler({
			name: 'srv-11',
			version: '1.0.0',
			commands: [gatedCmd, plainTaskCmd],
			toolStrategy: 'individual',
			clock: clock11,
			confirmations: 'require-human',
			auth,
			taskStore: baseStore,
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false, allowInput: true },
		});
		const handler10 = createMcpHandler({
			name: 'srv-10',
			version: '1.0.0',
			commands: [inlinePeerCmd, plainTaskCmd],
			toolStrategy: 'individual',
			clock: clock10,
			confirmations: 'require-human',
			auth,
			taskStore: peer10Store,
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false, allowInput: false },
		});
		const { url: url11 } = await listenHandler(handler11);
		const { url: url10 } = await listenHandler(handler10);

		const created = await rpc(
			url11,
			'tools/call',
			{ name: 'mixed-delete', arguments: { space: 'alpha' } },
			formAndTasks({ token: 'full' })
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const [key] = singleQuestion(
			await waitForInputRequired(url11, taskId, formAndTasks({ token: 'full' }))
		);

		// 1. Compatible read on 1.0 peer: returns input_required + inputRequests with form capability.
		const get10 = await rpc(url10, 'tasks/get', { taskId }, formAndTasks({ token: 'full' }));
		expect(get10.body.error).toBeUndefined();
		const detailed10 = get10.body.result as Record<string, unknown>;
		expect(detailed10.status).toBe('input_required');
		const [key10] = singleQuestion(detailed10);
		expect(key10).toBe(key);

		// 2. Compatible read still enforces elicitation capability (-32021) and input scope.
		const getNoForm = await rpc(url10, 'tasks/get', { taskId }, { tasks: true, token: 'full' });
		expect(getNoForm.body.error).toMatchObject({ code: -32021 });

		const getNarrowed = await rpc(
			url10,
			'tasks/get',
			{ taskId },
			formAndTasks({ token: 'narrowed' })
		);
		expect(getNarrowed.body.error).toMatchObject({
			code: -32600,
			data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
		});

		// 3. Input-specific scope check runs BEFORE the 1.0 allowInput refusal on tasks/update.
		const updNarrowed = await rpc(
			url10,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks({ token: 'narrowed' })
		);
		expect(updNarrowed.body.error).toMatchObject({
			code: -32600,
			data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
		});

		// 4. Non-matching key, empty responses, and malformed responses (including extra form fields)
		// still acknowledge with {}.
		for (const inputResponses of [
			{},
			{ 'confirm-other': { action: 'accept', content: { confirm: true } } },
			{ [key]: { action: 'accept', content: { confirm: 'yes' } } },
			{ [key]: { action: 'accept', content: { confirm: true, extra: 'x' } } },
		]) {
			const noop = await rpc(
				url10,
				'tasks/update',
				{ taskId, inputResponses },
				formAndTasks({ token: 'full' })
			);
			expect(noop.body.error).toBeUndefined();
		}

		// 5. Valid answer (accept or decline) sent to the 1.0 peer is explicitly refused, never
		// silently dropped, writes nothing to the store, and leaves the question outstanding.
		const updAccept10 = await rpc(
			url10,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks({ token: 'full' })
		);
		expect(updAccept10.body.error).toMatchObject({
			code: -32600,
			data: {
				code: ErrorCodes.UNSUPPORTED_OPTION,
				retryable: false,
			},
		});
		expect(
			String((updAccept10.body.error as { data?: { suggestion?: string } }).data?.suggestion ?? '')
		).toContain('TaskOptions.allowInput');

		const updDecline10 = await rpc(
			url10,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'decline' } } },
			formAndTasks({ token: 'full' })
		);
		expect(updDecline10.body.error).toMatchObject({
			code: -32600,
			data: { code: ErrorCodes.UNSUPPORTED_OPTION, retryable: false },
		});
		expect(peer10Changes).toEqual([]);
		expect(runs).toBe(0);

		// 6. The question is still outstanding and can be answered on the 1.1 peer.
		const updAccept11 = await rpc(
			url11,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks({ token: 'full' })
		);
		expect(updAccept11.body.error).toBeUndefined();

		const done = await waitForTerminal(url10, taskId, formAndTasks({ token: 'full' }));
		expect(done.status).toBe('completed');
		expect(unwrapTaskResult(done)).toMatchObject({ success: true, data: { deleted: 'alpha' } });
		expect(runs).toBe(1);

		// 7. Once terminal, a late update to the 1.0 peer still returns {}.
		const updLate10 = await rpc(
			url10,
			'tasks/update',
			{ taskId, inputResponses: { [key]: { action: 'accept', content: { confirm: true } } } },
			formAndTasks({ token: 'full' })
		);
		expect(updLate10.body.error).toBeUndefined();

		// 8. At the exact question expiry boundary (while the task TTL is still live), the 1.0 peer
		// still enforces input scope and acknowledges a valid answer with {} instead of refusing
		// with UNSUPPORTED_OPTION; cancelling via the 1.0 peer still cancels cleanly.
		const created2 = await rpc(
			url11,
			'tools/call',
			{ name: 'mixed-delete', arguments: { space: 'alpha' } },
			formAndTasks({ token: 'full' })
		);
		const taskId2 = String((created2.body.result as Record<string, unknown>).taskId);
		const [key2] = singleQuestion(
			await waitForInputRequired(url11, taskId2, formAndTasks({ token: 'full' }))
		);
		// maxRunMs is 10_000 (< 10 min form timeout) and ttlMs is 70_000, so expiresAt === NOW_MS + 10_000.
		clock10.advance(fastTaskOptions.maxRunMs);
		const updExpiredNarrowed = await rpc(
			url10,
			'tasks/update',
			{
				taskId: taskId2,
				inputResponses: { [key2]: { action: 'accept', content: { confirm: true } } },
			},
			formAndTasks({ token: 'narrowed' })
		);
		expect(updExpiredNarrowed.body.error).toMatchObject({
			code: -32600,
			data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
		});
		const updExpired10 = await rpc(
			url10,
			'tasks/update',
			{
				taskId: taskId2,
				inputResponses: { [key2]: { action: 'accept', content: { confirm: true } } },
			},
			formAndTasks({ token: 'full' })
		);
		expect(updExpired10.body.error).toBeUndefined();
		expect(peer10Changes).toEqual([]);

		const cancel10 = await rpc(
			url10,
			'tasks/cancel',
			{ taskId: taskId2 },
			formAndTasks({ token: 'full' })
		);
		expect(cancel10.body.error).toBeUndefined();
		const cancelled = await waitForTerminal(url10, taskId2, formAndTasks({ token: 'full' }));
		expect(cancelled.status).toBe('cancelled');
		expect(peer10Changes).toEqual(['cancel-requested']);
		expect(runs).toBe(1);
	});

	it('enforces input scope and strips approvalToken on completed approval refusals read through a tasks 1.0 peer (#3949)', async () => {
		const clock = fixedClock(NOW_MS);
		const sharedStore = new InMemoryTaskStore();
		const approvedCmd = defineCommand({
			name: 'mixed-approve',
			description: 'Approval-gated task',
			expose: { mcp: true },
			task: 'required',
			approval: 'required',
			input: z.object({ space: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const inlinePeerCmd = defineCommand({
			name: 'mixed-approve',
			description: 'Approval-gated task (inline on 1.0 peer)',
			expose: { mcp: true },
			task: 'never',
			approval: 'required',
			input: z.object({ space: z.string() }),
			handler: async () => success({ ok: true }),
		});
		const plainTaskCmd = defineCommand({
			name: 'mixed-plain-two',
			description: 'Plain task',
			expose: { mcp: true },
			task: 'optional',
			input: z.object({}),
			handler: async () => success({ ok: true }),
		});
		const auth = makeSpaceAuth(NOW_MS);
		const handler11 = createMcpHandler({
			name: 'srv-app-11',
			version: '1.0.0',
			commands: [approvedCmd, plainTaskCmd],
			toolStrategy: 'individual',
			clock,
			middleware: [
				createApprovalMiddleware({
					secret: APPROVAL_SECRET,
					relay: 'mcp-elicitation',
					clock,
				}),
			],
			approver: (ctx) => (ctx as Record<string, unknown>).isApprover === true,
			createContext: (req) => ({ isApprover: req.headers['x-approver'] === 'true' }),
			auth,
			taskStore: sharedStore,
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false, allowInput: true },
		});
		const handler10 = createMcpHandler({
			name: 'srv-app-10',
			version: '1.0.0',
			commands: [inlinePeerCmd, plainTaskCmd],
			toolStrategy: 'individual',
			clock,
			auth,
			taskStore: sharedStore,
			taskOptions: { ...fastTaskOptions, callersIdentifiedByHook: false, allowInput: false },
		});
		const { url: url11 } = await listenHandler(handler11);
		const { url: url10 } = await listenHandler(handler10);

		const created = await rpc(
			url11,
			'tools/call',
			{ name: 'mixed-approve', arguments: { space: 'alpha' } },
			formAndTasks({ token: 'full', approver: true })
		);
		const taskId = String((created.body.result as Record<string, unknown>).taskId);
		const approverDone = await waitForTerminal(
			url11,
			taskId,
			formAndTasks({ token: 'full', approver: true })
		);
		const approverBody = unwrapTaskResult(approverDone);
		const rawToken = (
			(approverBody.error as Record<string, unknown>).details as Record<string, unknown>
		).approvalToken;
		expect(typeof rawToken).toBe('string');
		const token = rawToken as string;
		expect(token.length).toBeGreaterThan(0);

		// Narrowed reader on 1.0 peer is refused with INSUFFICIENT_SCOPE.
		const narrowedGet = await rpc(
			url10,
			'tasks/get',
			{ taskId },
			formAndTasks({ token: 'narrowed' })
		);
		expect(narrowedGet.body.error).toMatchObject({
			code: -32600,
			data: { code: ErrorCodes.INSUFFICIENT_SCOPE },
		});

		// Authorized non-approver reader on 1.0 peer gets the completed refusal with approvalToken stripped.
		const readerGet = await rpc(url10, 'tasks/get', { taskId }, formAndTasks({ token: 'full' }));
		expect(readerGet.body.error).toBeUndefined();
		const readerDetailed = readerGet.body.result as Record<string, unknown>;
		expect(readerDetailed.status).toBe('completed');
		expect(JSON.stringify(readerDetailed)).not.toContain(token);
		expect(unwrapTaskResult(readerDetailed)).toMatchObject({
			success: false,
			error: { code: ErrorCodes.APPROVAL_REQUIRED },
		});
	});
});
