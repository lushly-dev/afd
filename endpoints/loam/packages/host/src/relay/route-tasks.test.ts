/**
 * @fileoverview Hosted relay MCP Tasks suite (Mail F8d, tasks/spec.md §7.3, R-T1 through R-T8).
 *
 * Drives the real `createRelay` over HTTP against a real AFD MCP Tasks server (`createMcpHandler`
 * with `tasks` enabled) and scripted upstream answers for malformed/SSE/leak/timeout cases.
 */

import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import { type JournalRecord, success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import {
	APPROVAL_META_KEY,
	APPROVER_PROTOCOL,
	type ProjectV1,
	type WorkspaceAppV1,
} from '@lushly-dev/loam-kernel/mounted';
import type { ProjectionAppV1 } from '@lushly-dev/loam-manifest';
import { SERVER_LIMITS_V1, type ServerLimitsV1 } from '@lushly-dev/loam-manifest/server';
import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	CLIENT_CAPABILITIES_KEY,
	CLIENT_INFO_KEY,
	PROTOCOL_VERSION_KEY,
	TASKS_EXTENSION_ID,
} from './message.js';
import { RELAY_REFUSAL_HEADER } from './refusals.js';
import { createRelay, type Relay } from './route.js';
import { hashTaskId, RELAY_TASK_MAX_TTL_MS, RELAY_TASK_TABLE, type RelayTaskRow } from './tasks.js';

const ORIGIN = 'https://loam.test';
const WORKSPACE = 'acme';
const BEARER = 'tasks-relay-bearer-0123456789abcdef';

const ATLAS: ProjectV1 = {
	id: 'prj_atlas0000',
	workspace: WORKSPACE,
	slug: 'atlas',
	name: 'Atlas',
	icon: 'folder',
	status: 'active',
	access: { mode: 'workspace' },
	memberEpoch: 0,
	createdAt: 0,
	updatedAt: 0,
	createdBy: 'usr_ada',
	updatedBy: 'usr_ada',
};

const VAULT: ProjectV1 = {
	...ATLAS,
	id: 'prj_vault0000',
	slug: 'vault',
	name: 'Vault',
	access: { mode: 'restricted', members: ['usr_ada'] },
};

const MODERN_META = {
	[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
	[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
	[CLIENT_CAPABILITIES_KEY]: {},
};

const MODERN_TASKS_META = {
	[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
	[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
	[CLIENT_CAPABILITIES_KEY]: { extensions: { [TASKS_EXTENSION_ID]: {} } },
};

let fixture: Server;
let fixtureUrl = '';
let page: Server;
let pageUrl: URL;
let relay: Relay;
let taskStore: DataAdapter;
let now = 1_700_000_000_000;
let projects: ProjectV1[];
let callerGrants: ReadonlySet<string>;
let callerCalls: Array<{ app: string; commands: string[] }>;
let callerEnabled: boolean;
let enabled = true;
let releaseWaiters: Array<() => void> = [];
const sent: Array<{ method: string; headers: Record<string, string>; body: string }> = [];
const journal: JournalRecord[] = [];
let script:
	| ((body: string, init: RequestInit) => Promise<Response> | Response | undefined)
	| undefined;

const COMMANDS = [
	defineCommand({
		name: 'work-rebuild',
		description: 'Long-running index rebuild',
		mutation: true,
		task: 'optional',
		expose: { mcp: true, palette: true, agent: true },
		input: z.object({ mode: z.string().optional() }),
		async handler(input, context) {
			if (input.mode === 'wait') {
				await new Promise<void>((resolve) => {
					const done = () => resolve();
					releaseWaiters.push(done);
					context.signal?.addEventListener('abort', done, { once: true });
				});
			}
			return success({ rebuilt: true, mode: input.mode ?? 'fast' });
		},
	}),
	defineCommand({
		name: 'work-required',
		description: 'Task-only command',
		mutation: true,
		task: 'required',
		expose: { mcp: true, palette: true, agent: true },
		input: z.object({}),
		async handler() {
			return success({ required: true });
		},
	}),
	defineCommand({
		name: 'work-apps-task',
		description: 'Apps-only task command',
		mutation: true,
		task: 'optional',
		expose: { mcp: true, apps: true },
		input: z.object({}),
		async handler(_input, context) {
			await new Promise<void>((resolve) => {
				const done = () => resolve();
				releaseWaiters.push(done);
				context.signal?.addEventListener('abort', done, { once: true });
			});
			return success({ appTask: true });
		},
	}),
	defineCommand({
		name: 'work-previewed',
		description: 'Command with preview configured in entry',
		mutation: true,
		task: 'optional',
		expose: { mcp: true, palette: true },
		input: z.object({ id: z.string() }),
		async handler(input) {
			return success({ id: input.id });
		},
	}),
	defineCommand({
		name: 'work-preview-read',
		description: 'Preview read command',
		mutation: false,
		expose: { mcp: true, palette: true },
		input: z.object({ id: z.string() }),
		async handler(input) {
			return success({ id: input.id });
		},
	}),
	defineCommand({
		name: 'work-held',
		description: 'Approval-required command',
		mutation: true,
		approval: 'required',
		expose: { mcp: true, palette: true },
		input: z.object({ id: z.string() }),
		async handler(input) {
			return success({ sent: input.id });
		},
	}),
	defineCommand({
		name: 'work-plain',
		description: 'Non-task command',
		mutation: false,
		expose: { mcp: true, palette: true },
		input: z.object({}),
		async handler() {
			return success({ ok: true });
		},
	}),
];

async function recordingFetch(
	input: Parameters<typeof fetch>[0],
	init: RequestInit = {}
): Promise<Response> {
	const headers = Object.fromEntries(new Headers(init.headers).entries());
	const body = typeof init.body === 'string' ? init.body : '';
	sent.push({ method: init.method ?? 'GET', headers, body });
	const scripted = await script?.(body, init);
	if (scripted) return scripted;
	return fetch(input, init);
}

interface PageAnswer {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

function send(
	payload: unknown,
	options: { person?: string; path?: string; method?: string } = {}
): Promise<PageAnswer> {
	const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
	return new Promise((resolve, reject) => {
		const req = request(
			{
				hostname: pageUrl.hostname,
				port: pageUrl.port,
				path: options.path ?? '/mounts/work/mcp',
				method: options.method ?? 'POST',
				headers: {
					origin: ORIGIN,
					'content-type': 'application/json',
					'x-test-person': options.person ?? 'usr_ada',
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on('data', (c: Buffer) => chunks.push(c));
				res.on('end', () =>
					resolve({
						status: res.statusCode ?? 0,
						headers: res.headers,
						body: Buffer.concat(chunks).toString('utf8'),
					})
				);
			}
		);
		req.on('error', reject);
		req.end(text);
	});
}

async function open(
	options: {
		tasks?: boolean;
		projects?: string[];
		limits?: Partial<ServerLimitsV1>;
		store?: DataAdapter;
	} = {}
): Promise<void> {
	await relay?.close();
	taskStore = options.store ?? new MemoryAdapter();
	const entry = {
		instance: 'work',
		app: 'work',
		package: 'apps/work/',
		transport: 'http',
		prefix: 'work',
		route: 'mounts/work/mcp',
		...(options.tasks !== false ? { tasks: true } : {}),
		...(options.projects ? { projects: options.projects } : {}),
		commands: {
			'work-rebuild': { expose: { palette: true, agent: true } },
			'work-required': { expose: { palette: true, agent: true } },
			'work-apps-task': { expose: { apps: true } },
			'work-previewed': {
				expose: { palette: true },
				preview: { command: 'work-preview-read', input: ['id'] },
			},
			'work-preview-read': { expose: { palette: true } },
			'work-held': { expose: { palette: true } },
			'work-plain': { expose: { palette: true } },
		},
	} as unknown as ProjectionAppV1;

	relay = createRelay({
		origin: ORIGIN,
		workspace: WORKSPACE,
		limits: { ...SERVER_LIMITS_V1, ...options.limits },
		instances: [
			{
				entry,
				url: fixtureUrl,
				bearer: BEARER,
				manifest: async () =>
					({
						plugin: { id: 'work', kind: 'mounted' },
						app: { scope_levels: ['workspace', 'project'] },
					}) as never,
			},
		],
		session: async (incoming) => {
			const person = incoming.headers['x-test-person'];
			return typeof person === 'string' ? { person } : { refused: 'UNAUTHORIZED' };
		},
		membership: async (person) => ({
			mode: 'provider',
			members: new Map([
				['usr_ada', 'owner'],
				['usr_bo', 'member'],
			]).has(person)
				? new Map([[person, person === 'usr_ada' ? 'owner' : 'member']])
				: new Map(),
			digest: 'd',
		}),
		workspaceApp: async (instance) => {
			if (instance === 'work') {
				return {
					id: 'work',
					listed: 'g1',
					overrides: enabled ? {} : { enabled: false },
				} as WorkspaceAppV1;
			}
			if (instance === 'workapp') {
				return {
					id: 'workapp',
					listed: 'g1',
					overrides: callerEnabled ? {} : { enabled: false },
				} as WorkspaceAppV1;
			}
			return null;
		},
		projects: async () => projects,
		caller: async (instance) =>
			instance === 'workapp' ? { grants: callerGrants, calls: callerCalls } : undefined,
		taskStore,
		journal: async (rec) => journal.push(rec),
		fetch: recordingFetch as typeof fetch,
		scheduleDiscovery: false,
		clock: () => now,
	});
	await relay.catalogs.rediscover('work');
	sent.length = 0;
	journal.length = 0;
}

const taskCallBody = (
	command: string,
	input: Record<string, unknown> = {},
	extraMeta: Record<string, unknown> = {},
	id: number | string = 1
) => ({
	jsonrpc: '2.0',
	id,
	method: 'tools/call',
	params: {
		name: 'afd-call',
		arguments: { command, input },
		_meta: { ...MODERN_TASKS_META, ...extraMeta },
	},
});

const taskGetBody = (taskId: string, id: number | string = 2) => ({
	jsonrpc: '2.0',
	id,
	method: 'tasks/get',
	params: { taskId, _meta: MODERN_TASKS_META },
});

const taskCancelBody = (taskId: string, id: number | string = 3) => ({
	jsonrpc: '2.0',
	id,
	method: 'tasks/cancel',
	params: { taskId, _meta: MODERN_TASKS_META },
});

beforeAll(async () => {
	const handler = createMcpHandler({
		name: 'work-fixture',
		version: '1.0.0',
		commands: COMMANDS,
		host: '127.0.0.1',
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['work-rebuild'],
		createContext: () => ({ actor: { kind: 'service', id: 'loam-relay' } }),
		taskOptions: {
			maxRunMs: 3_600_000,
			ttlMs: 3_600_000,
			pollIntervalMs: 1_000,
			callersIdentifiedByHook: true,
		},
	});
	fixture = createServer((req, res) => {
		void handler(req, res);
	});
	await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
	fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;

	page = createServer((req, res) => {
		const rest = (req.url ?? '/').replace(/^\//, '').split(/[?#]/)[0] ?? '';
		void relay.handle(req, res, rest);
	});
	await new Promise<void>((resolve) => page.listen(0, '127.0.0.1', resolve));
	pageUrl = new URL(`http://127.0.0.1:${(page.address() as AddressInfo).port}`);
});

afterAll(async () => {
	for (const fn of releaseWaiters) fn();
	await relay?.close();
	if (page) await new Promise<void>((resolve) => page.close(() => resolve()));
	if (fixture) await new Promise<void>((resolve) => fixture.close(() => resolve()));
});

beforeEach(async () => {
	now = 1_700_000_000_000;
	projects = [ATLAS, VAULT];
	callerGrants = new Set(['calls']);
	callerCalls = [{ app: 'work', commands: ['work-apps-task'] }];
	callerEnabled = true;
	enabled = true;
	script = undefined;
	releaseWaiters = [];
	await open({ tasks: true });
});

afterEach(() => {
	for (const fn of releaseWaiters) fn();
	releaseWaiters = [];
	script = undefined;
});

describe('Hosted relay MCP Tasks (F8d §7.3, R-T1..R-T8)', () => {
	it('R-T1: accepts tasks/get and tasks/cancel only when tasks = true, validates params, and refuses tasks/update and all other tasks/*', async () => {
		// On tasks = true: tasks/update and tasks/list stay 400 MOUNT_METHOD_REFUSED.
		for (const method of ['tasks/update', 'tasks/list', 'tasks/delete']) {
			const res = await send({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: { taskId: 'abc', _meta: MODERN_TASKS_META },
			});
			expect(res.status).toBe(400);
			expect(res.headers[RELAY_REFUSAL_HEADER]).toBe('1');
			expect(JSON.parse(res.body).code).toBe('MOUNT_METHOD_REFUSED');
		}
		// Malformed taskId (empty, >128 chars, non-string) -> 400 REQUEST_INVALID.
		for (const badId of ['', 'a'.repeat(129), 42, null, undefined]) {
			const res = await send({
				jsonrpc: '2.0',
				id: 1,
				method: 'tasks/get',
				params: { taskId: badId, _meta: MODERN_TASKS_META },
			});
			expect(res.status).toBe(400);
			expect(JSON.parse(res.body).code).toBe('REQUEST_INVALID');
		}
		// Missing / invalid JSON-RPC id -> 400 REQUEST_INVALID.
		const noId = await send({
			jsonrpc: '2.0',
			method: 'tasks/get',
			params: { taskId: 'valid-id', _meta: MODERN_TASKS_META },
		});
		expect(noId.status).toBe(400);
		expect(JSON.parse(noId.body).code).toBe('REQUEST_INVALID');
		expect(sent).toHaveLength(0);

		// On tasks = false: tasks/get and tasks/cancel are 400 MOUNT_METHOD_REFUSED.
		await open({ tasks: false });
		for (const method of ['tasks/get', 'tasks/cancel', 'tasks/update']) {
			const res = await send({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: { taskId: 'valid-id', _meta: MODERN_TASKS_META },
			});
			expect(res.status).toBe(400);
			expect(JSON.parse(res.body).code).toBe('MOUNT_METHOD_REFUSED');
		}
		// Task-declaring tools/call on tasks = false -> 400 REQUEST_INVALID.
		const callRefused = await send(taskCallBody('work-rebuild'));
		expect(callRefused.status).toBe(400);
		expect(JSON.parse(callRefused.body).code).toBe('REQUEST_INVALID');
		expect(sent).toHaveLength(0);
	});

	it('R-T2: forwards the Tasks extension only when page declared it and step 2 allows, never elicitation, and works with real StreamableHttpTransport', async () => {
		// 1. Page declares both tasks AND elicitation -> rebuilt forwards ONLY tasks, never elicitation.
		const created = await send({
			jsonrpc: '2.0',
			id: 1,
			method: 'tools/call',
			params: {
				name: 'afd-call',
				arguments: { command: 'work-rebuild', input: { mode: 'wait' } },
				_meta: {
					[PROTOCOL_VERSION_KEY]: APPROVER_PROTOCOL,
					[CLIENT_INFO_KEY]: { name: 'loam', version: '1' },
					[CLIENT_CAPABILITIES_KEY]: {
						extensions: { [TASKS_EXTENSION_ID]: {} },
						elicitation: { form: {} },
					},
				},
			},
		});
		expect(created.status).toBe(200);
		const createdBody = JSON.parse(created.body);
		expect(createdBody.result?.resultType).toBe('task');
		const forwardedCall = JSON.parse(sent[0]?.body ?? '{}');
		expect(forwardedCall.params._meta[CLIENT_CAPABILITIES_KEY]).toEqual({
			extensions: { [TASKS_EXTENSION_ID]: {} },
		});
		expect(forwardedCall.params._meta[CLIENT_CAPABILITIES_KEY].elicitation).toBeUndefined();

		// 2. Non-task tools/call keeps clientCapabilities = {}.
		sent.length = 0;
		const inline = await send({
			jsonrpc: '2.0',
			id: 2,
			method: 'tools/call',
			params: {
				name: 'afd-call',
				arguments: { command: 'work-rebuild', input: {} },
				_meta: MODERN_META,
			},
		});
		expect(inline.status).toBe(200);
		expect(JSON.parse(sent[0]?.body ?? '{}').params._meta[CLIENT_CAPABILITIES_KEY]).toEqual({});

		// 3. Real StreamableHttpTransport({ mode: 'modern', tasks: true }) connects via server/discover
		//    (which the relay rebuilds with clientCapabilities: {}) and runs a task end-to-end.
		sent.length = 0;
		const client = new StreamableHttpTransport(`${pageUrl.origin}/mounts/work/mcp`, {
			clientName: 'loam',
			clientVersion: '1',
			mode: 'modern',
			tasks: true,
			rawToolsList: true,
			fetch: (input, init) => {
				if ((init?.method ?? 'GET') === 'GET')
					return Promise.resolve(new Response(null, { status: 405 }));
				const headers = new Headers(init?.headers);
				headers.set('origin', ORIGIN);
				headers.set('x-test-person', 'usr_ada');
				return fetch(input, { ...init, headers });
			},
		});
		await client.connect();
		const discoverReq = JSON.parse(sent[0]?.body ?? '{}');
		expect(discoverReq.method).toBe('server/discover');
		expect(discoverReq.params._meta[CLIENT_CAPABILITIES_KEY]).toEqual({});
		const started = await client.send({
			jsonrpc: '2.0',
			id: 10,
			method: 'tools/call',
			params: { name: 'afd-call', arguments: { command: 'work-rebuild', input: { mode: 'wait' } } },
		});
		const taskId = (started.result as { taskId: string }).taskId;
		expect(typeof taskId).toBe('string');
		const got = await client.send({
			jsonrpc: '2.0',
			id: 11,
			method: 'tasks/get',
			params: { taskId },
		});
		expect((got.result as { status: string }).status).toBe('working');
		// Verify Mcp-Name header was set to taskId on forwarded tasks/get.
		expect(sent.at(-1)?.headers['mcp-name']).toBe(taskId);
		client.disconnect();
	});

	it('R-T3: blocks Bo with Ada upstream id, revoked project access, and revoked apps-only calls grant with -32602 and zero upstream forwards', async () => {
		// 1. Ada starts a task in restricted project VAULT (instance listed for both ATLAS and VAULT).
		await open({ tasks: true, projects: ['atlas', 'vault'] });
		const created = await send(
			taskCallBody(
				'work-rebuild',
				{ mode: 'wait' },
				{
					'dev.loam/scope': { workspace: WORKSPACE, project: VAULT.id },
				}
			),
			{ person: 'usr_ada' }
		);
		expect(created.status).toBe(200);
		const adaTaskId = JSON.parse(created.body).result.taskId as string;
		sent.length = 0;

		// Bo sends tasks/get and tasks/cancel straight to the route with Ada's upstream id -> -32602, nothing forwarded!
		for (const body of [taskGetBody(adaTaskId, 20), taskCancelBody(adaTaskId, 21)]) {
			const boRes = await send(body, { person: 'usr_bo' });
			expect(boRes.status).toBe(200);
			expect(boRes.headers[RELAY_REFUSAL_HEADER]).toBeUndefined();
			expect(JSON.parse(boRes.body)).toEqual({
				jsonrpc: '2.0',
				id: body.id,
				error: { code: -32602, message: 'Task not found' },
			});
		}
		expect(sent).toHaveLength(0);

		// Ada still reads it while she has access to VAULT.
		const adaOk = await send(taskGetBody(adaTaskId, 22), { person: 'usr_ada' });
		expect(adaOk.status).toBe(200);
		expect(JSON.parse(adaOk.body).result?.status).toBe('working');
		expect(sent).toHaveLength(1);
		sent.length = 0;

		// Ada is removed from VAULT (while still a member of ATLAS) -> -32602, nothing forwarded!
		projects = [ATLAS, { ...VAULT, access: { mode: 'restricted', members: ['usr_other'] } }];
		for (const body of [taskGetBody(adaTaskId, 23), taskCancelBody(adaTaskId, 24)]) {
			const revoked = await send(body, { person: 'usr_ada' });
			expect(revoked.status).toBe(200);
			expect(JSON.parse(revoked.body)).toEqual({
				jsonrpc: '2.0',
				id: body.id,
				error: { code: -32602, message: 'Task not found' },
			});
		}
		expect(sent).toHaveLength(0);

		// 2. Apps-only task command started with workapp caller; once workapp loses its calls grant, tasks/get & tasks/cancel -> -32602!
		await open({ tasks: true });
		const appCreated = await send(
			taskCallBody('work-apps-task', {}, { 'dev.loam/caller': 'workapp' }),
			{ person: 'usr_ada' }
		);
		expect(appCreated.status).toBe(200);
		const appTaskId = JSON.parse(appCreated.body).result.taskId as string;
		sent.length = 0;

		// Still allowed while grant holds.
		const appOk = await send(taskGetBody(appTaskId, 30), { person: 'usr_ada' });
		expect(JSON.parse(appOk.body).result?.status).toBe('working');
		expect(sent).toHaveLength(1);
		sent.length = 0;

		// Revoke calls grant for work-apps-task -> -32602, nothing forwarded!
		callerCalls = [{ app: 'work', commands: [] }];
		for (const body of [taskGetBody(appTaskId, 31), taskCancelBody(appTaskId, 32)]) {
			const denied = await send(body, { person: 'usr_ada' });
			expect(denied.status).toBe(200);
			expect(JSON.parse(denied.body)).toEqual({
				jsonrpc: '2.0',
				id: body.id,
				error: { code: -32602, message: 'Task not found' },
			});
		}
		expect(sent).toHaveLength(0);
	});

	it('R-T4 & R-T5: writes hashed row before status (JSON & SSE), caps ttlMs at 24h, enforces relay_timeout_ms, cancels on malformed/write-failure, and never stores or journals raw taskId', async () => {
		// 1. JSON task creation: huge ttlMs (48h) is capped at 24h; row holds hash, scope, command, caller.
		const upstreamId = 'secret-upstream-task-id-0123456789';
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tools/call') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							resultType: 'task',
							taskId: upstreamId,
							status: 'working',
							createdAt: new Date(now).toISOString(),
							ttlMs: 48 * 60 * 60 * 1000,
							pollIntervalMs: 2_000,
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			if (req.method === 'tasks/get') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							taskId: upstreamId,
							status: 'working',
							createdAt: new Date(now).toISOString(),
							ttlMs: 60_000,
							pollIntervalMs: 2_000,
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return undefined;
		};

		const res = await send(
			taskCallBody(
				'work-rebuild',
				{},
				{
					'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id },
					'dev.loam/caller': 'workapp',
				}
			)
		);
		expect(res.status).toBe(200);
		const rows = (await taskStore.list<RelayTaskRow>(RELAY_TASK_TABLE)).data;
		expect(rows).toHaveLength(1);
		const expectedHash = hashTaskId(upstreamId);
		expect(rows[0]).toMatchObject({
			id: `work:${expectedHash}`,
			instance: 'work',
			taskHash: expectedHash,
			person: 'usr_ada',
			scope: { workspace: WORKSPACE, project: ATLAS.id },
			command: 'work-rebuild',
			caller: 'workapp',
			state: 'running',
			createdAt: now,
			expiresAt: now + RELAY_TASK_MAX_TTL_MS,
		});

		// New ttlMs on tasks/get moves expiresAt to createdAt + 60_000.
		const polled = await send(taskGetBody(upstreamId));
		expect(polled.status).toBe(200);
		const updated = await taskStore.get<RelayTaskRow>(RELAY_TASK_TABLE, `work:${expectedHash}`);
		expect(updated?.expiresAt).toBe(now + 60_000);

		// R-T5: raw upstreamId appears nowhere in taskStore or relay journal.
		expect(JSON.stringify((await taskStore.list(RELAY_TASK_TABLE)).data)).not.toContain(upstreamId);
		expect(JSON.stringify(journal)).not.toContain(upstreamId);

		// 2. SSE stream task creation: buffers stream and holds HTTP status until row is persisted.
		script = undefined;
		const sseTaskId = 'sse-upstream-task-id-9876543210';
		const gatedStore = new MemoryAdapter();
		const gatedOrigBatch = gatedStore.batchTyped.bind(gatedStore);
		let releaseBatch!: () => void;
		let batchStarted!: () => void;
		const batchStartedP = new Promise<void>((resolve) => {
			batchStarted = resolve;
		});
		const batchGateP = new Promise<void>((resolve) => {
			releaseBatch = resolve;
		});
		gatedStore.batchTyped = async (ops) => {
			if (ops.some((op) => op.table === RELAY_TASK_TABLE)) {
				batchStarted();
				await batchGateP;
			}
			return gatedOrigBatch(ops);
		};
		await open({ tasks: true, store: gatedStore });
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tools/call') {
				const payload = `data: ${JSON.stringify({
					jsonrpc: '2.0',
					id: req.id,
					result: {
						resultType: 'task',
						taskId: sseTaskId,
						status: 'working',
						createdAt: new Date(now).toISOString(),
						ttlMs: 120_000,
						pollIntervalMs: 2_000,
					},
				})}\n\n`;
				return new Response(payload, {
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
				});
			}
			return undefined;
		};
		let sseHeadersReceived = false;
		const ssePending = new Promise<PageAnswer>((resolve, reject) => {
			const req = request(
				{
					hostname: pageUrl.hostname,
					port: pageUrl.port,
					path: '/mounts/work/mcp',
					method: 'POST',
					headers: {
						origin: ORIGIN,
						'content-type': 'application/json',
						'x-test-person': 'usr_ada',
					},
				},
				(res) => {
					sseHeadersReceived = true;
					const chunks: Buffer[] = [];
					res.on('data', (c: Buffer) => chunks.push(c));
					res.on('end', () =>
						resolve({
							status: res.statusCode ?? 0,
							headers: res.headers,
							body: Buffer.concat(chunks).toString('utf8'),
						})
					);
				}
			);
			req.on('error', reject);
			req.end(JSON.stringify(taskCallBody('work-rebuild', {}, {}, 55)));
		});
		await batchStartedP;
		await new Promise((resolve) => setTimeout(resolve, 25));
		// No HTTP status may leave the relay while persistence is still pending.
		expect(sseHeadersReceived).toBe(false);
		releaseBatch();
		const sseRes = await ssePending;
		expect(sseRes.status).toBe(200);
		expect(sseRes.headers['content-type']).toBe('text/event-stream');
		const sseRow = await gatedStore.get<RelayTaskRow>(
			RELAY_TASK_TABLE,
			`work:${hashTaskId(sseTaskId)}`
		);
		expect(sseRow?.expiresAt).toBe(now + 120_000);

		// 2b. SSE store write failure -> ONE upstream tasks/cancel, then 502 MOUNT_RESULT_INVALID (never 200).
		script = undefined;
		const failingSseStore = new MemoryAdapter();
		const failingSseOrigBatch = failingSseStore.batchTyped.bind(failingSseStore);
		failingSseStore.batchTyped = async (ops) => {
			if (ops.some((op) => op.table === RELAY_TASK_TABLE)) {
				throw new Error('disk full on sse');
			}
			return failingSseOrigBatch(ops);
		};
		await open({ tasks: true, store: failingSseStore });
		sent.length = 0;
		const sseFailId = 'sse-write-fail-id-12345';
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tools/call') {
				const payload = `data: ${JSON.stringify({
					jsonrpc: '2.0',
					id: req.id,
					result: {
						resultType: 'task',
						taskId: sseFailId,
						status: 'working',
						createdAt: new Date(now).toISOString(),
						ttlMs: 120_000,
						pollIntervalMs: 2_000,
					},
				})}\n\n`;
				return new Response(payload, {
					status: 200,
					headers: { 'content-type': 'text/event-stream' },
				});
			}
			return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		};
		const sseWriteFail = await send(taskCallBody('work-rebuild', {}, {}, 551));
		expect(sseWriteFail.status).toBe(502);
		expect(sseWriteFail.headers[RELAY_REFUSAL_HEADER]).toBe('1');
		expect(JSON.parse(sseWriteFail.body).code).toBe('MOUNT_RESULT_INVALID');
		const sseCancels = sent.filter((s) => JSON.parse(s.body).method === 'tasks/cancel');
		expect(sseCancels).toHaveLength(1);
		expect(JSON.parse(sseCancels[0]?.body ?? '{}').params.taskId).toBe(sseFailId);
		script = undefined;
		await open({ tasks: true });

		// 3. Malformed ttlMs with usable taskId -> ONE upstream tasks/cancel, then 502 MOUNT_RESULT_INVALID.
		sent.length = 0;
		const badTtlId = 'usable-id-bad-ttl-123456';
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tools/call') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: { resultType: 'task', taskId: badTtlId, status: 'working', ttlMs: -5 },
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		};
		const badTtl = await send(taskCallBody('work-rebuild', {}, {}, 56));
		expect(badTtl.status).toBe(502);
		expect(JSON.parse(badTtl.body).code).toBe('MOUNT_RESULT_INVALID');
		const cancels = sent.filter((s) => JSON.parse(s.body).method === 'tasks/cancel');
		expect(cancels).toHaveLength(1);
		expect(JSON.parse(cancels[0]?.body ?? '{}').params.taskId).toBe(badTtlId);
		expect(cancels[0]?.headers['mcp-name']).toBe(badTtlId);

		// 4. Malformed taskId (empty) -> 502 MOUNT_RESULT_INVALID and NO cancel sent.
		sent.length = 0;
		script = (body) => {
			const req = JSON.parse(body);
			return new Response(
				JSON.stringify({
					jsonrpc: '2.0',
					id: req.id,
					result: { resultType: 'task', taskId: '', status: 'working', ttlMs: 1000 },
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } }
			);
		};
		const badId = await send(taskCallBody('work-rebuild', {}, {}, 57));
		expect(badId.status).toBe(502);
		expect(JSON.parse(badId.body).code).toBe('MOUNT_RESULT_INVALID');
		expect(sent.filter((s) => JSON.parse(s.body).method === 'tasks/cancel')).toHaveLength(0);

		// 5. Store write failure -> ONE upstream tasks/cancel, then 502 MOUNT_RESULT_INVALID.
		script = undefined;
		const failingStore = new MemoryAdapter();
		const origBatch = failingStore.batchTyped.bind(failingStore);
		failingStore.batchTyped = async (ops) => {
			if (ops.some((op) => op.table === RELAY_TASK_TABLE)) {
				throw new Error('disk full');
			}
			return origBatch(ops);
		};
		await open({ tasks: true, store: failingStore });
		sent.length = 0;
		const failWriteId = 'store-write-fail-id-12345';
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tools/call') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: { resultType: 'task', taskId: failWriteId, status: 'working', ttlMs: 10_000 },
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: {} }), {
				status: 200,
				headers: { 'content-type': 'application/json' },
			});
		};
		const writeFail = await send(taskCallBody('work-rebuild', {}, {}, 58));
		expect(writeFail.status).toBe(502);
		expect(JSON.parse(writeFail.body).code).toBe('MOUNT_RESULT_INVALID');
		expect(sent.filter((s) => JSON.parse(s.body).method === 'tasks/cancel')).toHaveLength(1);

		// 6. relay_timeout_ms enforced on tasks/get (504 MOUNT_TIMEOUT).
		// Create the task under the normal limit, then reopen with 80 ms on the same store so a
		// slow setup call cannot starve the tasks/get timeout assertion.
		script = undefined;
		const timeoutStore = new MemoryAdapter();
		await open({ tasks: true, store: timeoutStore });
		const slowCreated = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 59));
		expect(slowCreated.status).toBe(200);
		const slowId = JSON.parse(slowCreated.body).result.taskId as string;
		await open({ tasks: true, limits: { relay_timeout_ms: 80 }, store: timeoutStore });
		script = (_body, init) =>
			new Promise<Response>((_resolve, reject) => {
				init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
			});
		const timedOut = await send(taskGetBody(slowId, 60));
		expect(timedOut.status).toBe(504);
		expect(JSON.parse(timedOut.body).code).toBe('MOUNT_TIMEOUT');
	});

	it('R-T6: refuses task-declaring tools/call for previewed, approval-required, approval-handle, discovery, and non-task commands with 400 REQUEST_INVALID', async () => {
		const cases = [
			taskCallBody('work-previewed', { id: '1' }, {}, 1),
			taskCallBody('work-held', { id: '1' }, {}, 2),
			taskCallBody('work-rebuild', {}, { [APPROVAL_META_KEY]: 'a'.repeat(64) }, 3),
			taskCallBody('work-plain', {}, {}, 4),
			{
				jsonrpc: '2.0',
				id: 5,
				method: 'tools/call',
				params: { name: 'afd-help', arguments: {}, _meta: MODERN_TASKS_META },
			},
			{
				jsonrpc: '2.0',
				id: 6,
				method: 'tools/call',
				params: {
					name: 'afd-detail',
					arguments: { command: ['work-rebuild'] },
					_meta: MODERN_TASKS_META,
				},
			},
		];
		for (const body of cases) {
			const res = await send(body);
			expect(res.status, JSON.stringify(body)).toBe(400);
			expect(res.headers[RELAY_REFUSAL_HEADER]).toBe('1');
			expect(JSON.parse(res.body).code).toBe('REQUEST_INVALID');
		}
		expect(sent).toHaveLength(0);
	});

	it('R-T7: scrubs approval tokens from completed tasks/get nested results (structuredContent and JSON text parts) and refuses leaked tokens', async () => {
		const secretToken = 'afdap1.nestedtoken0123456789abcdef';
		const created = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 1));
		const taskId = JSON.parse(created.body).result.taskId as string;

		// 1. Nested result carries approvalToken in structuredContent AND in JSON text part -> scrubbed cleanly.
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tasks/get') {
				const nestedCmd = {
					success: false,
					error: {
						code: 'APPROVAL_REQUIRED',
						message: 'Needs approval',
						details: { approvalToken: secretToken, keep: 'yes' },
					},
				};
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							taskId,
							status: 'completed',
							createdAt: new Date(now).toISOString(),
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
							result: {
								isError: true,
								structuredContent: nestedCmd,
								content: [{ type: 'text', text: JSON.stringify(nestedCmd) }],
							},
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return undefined;
		};
		const scrubbed = await send(taskGetBody(taskId, 2));
		expect(scrubbed.status).toBe(200);
		expect(scrubbed.body).not.toContain(secretToken);
		expect(scrubbed.body).not.toContain('approvalToken');
		const parsed = JSON.parse(scrubbed.body);
		expect(parsed.result.result.structuredContent.error.details).toEqual({ keep: 'yes' });
		expect(JSON.parse(parsed.result.result.content[0].text).error.details).toEqual({ keep: 'yes' });

		// 2. If the upstream repeats the token in statusMessage, relay rejects with 502 MOUNT_RESULT_INVALID.
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tasks/get') {
				const nestedCmd = {
					success: false,
					error: {
						code: 'APPROVAL_REQUIRED',
						message: 'Needs approval',
						details: { approvalToken: secretToken },
					},
				};
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							taskId,
							status: 'completed',
							statusMessage: `leaked ${secretToken}`,
							createdAt: new Date(now).toISOString(),
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
							result: { isError: true, structuredContent: nestedCmd },
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return undefined;
		};
		const leaked = await send(taskGetBody(taskId, 3));
		expect(leaked.status).toBe(502);
		expect(JSON.parse(leaked.body).code).toBe('MOUNT_RESULT_INVALID');
		expect(leaked.body).not.toContain(secretToken);

		// 3. Failed tasks/get with result.error.data.approvalToken -> scrubbed cleanly, and leaked copy rejected with 502.
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tasks/get') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							taskId,
							status: 'failed',
							createdAt: new Date(now).toISOString(),
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
							error: {
								code: -32000,
								message: 'Task failed',
								data: { approvalToken: secretToken, keep: 'err-yes' },
							},
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return undefined;
		};
		const errScrubbed = await send(taskGetBody(taskId, 4));
		expect(errScrubbed.status).toBe(200);
		expect(errScrubbed.body).not.toContain(secretToken);
		expect(errScrubbed.body).not.toContain('approvalToken');
		expect(JSON.parse(errScrubbed.body).result.error.data).toEqual({ keep: 'err-yes' });

		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tasks/get') {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						result: {
							taskId,
							status: 'failed',
							statusMessage: `leaked ${secretToken}`,
							createdAt: new Date(now).toISOString(),
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
							error: {
								code: -32000,
								message: 'Task failed',
								data: { approvalToken: secretToken },
							},
						},
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return undefined;
		};
		const errLeaked = await send(taskGetBody(taskId, 5));
		expect(errLeaked.status).toBe(502);
		expect(JSON.parse(errLeaked.body).code).toBe('MOUNT_RESULT_INVALID');
		expect(errLeaked.body).not.toContain(secretToken);
	});

	it('R-T8: enforces 8 running per person per instance (429 RATE_LIMITED), isolates per person, and frees slots on finish, -32602, and expiry', async () => {
		const adaIds: string[] = [];
		for (let i = 1; i <= 8; i++) {
			const res = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, i), {
				person: 'usr_ada',
			});
			expect(res.status, `task ${i}`).toBe(200);
			adaIds.push(JSON.parse(res.body).result.taskId as string);
		}
		// Ada's 9th is 429 RATE_LIMITED (marked by relay).
		const ninth = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 9), {
			person: 'usr_ada',
		});
		expect(ninth.status).toBe(429);
		expect(ninth.headers[RELAY_REFUSAL_HEADER]).toBe('1');
		expect(JSON.parse(ninth.body).code).toBe('RATE_LIMITED');

		// Bo's 1st passes!
		const boFirst = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 10), {
			person: 'usr_bo',
		});
		expect(boFirst.status).toBe(200);
		expect(JSON.parse(boFirst.body).result?.resultType).toBe('task');

		// 1. Upstream answers -32602 for one of Ada's tasks -> row marked ended -> 9th passes.
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tasks/get' && req.params?.taskId === adaIds[0]) {
				return new Response(
					JSON.stringify({
						jsonrpc: '2.0',
						id: req.id,
						error: { code: -32602, message: 'Task not found' },
					}),
					{ status: 200, headers: { 'content-type': 'application/json' } }
				);
			}
			return undefined;
		};
		const firstAdaId = adaIds[0] ?? '';
		const secondAdaId = adaIds[1] ?? '';
		const gone = await send(taskGetBody(firstAdaId, 11), { person: 'usr_ada' });
		expect(JSON.parse(gone.body).error?.code).toBe(-32602);
		script = undefined;

		const afterGone = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 12), {
			person: 'usr_ada',
		});
		expect(afterGone.status).toBe(200);
		adaIds.push(JSON.parse(afterGone.body).result.taskId as string);

		// Back at 8 -> next is 429 again.
		const blockedAgain = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 13), {
			person: 'usr_ada',
		});
		expect(blockedAgain.status).toBe(429);

		// 2. Cancelling one of Ada's tasks and reading it cancelled -> row marked finished -> next passes.
		await send(taskCancelBody(secondAdaId, 14), { person: 'usr_ada' });
		const polledCancelled = await send(taskGetBody(secondAdaId, 15), { person: 'usr_ada' });
		expect(JSON.parse(polledCancelled.body).result?.status).toBe('cancelled');
		const afterCancel = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 16), {
			person: 'usr_ada',
		});
		expect(afterCancel.status).toBe(200);

		// 3. Advancing clock past row's expiresAt frees all expired rows -> next passes!
		now += RELAY_TASK_MAX_TTL_MS + 1;
		const afterExpiry = await send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 17), {
			person: 'usr_ada',
		});
		expect(afterExpiry.status).toBe(200);

		// 4. Parallel burst: hold upstream answers, fire 12 concurrent creates for Ada -> exactly 8x200 and 4x429 RATE_LIMITED.
		await open({ tasks: true, limits: { relay_concurrency_per_person: 16 } });
		sent.length = 0;
		let seq = 0;
		let releaseBurst!: () => void;
		const burstGate = new Promise<void>((resolve) => {
			releaseBurst = resolve;
		});
		let reachedUpstream = 0;
		let allEightReached!: () => void;
		const eightReachedP = new Promise<void>((resolve) => {
			allEightReached = resolve;
		});
		script = (body) => {
			const req = JSON.parse(body);
			if (req.method === 'tools/call') {
				return (async () => {
					reachedUpstream++;
					const assigned = `burst-task-${++seq}`;
					if (reachedUpstream === 8) allEightReached();
					await burstGate;
					return new Response(
						JSON.stringify({
							jsonrpc: '2.0',
							id: req.id,
							result: {
								resultType: 'task',
								taskId: assigned,
								status: 'working',
								createdAt: new Date(now).toISOString(),
								ttlMs: 60_000,
								pollIntervalMs: 2_000,
							},
						}),
						{ status: 200, headers: { 'content-type': 'application/json' } }
					);
				})();
			}
			return undefined;
		};
		const burstPromises = Array.from({ length: 12 }, (_, idx) =>
			send(taskCallBody('work-rebuild', { mode: 'wait' }, {}, 100 + idx), { person: 'usr_ada' })
		);
		await eightReachedP;
		releaseBurst();
		const burstResults = await Promise.all(burstPromises);
		const okCount = burstResults.filter((r) => r.status === 200).length;
		const rateLimited = burstResults.filter(
			(r) =>
				r.status === 429 &&
				r.headers[RELAY_REFUSAL_HEADER] === '1' &&
				JSON.parse(r.body).code === 'RATE_LIMITED'
		);
		expect(okCount).toBe(8);
		expect(rateLimited).toHaveLength(4);
		expect(reachedUpstream).toBe(8);
	});
});
