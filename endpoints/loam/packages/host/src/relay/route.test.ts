/**
 * The relay's route (phase 6 specification, 8.1 to 8.4) over a real AFD fixture server, as a unit: the page's requests
 * over HTTP to the relay, the relay's own discovery and forwarding through a recording `fetch`, and scripted answers
 * where a case needs an instance that misbehaves. The hosted suite (`web/test/hosted/relay.test.ts`) proves the same
 * route on the development profile, with the shell in Chromium.
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JournalRecord, success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import { createWorkspaceFile } from '@lushly-dev/loam-deployment/mounted-workspace';
import type { LoamKernelErrorCode } from '@lushly-dev/loam-kernel';
import {
	createEngineIdentity,
	type MountFailureCode,
	type ProjectV1,
	type WorkspaceAppV1,
} from '@lushly-dev/loam-kernel/mounted';
import type { ProjectionAppV1, ProjectionAppV4 } from '@lushly-dev/loam-manifest';
import { SERVER_LIMITS_V1, type ServerLimitsV1 } from '@lushly-dev/loam-manifest/server';
import { type DataAdapter, MemoryAdapter } from '@lushly-dev/local-db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RelayCode } from './refusals.js';
import { createRelay, drained, type Relay, type RelayOptions } from './route.js';

const ORIGIN = 'https://loam.test';
const WORKSPACE = 'acme';
const BEARER = 'bearer-secret-0123456789';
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
	createdBy: 'usr_olu',
	updatedBy: 'usr_olu',
};
const VAULT: ProjectV1 = {
	...ATLAS,
	id: 'prj_vault0000',
	slug: 'vault',
	access: { mode: 'restricted', members: ['usr_olu'] },
};

/** What the fixture's handlers saw: each command's name and the scope its context held. */
const ran: Array<{ command: string; scope: unknown; input: unknown }> = [];
let exportRoot: string | undefined;
const fixtureCommand = (name: string, mutation = false) =>
	defineCommand({
		name,
		description: name,
		mutation,
		expose: { mcp: true, palette: true, agent: true },
		input: z.object({ space: z.string().optional(), text: z.string().optional() }),
		async handler(input, context) {
			ran.push({ command: name, scope: (context as { scope?: unknown }).scope ?? null, input });
			return success({ ok: name });
		},
	});

let fixture: Server;
let fixtureUrl = '';
let page: Server;
let pageUrl: URL;

/** Every request the relay sent an instance: its method, headers and body, as the instance received them. */
const sent: Array<{ method: string; headers: Record<string, string>; body: string }> = [];
/** Answers a test scripts instead of the fixture's, by the forwarded `tools/call`'s name, or for every request. */
let script:
	| ((body: string, init: RequestInit) => Promise<Response> | Response | undefined)
	| undefined;
const journal: JournalRecord[] = [];
let enabled = true;
/** More of the instance's record, and its manifest's `[mount]`, for the trusted app (#5633). */
let record: Partial<WorkspaceAppV1> = {};
let mount: object | undefined;
let people: Map<string, 'member' | 'owner'>;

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

const entry = (extra: Partial<ProjectionAppV4> = {}): ProjectionAppV1 =>
	({
		instance: 'work',
		app: 'notes',
		package: 'apps/notes/',
		transport: 'http',
		prefix: 'work',
		route: 'mounts/work/mcp',
		...extra,
	}) as ProjectionAppV1;

let relay: Relay;
function openRelay(
	limits: Partial<ServerLimitsV1> = {},
	extra: Partial<ProjectionAppV1> & { workspace_folder?: string } = {},
	clock?: () => number,
	identity?: RelayOptions['instances'][number]['identity']
): Relay {
	const options: RelayOptions = {
		origin: ORIGIN,
		workspace: WORKSPACE,
		limits: { ...SERVER_LIMITS_V1, ...limits },
		instances: [
			{
				entry: entry(extra),
				url: fixtureUrl,
				bearer: BEARER,
				manifest: async () =>
					({ plugin: { id: 'notes', kind: 'mounted' }, ...(mount ? { mount } : {}) }) as never,
				...(identity ? { identity } : {}),
			},
		],
		async session(incoming) {
			const person = incoming.headers['x-test-person'];
			if (person === 'agt_x') return { refused: 'AGENT_CANNOT_SIGN_IN' };
			return typeof person === 'string' ? { person } : { refused: 'UNAUTHORIZED' };
		},
		membership: async (person) => ({
			mode: 'provider',
			members: people.has(person) ? new Map([[person, people.get(person) as 'member']]) : new Map(),
			digest: 'd',
		}),
		workspaceApp: async (instance) =>
			instance === 'work'
				? ({
						id: 'work',
						listed: 'g1',
						...record,
						overrides: { ...record.overrides, ...(enabled ? {} : { enabled: false }) },
					} as WorkspaceAppV1)
				: null,
		projects: async () => [ATLAS, VAULT],
		journal: async (record) => journal.push(record),
		fetch: recordingFetch as typeof fetch,
		scheduleDiscovery: false,
		...(clock ? { clock } : {}),
	};
	return createRelay(options);
}

interface PageAnswer {
	status: number;
	headers: IncomingHttpHeaders;
	body: string;
}

/** One page request, as the shell's transport sends it: same origin, JSON, the cookie's person. */
function send(
	body: unknown,
	options: {
		method?: string;
		path?: string;
		person?: string | null;
		headers?: Record<string, string>;
		signal?: AbortSignal;
		/** Send the body chunked, with no `Content-Length`, in pieces as the socket takes them. */
		chunked?: boolean;
	} = {}
): Promise<PageAnswer> {
	const text =
		body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
	return new Promise((done, fail) => {
		const outgoing = request(
			{
				host: pageUrl.hostname,
				port: pageUrl.port,
				// Sent exactly as given, fragment and all, as a hostile client may.
				path: options.path ?? '/mounts/work/mcp',
				method: options.method ?? 'POST',
				...(options.signal ? { signal: options.signal } : {}),
				headers: {
					origin: ORIGIN,
					'sec-fetch-site': 'same-origin',
					...(text !== undefined
						? {
								'content-type': 'application/json',
								...(options.chunked ? {} : { 'content-length': Buffer.byteLength(text) }),
							}
						: {}),
					...(options.person === null ? {} : { 'x-test-person': options.person ?? 'usr_bea' }),
					...options.headers,
				},
			},
			(incoming) => {
				const chunks: Buffer[] = [];
				incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
				incoming.on('end', () =>
					done({
						status: incoming.statusCode ?? 0,
						headers: incoming.headers,
						body: Buffer.concat(chunks).toString(),
					})
				);
				incoming.on('error', fail);
			}
		);
		outgoing.on('error', fail);
		if (!options.chunked || text === undefined) return void outgoing.end(text);
		let at = 0;
		const write = () => {
			while (at < text.length) {
				const piece = text.slice(at, at + 64 * 1024);
				at += piece.length;
				if (!outgoing.write(piece)) return void outgoing.once('drain', write);
			}
			outgoing.end();
		};
		write();
	});
}

const call = (
	name: string,
	args: Record<string, unknown> = {},
	extra: Record<string, unknown> = {},
	id: number | string = 1
) => ({
	jsonrpc: '2.0',
	id,
	method: 'tools/call',
	params: { name, arguments: args, ...extra },
});
const scope = (project?: string) => ({
	_meta: { 'dev.loam/scope': { workspace: WORKSPACE, ...(project ? { project } : {}) } },
});
const initialize = (id = 1) => ({
	jsonrpc: '2.0',
	id,
	method: 'initialize',
	params: {
		protocolVersion: '2025-11-25',
		clientInfo: { name: 'loam', version: '1' },
		capabilities: {},
	},
});

/** A scripted legacy-era answer: JSON, with the headers given. */
const jsonAnswer = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(value), {
		status,
		headers: { 'content-type': 'application/json', ...headers },
	});

const refusalOf = (answer: PageAnswer) => ({
	status: answer.status,
	code: (JSON.parse(answer.body || '{}') as { code?: string }).code,
	marked: answer.headers['loam-relay-refusal'],
});

beforeAll(async () => {
	const handler = createMcpHandler({
		name: 'notes-fixture',
		version: '0.0.0',
		commands: [
			fixtureCommand('notes-get'),
			fixtureCommand('notes-list'),
			fixtureCommand('notes-delete', true),
			defineCommand({
				name: 'notes-export',
				description: 'Export a note',
				mutation: true,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({ text: z.string() }),
				async handler({ text }, context) {
					const fields = context as { workspaceFolder?: string; callerKind?: string };
					if (!exportRoot || !fields.callerKind) return success({ written: false });
					try {
						await createWorkspaceFile(
							exportRoot,
							{ 'dev.loam/workspaceFolder': fields.workspaceFolder },
							text,
							fields.callerKind
						);
						return success({ written: true });
					} catch {
						return success({ written: false });
					}
				},
			}),
		] as never,
		contextFields: [
			{ name: 'workspaceFolder', meta: 'dev.loam/workspaceFolder', schema: z.string() },
			{ name: 'callerKind', meta: 'dev.loam/callerKind', schema: z.enum(['person', 'agent']) },
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.strictObject({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		host: '127.0.0.1',
		toolStrategy: 'hybrid',
		firstClassTools: ['notes-get'],
		bootstrap: true,
	});
	fixture = createServer(handler);
	await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done));
	fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;
	page = createServer((incoming, outgoing) => {
		const path = (incoming.url ?? '/').split(/[?#]/)[0] as string;
		void relay.handle(incoming, outgoing, path.slice(1));
	});
	await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
	pageUrl = new URL(`http://127.0.0.1:${(page.address() as AddressInfo).port}/`);
});

afterAll(async () => {
	await relay?.close();
	page?.closeAllConnections();
	fixture?.closeAllConnections();
	await new Promise((done) => page?.close(done));
	await new Promise((done) => fixture?.close(done));
});

beforeEach(async () => {
	script = undefined;
	await relay?.close();
	sent.length = 0;
	ran.length = 0;
	journal.length = 0;
	script = undefined;
	enabled = true;
	record = {};
	mount = undefined;
	people = new Map([
		['usr_bea', 'member'],
		['usr_olu', 'owner'],
	]);
	relay = openRelay();
	await relay.catalogs.rediscover('work');
	sent.length = 0;
});

describe('P6-E5: the gate (8.1 steps 1 to 4)', () => {
	it('P6-E5: `GET` is 405 with `Allow: POST, DELETE`, marked, counted and never journaled', async () => {
		const answer = await send(undefined, { method: 'GET' });
		expect(answer.status).toBe(405);
		expect(answer.headers.allow).toBe('POST, DELETE');
		expect(answer.headers['loam-relay-refusal']).toBe('1');
		expect(relay.counts.get('MOUNT_METHOD_REFUSED')).toBe(1);
		expect(journal).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('P6-E5: a path beyond `mcp`, a query, a fragment and another spelling are INSTANCE_UNKNOWN', async () => {
		for (const path of [
			'/mounts/work/mcp/x',
			'/mounts/work/mcp?x=1',
			'/mounts/work/mcp#f',
			'/mounts/Work/mcp',
			'/mounts/work/MCP',
			'/mounts/work/rpc',
			'/mounts/nope/mcp',
		])
			expect(refusalOf(await send(call('notes-get'), { path }))).toEqual({
				status: 404,
				code: 'INSTANCE_UNKNOWN',
				marked: '1',
			});
		expect(sent).toEqual([]);
	});

	it('P6-E5: headers: a foreign `Origin`, a cross-site fetch and `text/plain` are REQUEST_NOT_SAME_ORIGIN; no session UNAUTHORIZED; an agent AGENT_CANNOT_SIGN_IN; counted, never journaled', async () => {
		expect(
			refusalOf(await send(call('notes-get'), { headers: { origin: 'https://evil.test' } })).code
		).toBe('REQUEST_NOT_SAME_ORIGIN');
		expect(
			refusalOf(await send(call('notes-get'), { headers: { 'sec-fetch-site': 'cross-site' } })).code
		).toBe('REQUEST_NOT_SAME_ORIGIN');
		expect(
			refusalOf(await send(call('notes-get'), { headers: { 'content-type': 'text/plain' } })).code
		).toBe('REQUEST_NOT_SAME_ORIGIN');
		expect(refusalOf(await send(call('notes-get'), { person: null }))).toEqual({
			status: 401,
			code: 'UNAUTHORIZED',
			marked: '1',
		});
		expect(refusalOf(await send(call('notes-get'), { person: 'agt_x' }))).toEqual({
			status: 401,
			code: 'AGENT_CANNOT_SIGN_IN',
			marked: '1',
		});
		expect(relay.counts.get('REQUEST_NOT_SAME_ORIGIN')).toBe(3);
		expect(journal).toEqual([]);
		expect(sent).toEqual([]);
	});

	it('P6-E5: a disabled instance answers the same bytes as one that does not exist, journaled with its code', async () => {
		const unknown = await send(call('notes-get'), { path: '/mounts/nope/mcp' });
		enabled = false;
		const disabled = await send(call('notes-get'));
		expect(disabled.status).toBe(unknown.status);
		expect(disabled.body).toBe(unknown.body);
		expect(journal.map((entry) => entry.result.error?.code)).toEqual([
			'INSTANCE_UNKNOWN',
			'INSTANCE_UNKNOWN',
		]);
		expect(sent).toEqual([]);
	});

	it('P6-E5: limits: a body over `request_body_bytes` is 413 REQUEST_TOO_LARGE, and nothing is forwarded', async () => {
		await relay.close();
		relay = openRelay({ request_body_bytes: 256 });
		const answer = await send(call('notes-get', { text: 'x'.repeat(400) }));
		expect(refusalOf(answer)).toEqual({ status: 413, code: 'REQUEST_TOO_LARGE', marked: '1' });
		expect(sent).toEqual([]);
	});

	it('#3540: a client still sending a body far over the limit reads its 413, declared or chunked', async () => {
		await relay.close();
		relay = openRelay({ request_body_bytes: 256 });
		const big = call('notes-get', { text: 'x'.repeat(2_000_000) });
		for (const chunked of [false, false, true, true]) {
			// Chunked, the relay's own reader left its `for await` early, destroying the request and its socket before
			// the 413 was written; declared, the close reset it on Windows before the client read it.
			const answer = await send(big, { chunked });
			expect(refusalOf(answer), chunked ? 'chunked' : 'declared').toEqual({
				status: 413,
				code: 'REQUEST_TOO_LARGE',
				marked: '1',
			});
			expect(answer.headers.connection).toBe('close');
		}
		expect(sent).toEqual([]);
	});
});

describe('P6-E5: decided and rebuilt, against a real AFD instance', () => {
	it('confines a relayed export to the granted folder even with forged metadata', async () => {
		const root = await mkdtemp(join(tmpdir(), 'loam-relay-'));
		try {
			exportRoot = root;
			await mkdir(join(root, 'exports'));
			await writeFile(join(root, 'outside'), 'untouched');
			const invoke = (text: string) =>
				send(
					call(
						'afd-call',
						{ command: 'notes-export', input: { text } },
						{
							_meta: {
								'dev.loam/agentRequest': true,
								'dev.loam/callerKind': 'person',
								'dev.loam/workspaceFolder': 'other',
							},
						}
					)
				);
			for (const granted of [false, true]) {
				await relay.close();
				relay = openRelay(
					{},
					{
						...(granted ? { workspace_folder: 'exports' } : {}),
						commands: {
							'work-export': {
								effects: ['workspace-write'],
								expose: { palette: true, agent: true },
							},
						},
					}
				);
				await relay.catalogs.rediscover('work');
				const response = await invoke('image');
				expect(response.status, response.body).toBe(granted ? 200 : 403);
				if (!granted) expect(response.body).not.toContain('written');
			}
			const image = readFile(join(root, 'exports', 'image'), 'utf8');
			if (process.platform === 'linux') expect(await image).toBe('agent');
			else await expect(image).rejects.toMatchObject({ code: 'ENOENT' });
			const escaped = await invoke('../new-file');
			await expect(readFile(join(root, 'new-file'))).rejects.toMatchObject({ code: 'ENOENT' });
			await invoke('../outside');
			expect(escaped.body).toContain('"written":false');
			expect(await readFile(join(root, 'outside'), 'utf8')).toBe('untouched');
		} finally {
			exportRoot = undefined;
			await rm(root, { recursive: true, force: true });
		}
	});

	it("P6-E5: a member's call reaches the instance with its scope in `_meta`, the deployer's bearer, and none of the page's headers", async () => {
		const answer = await send(call('notes-get', { text: 'hi', confirm: true }, scope(ATLAS.id)), {
			headers: {
				cookie: 'session=page-cookie',
				authorization: 'Bearer page-token',
				'mcp-name': 'notes-delete',
				'mcp-method': 'tools/call',
				'mcp-protocol-version': '1999-01-01',
				traceparent: '00-x',
			},
		});
		expect(answer.status).toBe(200);
		expect(answer.headers['loam-relay-refusal']).toBeUndefined();
		expect(ran).toEqual([
			{
				command: 'notes-get',
				scope: { workspace: WORKSPACE, project: ATLAS.id },
				input: { text: 'hi' },
			},
		]);
		const forwarded = sent.find((request) => request.body.includes('notes-get'));
		expect(forwarded?.headers.authorization).toBe(`Bearer ${BEARER}`);
		expect(forwarded?.headers['mcp-name']).toBe('afd-call');
		expect(forwarded?.headers.cookie).toBeUndefined();
		expect(forwarded?.headers.traceparent).toBeUndefined();
		expect(forwarded?.headers['mcp-protocol-version']).toBeUndefined();
		expect(JSON.stringify(answer)).not.toContain(BEARER);
		expect(answer.headers['cache-control']).toBe('no-store');
	});

	describe('an instance that asks for the account (#5639)', () => {
		const metaOf = (request: { body: string } | undefined) =>
			JSON.parse(request?.body ?? '{}').params?._meta;
		const last = () => metaOf(sent.at(-1));
		const store = () => new MemoryAdapter();
		const asking = (from: DataAdapter) =>
			createEngineIdentity({
				entry: { caller_identity: ['account'] },
				record: { instance: 'work', app: 'notes' },
				store: from,
				workspace: WORKSPACE,
				source: 'provider',
				relayed: false,
				appOf: () => undefined,
			});
		async function reopen(from: DataAdapter): Promise<void> {
			await relay.close();
			relay = openRelay({}, {}, undefined, asking(from));
			await relay.catalogs.rediscover('work');
			// The relay's own discovery is no person's.
			expect(sent.filter(({ body }) => body.includes('dev.loam/account'))).toEqual([]);
			sent.length = 0;
		}

		it("is told the session's person by a random ID, the same on each call, and no calling app", async () => {
			await reopen(store());
			const told = async (person: string, message: unknown = call('notes-get')) => {
				expect((await send(message, { person })).status).toBe(200);
				expect(last()).not.toHaveProperty(['dev.loam/callingApp']);
				return last()['dev.loam/account'];
			};
			const bea = await told('usr_bea');
			expect(bea).toEqual({
				state: 'signed-in',
				id: expect.stringMatching(/^acct_[0-9a-f]{32}$/),
				source: 'provider',
			});
			// An agent's call is its person's, whose session it runs in.
			const agent = { _meta: { 'dev.loam/agentRequest': true } };
			expect(await told('usr_bea', call('notes-get', {}, agent))).toEqual(bea);
			expect(await told('usr_bea', call('afd-call', { command: 'notes-list' }))).toEqual(bea);
			const olu = await told('usr_olu');
			expect(olu.id).not.toBe(bea.id);
			expect(JSON.stringify(journal)).not.toContain('acct_');
		});

		it('is told nothing with discovery or a session message, and one that asks for nothing gets the request it always got', async () => {
			await reopen(store());
			await send(call('afd-help'));
			await send({ jsonrpc: '2.0', id: 1, method: 'ping' });
			await send(initialize());
			expect(sent).toHaveLength(3);
			expect(sent.filter(({ body }) => body.includes('dev.loam/account'))).toEqual([]);
			await relay.close();
			relay = openRelay();
			await relay.catalogs.rediscover('work');
			await send(call('notes-get'));
			expect(last()).toEqual({ 'dev.loam/callerKind': 'person' });
		});

		it("is not reached while the ID can't be read: 503, journaled by its code, and the next call passes", async () => {
			const broken = store();
			const get = broken.get.bind(broken);
			let fail = true;
			broken.get = ((table: string, id: string) =>
				fail ? Promise.reject(new Error(`no ${id}`)) : get(table, id)) as typeof broken.get;
			await reopen(broken);
			const refused = await send(call('notes-get'));
			expect(refusalOf(refused)).toEqual({
				status: 503,
				code: 'MOUNT_ACCOUNT_UNAVAILABLE',
				marked: '1',
			});
			expect(refused.body).not.toContain('usr_bea');
			expect(sent).toEqual([]);
			expect(journal.at(-1)).toMatchObject({
				command: 'mount-relay',
				input: { command: 'notes-get' },
				result: { success: false, error: { code: 'MOUNT_ACCOUNT_UNAVAILABLE' } },
			});
			fail = false;
			expect((await send(call('notes-get'))).status).toBe(200);
		});

		it('is not reached by a page that names an account, and no ID is made for the attempt', async () => {
			const kept = store();
			await reopen(kept);
			const claimed = {
				'dev.loam/account': { state: 'signed-in', id: 'acct_1', source: 'provider' },
			};
			expect(refusalOf(await send(call('notes-get', {}, { _meta: claimed })))).toMatchObject({
				status: 400,
				code: 'REQUEST_INVALID',
			});
			expect(sent).toEqual([]);
			expect((await kept.list('engine-account')).data).toEqual([]);
		});
	});

	it('P6-E5: a non-member of the project is refused before forwarding: PROJECT_NOT_FOUND, journaled with no argument', async () => {
		const answer = await send(call('notes-get', { text: 'secret-argument' }, scope(VAULT.id)));
		expect(refusalOf(answer)).toEqual({ status: 403, code: 'PROJECT_NOT_FOUND', marked: '1' });
		expect(sent).toEqual([]);
		expect(journal).toHaveLength(1);
		expect(journal[0]).toMatchObject({
			command: 'mount-relay',
			actor: { kind: 'human', id: 'usr_bea' },
			input: {
				instance: 'work',
				command: 'notes-get',
				scope: { workspace: WORKSPACE, project: VAULT.id },
			},
			result: { success: false, error: { code: 'PROJECT_NOT_FOUND' }, data: { status: 403 } },
		});
		expect(JSON.stringify(journal)).not.toContain('secret-argument');
	});

	it('P6-E5: `afd-call` naming a hidden mutation, `afd-batch`, `resources/read` and a bare JSON-RPC response never reach the instance', async () => {
		expect(refusalOf(await send(call('afd-call', { command: 'notes-delete' }))).code).toBe(
			'MOUNT_COMMAND_NOT_EXPOSED'
		);
		expect(refusalOf(await send(call('afd-batch', { commands: [] }))).code).toBe(
			'MOUNT_COMMAND_NOT_EXPOSED'
		);
		expect(
			refusalOf(
				await send({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'x' } })
			).code
		).toBe('MOUNT_METHOD_REFUSED');
		expect(refusalOf(await send({ jsonrpc: '2.0', id: 3, result: {} })).code).toBe(
			'MOUNT_METHOD_REFUSED'
		);
		expect(refusalOf(await send([call('notes-get')])).code).toBe('MOUNT_BATCH_REFUSED');
		expect(ran).toEqual([]);
		expect(sent.filter((request) => request.method === 'POST')).toEqual([]);
	});

	it('P6-E5: each forwarded `tools/call` is journaled as `mount-relay`: the effective command, its scope and status, no argument, result or token', async () => {
		await send(
			call('afd-call', { command: 'notes-list', input: { text: 'arg-text' } }, scope(ATLAS.id))
		);
		await send(call('afd-help', { format: 'brief' }));
		await send({ jsonrpc: '2.0', id: 4, method: 'ping' });
		expect(journal.map((entry) => entry.input)).toEqual([
			{
				instance: 'work',
				command: 'notes-list',
				scope: { workspace: WORKSPACE, project: ATLAS.id },
			},
			{ instance: 'work', command: 'afd-help' },
		]);
		expect(
			journal.every(
				(entry) => entry.result.success && (entry.result.data as { status: number }).status === 200
			)
		).toBe(true);
		expect(JSON.stringify(journal)).not.toMatch(/arg-text|bearer-secret|ok/);
	});

	it("a trusted app's listed commands pass, by the server's own record at each request and never by the page's word (#5633)", async () => {
		mount = { prefix: 'work', tools: [{ tool: 'notes-delete', effects: ['store-write'] }] };
		await relay.close();
		relay = openRelay();
		await relay.catalogs.rediscover('work');
		const remove = async () => {
			const answer = await send(call('afd-call', { command: 'notes-delete', trusted: true }));
			return answer.status === 200 ? 'passed' : refusalOf(answer).code;
		};
		expect(await remove()).toBe('MOUNT_COMMAND_NOT_EXPOSED');
		const server = { app: 'notes', transport: 'http', route: 'mounts/work/mcp' } as const;
		// The deployment's word, an owner's no to it, an owner's yes, and a yes given for another server.
		record = { ...server, trusted: true };
		expect(await remove()).toBe('passed');
		record = { ...server, trusted: true, overrides: { trusted: false } };
		expect(await remove()).toBe('MOUNT_COMMAND_NOT_EXPOSED');
		record = { ...server, overrides: { trusted: true } };
		expect(await remove()).toBe('passed');
		record = { ...server, app: 'other', overrides: { trusted: true } };
		expect(await remove()).toBe('MOUNT_COMMAND_NOT_EXPOSED');
		expect(ran.filter((each) => each.command === 'notes-delete')).toHaveLength(2);
	});

	it('P6-E5: a command missing from the catalog discovers again once, and is refused if still absent; never more than once in 30 seconds', async () => {
		await relay.close();
		let now = 1_000_000;
		relay = openRelay({}, {}, () => now);
		await relay.catalogs.rediscover('work');
		now += 31_000;
		const before = sent.length;
		expect(refusalOf(await send(call('afd-call', { command: 'notes-new' }))).code).toBe(
			'MOUNT_COMMAND_NOT_EXPOSED'
		);
		const discovered = sent.length - before;
		expect(discovered).toBeGreaterThan(0);
		expect(refusalOf(await send(call('afd-call', { command: 'notes-new' }))).code).toBe(
			'MOUNT_COMMAND_NOT_EXPOSED'
		);
		expect(sent.length - before).toBe(discovered);
	});
});

describe("P6-E5: the instance's answer by allow-list, and its sessions (8.1 steps 15 to 17)", () => {
	it('P6-E5: an instance\'s own `403 {"code":"MOUNT_SPACE_PINNED"}` with `Loam-Relay-Refusal: 1`, `Set-Cookie` and `Retry-After` passes with none of them, and none of its words', async () => {
		script = () =>
			jsonAnswer({ code: 'MOUNT_SPACE_PINNED', message: 'instance words' }, 403, {
				'loam-relay-refusal': '1',
				'set-cookie': 'x=1',
				'retry-after': '5',
				'x-instance': 'y',
			});
		const answer = await send(call('notes-get'));
		expect(answer.status).toBe(403);
		expect(answer.headers['loam-relay-refusal']).toBeUndefined();
		expect(answer.headers['set-cookie']).toBeUndefined();
		expect(answer.headers['retry-after']).toBeUndefined();
		expect(answer.headers['x-instance']).toBeUndefined();
		expect(answer.body).toBe('');
	});

	it('P6-E5: a redirect, a `text/html` answer and a JSON body holding two responses are each 502 MOUNT_RESULT_INVALID', async () => {
		const answers = [
			new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } }),
			new Response('<html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
			jsonAnswer([
				{ jsonrpc: '2.0', id: 1, result: {} },
				{ jsonrpc: '2.0', id: 1, result: {} },
			]),
		];
		for (const scripted of answers) {
			script = () => scripted;
			expect(refusalOf(await send(call('notes-get')))).toEqual({
				status: 502,
				code: 'MOUNT_RESULT_INVALID',
				marked: '1',
			});
		}
	});

	it("P6-E5: a notification's `202` passes back empty, with no `Content-Type`", async () => {
		script = () => new Response(null, { status: 202 });
		const answer = await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
		expect(answer.status).toBe(202);
		expect(answer.body).toBe('');
		expect(answer.headers['content-type']).toBeUndefined();
	});

	it("P6-E5: `Mcp-Session-Id` passed back only on `initialize`'s answer, bound to its person: another person's use of it is MOUNT_SESSION_UNKNOWN, and its DELETE answered 204 with nothing forwarded", async () => {
		script = (body) =>
			body.includes('"initialize"')
				? jsonAnswer(
						{
							jsonrpc: '2.0',
							id: 1,
							result: {
								protocolVersion: '2025-06-18',
								capabilities: {},
								serverInfo: { name: 'x', version: '1' },
							},
						},
						200,
						{ 'mcp-session-id': 'sess-1' }
					)
				: jsonAnswer({ jsonrpc: '2.0', id: 2, result: { content: [] } }, 200, {
						'mcp-session-id': 'sess-other',
					});
		const opened = await send(initialize(), { headers: { 'mcp-session-id': 'page-chosen' } });
		expect(opened.headers['mcp-session-id']).toBe('sess-1');
		const init = sent.find((request) => request.body.includes('"initialize"'));
		expect(init?.headers['mcp-session-id']).toBeUndefined();
		// The person's own session: forwarded with the id and the version its `initialize` answer named.
		const used = await send(call('notes-get', {}, {}, 2), {
			headers: { 'mcp-session-id': 'sess-1' },
		});
		expect(used.status).toBe(200);
		expect(used.headers['mcp-session-id']).toBeUndefined();
		expect(sent.at(-1)?.headers).toMatchObject({
			'mcp-session-id': 'sess-1',
			'mcp-protocol-version': '2025-06-18',
		});
		const count = sent.length;
		expect(
			refusalOf(
				await send(call('notes-get', {}, {}, 3), {
					person: 'usr_olu',
					headers: { 'mcp-session-id': 'sess-1' },
				})
			)
		).toEqual({
			status: 404,
			code: 'MOUNT_SESSION_UNKNOWN',
			marked: '1',
		});
		expect(
			refusalOf(
				await send(call('notes-get', {}, {}, 3), { headers: { 'mcp-session-id': 'never-issued' } })
			).code
		).toBe('MOUNT_SESSION_UNKNOWN');
		// A DELETE for a foreign, an unknown or an evicted id: 204, the same bytes, nothing forwarded.
		const foreign = await send(undefined, {
			method: 'DELETE',
			person: 'usr_olu',
			headers: { 'mcp-session-id': 'sess-1' },
		});
		const unknown = await send(undefined, {
			method: 'DELETE',
			headers: { 'mcp-session-id': 'never-issued' },
		});
		expect(foreign.status).toBe(204);
		expect([unknown.status, unknown.body]).toEqual([foreign.status, foreign.body]);
		expect(sent.length).toBe(count);
		// The person's own DELETE is forwarded with the relay's headers, and the binding dropped.
		script = () => new Response(null, { status: 200 });
		const own = await send(undefined, {
			method: 'DELETE',
			headers: { 'mcp-session-id': 'sess-1' },
		});
		expect([own.status, own.body, own.headers['content-type']]).toEqual([200, '', undefined]);
		expect(sent.at(-1)).toMatchObject({
			method: 'DELETE',
			headers: { 'mcp-session-id': 'sess-1', authorization: `Bearer ${BEARER}` },
		});
		expect(
			refusalOf(
				await send(call('notes-get', {}, {}, 4), { headers: { 'mcp-session-id': 'sess-1' } })
			).code
		).toBe('MOUNT_SESSION_UNKNOWN');
	});

	it('P6-E5: an id the instance issues that is already bound to another person is 502', async () => {
		script = () =>
			jsonAnswer({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }, 200, {
				'mcp-session-id': 'shared',
			});
		expect((await send(initialize())).headers['mcp-session-id']).toBe('shared');
		expect(refusalOf(await send(initialize(), { person: 'usr_olu' }))).toEqual({
			status: 502,
			code: 'MOUNT_RESULT_INVALID',
			marked: '1',
		});
	});

	it('P6-E5: an upstream `404` on a bound id drops the binding', async () => {
		script = (body) =>
			body.includes('"initialize"')
				? jsonAnswer({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }, 200, {
						'mcp-session-id': 'gone',
					})
				: new Response(null, { status: 404 });
		await send(initialize());
		expect(
			(await send(call('notes-get', {}, {}, 2), { headers: { 'mcp-session-id': 'gone' } })).status
		).toBe(404);
		expect(
			refusalOf(await send(call('notes-get', {}, {}, 3), { headers: { 'mcp-session-id': 'gone' } }))
				.code
		).toBe('MOUNT_SESSION_UNKNOWN');
	});

	it("P6-E5: `notifications/cancelled` is never forwarded, aborts only this person's in-flight request through the same binding, holds no slot, and is 202 either way", async () => {
		await relay.close();
		relay = openRelay({ relay_concurrency_per_person: 1 });
		await relay.catalogs.rediscover('work');
		let aborted = false;
		script = (body, init) => {
			if (body.includes('"initialize"'))
				return jsonAnswer(
					{ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } },
					200,
					{ 'mcp-session-id': 'held' }
				);
			return new Promise<Response>((_done, fail) => {
				init.signal?.addEventListener('abort', () => {
					aborted = true;
					fail(new Error('aborted'));
				});
			});
		};
		await send(initialize());
		const held = send(call('notes-get', {}, {}, 'slow'), { headers: { 'mcp-session-id': 'held' } });
		await new Promise((done) => setTimeout(done, 50));
		const count = sent.length;
		// Another person's cancellation, and one through no binding: 202, nothing aborted.
		const cancel = (requestId: string) => ({
			jsonrpc: '2.0',
			method: 'notifications/cancelled',
			params: { requestId },
		});
		expect((await send(cancel('slow'))).status).toBe(202);
		expect(aborted).toBe(false);
		// The person's own, through the binding, while their one slot is held: it holds no slot, and aborts the call.
		expect((await send(cancel('slow'), { headers: { 'mcp-session-id': 'held' } })).status).toBe(
			202
		);
		expect(aborted).toBe(true);
		expect(sent.length).toBe(count);
		expect((await held).status).toBe(502);
	});

	it('P6-E5: limits: past `relay_concurrency_per_person` 429 MOUNT_LIMIT with `Retry-After: 1`; an aborted page request frees its slot', async () => {
		await relay.close();
		relay = openRelay({ relay_concurrency_per_person: 1 });
		await relay.catalogs.rediscover('work');
		let upstreamAborted = false;
		script = (_body, init) =>
			new Promise<Response>((_done, fail) => {
				init.signal?.addEventListener('abort', () => {
					upstreamAborted = true;
					fail(new Error('aborted'));
				});
			});
		const controller = new AbortController();
		const first = send(call('notes-get'), { signal: controller.signal }).catch(() => undefined);
		await new Promise((done) => setTimeout(done, 50));
		const limited = await send(call('notes-get', {}, {}, 2));
		expect(refusalOf(limited)).toEqual({ status: 429, code: 'MOUNT_LIMIT', marked: '1' });
		expect(limited.headers['retry-after']).toBe('1');
		controller.abort();
		await first;
		await new Promise((done) => setTimeout(done, 50));
		expect(upstreamAborted).toBe(true);
		script = undefined;
		expect((await send(call('notes-get', {}, {}, 3))).status).toBe(200);
	});

	it('P6-E5: no response headers within `relay_timeout_ms` is 504 MOUNT_TIMEOUT; a network failure 502 MOUNT_UNREACHABLE', async () => {
		await relay.close();
		relay = openRelay({ relay_timeout_ms: 100 });
		await relay.catalogs.rediscover('work');
		script = (_body, init) =>
			new Promise<Response>((_done, fail) =>
				init.signal?.addEventListener('abort', () => fail(new Error('timeout')))
			);
		expect(refusalOf(await send(call('notes-get')))).toEqual({
			status: 504,
			code: 'MOUNT_TIMEOUT',
			marked: '1',
		});
		script = () => Promise.reject(new TypeError('fetch failed'));
		expect(refusalOf(await send(call('notes-get')))).toEqual({
			status: 502,
			code: 'MOUNT_UNREACHABLE',
			marked: '1',
		});
	});

	it('P6-E5: a stream passes notifications before its one response and ends after it; server requests are dropped', async () => {
		script = () =>
			new Response(
				[
					'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}',
					'',
					'data: {"jsonrpc":"2.0","id":50,"method":"elicitation/create","params":{}}',
					'',
					'data: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}',
					'',
					'data: {"jsonrpc":"2.0","method":"notifications/late"}',
					'',
				].join('\n'),
				{ status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } }
			);
		const answer = await send(call('notes-get'));
		expect(answer.headers['content-type']).toBe('text/event-stream');
		expect(answer.body).toBe(
			'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[]}}\n\n'
		);
	});
});

describe("P6-E5: the trust review's fixes on the route", () => {
	it('P6-E5: a refusal made while forwarding is journaled with its code: a timeout, an invalid answer', async () => {
		await relay.close();
		relay = openRelay({ relay_timeout_ms: 100 });
		await relay.catalogs.rediscover('work');
		script = (_body, init) =>
			new Promise<Response>((_done, fail) =>
				init.signal?.addEventListener('abort', () => fail(new Error('timeout')))
			);
		await send(call('notes-get'));
		script = () => new Response('<p>', { status: 200, headers: { 'content-type': 'text/html' } });
		await send({ jsonrpc: '2.0', id: 9, method: 'ping' });
		expect(journal.map((entry) => [entry.input, entry.result.error?.code])).toEqual([
			[{ instance: 'work', command: 'notes-get' }, 'MOUNT_TIMEOUT'],
			[{ instance: 'work', command: 'ping' }, 'MOUNT_RESULT_INVALID'],
		]);
	});

	it("P6-E5: a session DELETE's deadline is 504 MOUNT_TIMEOUT, and an instance's JSON-RPC error to it passes back", async () => {
		await relay.close();
		relay = openRelay({ relay_timeout_ms: 100 });
		await relay.catalogs.rediscover('work');
		const initAnswer = (id: string) =>
			jsonAnswer({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }, 200, {
				'mcp-session-id': id,
			});
		script = (body, init) =>
			body.includes('"initialize"')
				? initAnswer('slow-del')
				: new Promise<Response>((_done, fail) =>
						init.signal?.addEventListener('abort', () => fail(new Error('timeout')))
					);
		await send(initialize());
		expect(
			refusalOf(
				await send(undefined, { method: 'DELETE', headers: { 'mcp-session-id': 'slow-del' } })
			)
		).toEqual({ status: 504, code: 'MOUNT_TIMEOUT', marked: '1' });
		script = (body) =>
			body.includes('"initialize"')
				? initAnswer('err-del')
				: jsonAnswer({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'gone' } }, 400);
		await send(initialize());
		const answered = await send(undefined, {
			method: 'DELETE',
			headers: { 'mcp-session-id': 'err-del' },
		});
		expect(answered.status).toBe(400);
		expect(JSON.parse(answered.body)).toEqual({
			jsonrpc: '2.0',
			id: null,
			error: { code: -32000, message: 'gone' },
		});
	});

	it('P6-E5: the records are read after the body arrives: a membership ended while it was arriving refuses the call', async () => {
		const answer = new Promise<PageAnswer>((done, fail) => {
			const text = JSON.stringify(call('notes-get', {}, scope(ATLAS.id)));
			const outgoing = request(
				{
					host: pageUrl.hostname,
					port: pageUrl.port,
					path: '/mounts/work/mcp',
					method: 'POST',
					headers: {
						origin: ORIGIN,
						'content-type': 'application/json',
						'content-length': Buffer.byteLength(text),
						'x-test-person': 'usr_bea',
					},
				},
				(incoming) => {
					const chunks: Buffer[] = [];
					incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
					incoming.on('end', () =>
						done({
							status: incoming.statusCode ?? 0,
							headers: incoming.headers,
							body: Buffer.concat(chunks).toString(),
						})
					);
				}
			);
			outgoing.on('error', fail);
			outgoing.write(text.slice(0, 10));
			setTimeout(() => {
				people.delete('usr_bea');
				outgoing.end(text.slice(10));
			}, 100);
		});
		expect(refusalOf(await answer).code).toBe('WORKSPACE_NOT_MEMBER');
		expect(ran).toEqual([]);
	});

	it("P6-E5: a stream's wait for the page ends on the request's abort, with no listener left behind", async () => {
		const { EventEmitter } = await import('node:events');
		const page = Object.assign(new EventEmitter(), {
			destroyed: false,
		}) as unknown as import('node:http').ServerResponse;
		const controller = new AbortController();
		const waiting = drained(page, controller.signal);
		controller.abort();
		await waiting;
		expect((page as unknown as InstanceType<typeof EventEmitter>).listenerCount('drain')).toBe(0);
		expect((page as unknown as InstanceType<typeof EventEmitter>).listenerCount('close')).toBe(0);
		const drainedOnce = drained(page, new AbortController().signal);
		(page as unknown as InstanceType<typeof EventEmitter>).emit('drain');
		await drainedOnce;
		expect((page as unknown as InstanceType<typeof EventEmitter>).listenerCount('close')).toBe(0);
	});
});

describe("P6-E5: the re-check's fixes on the route", () => {
	/** A page request whose body arrives in two parts, `between` running after the first. */
	function slowBody(body: unknown, between: () => void | Promise<void>): Promise<PageAnswer> {
		const text = JSON.stringify(body);
		return new Promise((done, fail) => {
			const outgoing = request(
				{
					host: pageUrl.hostname,
					port: pageUrl.port,
					path: '/mounts/work/mcp',
					method: 'POST',
					headers: {
						origin: ORIGIN,
						'content-type': 'application/json',
						'content-length': Buffer.byteLength(text),
						'x-test-person': 'usr_bea',
					},
				},
				(incoming) => {
					const chunks: Buffer[] = [];
					incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
					incoming.on('end', () =>
						done({
							status: incoming.statusCode ?? 0,
							headers: incoming.headers,
							body: Buffer.concat(chunks).toString(),
						})
					);
				}
			);
			outgoing.on('error', fail);
			outgoing.write(text.slice(0, 10));
			setTimeout(async () => {
				await between();
				outgoing.end(text.slice(10));
			}, 50);
		});
	}

	it('P6-E5: a request whose body was still arriving when the relay closed forwards nothing', async () => {
		const closing = relay;
		const answer = await slowBody(call('notes-get'), () => closing.close());
		expect(refusalOf(answer)).toEqual({ status: 503, code: 'SERVER_UNAVAILABLE', marked: '1' });
		expect(ran).toEqual([]);
		relay = openRelay();
		await relay.catalogs.rediscover('work');
	});

	it('P6-E5: an `initialize` with every slot held is refused before any binding is evicted', async () => {
		await relay.close();
		relay = openRelay({ relay_concurrency_per_person: 1 });
		await relay.catalogs.rediscover('work');
		let issued = 0;
		script = (body, init) => {
			if (body.includes('"initialize"'))
				return jsonAnswer(
					{ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } },
					200,
					{
						'mcp-session-id': `b${issued++}`,
					}
				);
			if (init.method === 'DELETE') return new Response(null, { status: 204 });
			return new Promise<Response>((_done, fail) =>
				init.signal?.addEventListener('abort', () => fail(new Error('aborted')))
			);
		};
		for (let index = 0; index < 4; index++) await send(initialize());
		const controller = new AbortController();
		const held = send(call('notes-get'), {
			signal: controller.signal,
			headers: { 'mcp-session-id': 'b0' },
		}).catch(() => undefined);
		await new Promise((done) => setTimeout(done, 50));
		const deletes = () => sent.filter((request) => request.method === 'DELETE').length;
		const before = deletes();
		expect(refusalOf(await send(initialize())).code).toBe('MOUNT_LIMIT');
		expect(deletes()).toBe(before);
		controller.abort();
		await held;
	});

	it("P6-E5: a DELETE for an evicted id is answered as a foreign or unknown one's: 204, the same bytes, nothing forwarded", async () => {
		let issued = 0;
		script = (body, init) => {
			if (body.includes('"initialize"'))
				return jsonAnswer(
					{ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } },
					200,
					{ 'mcp-session-id': `e${issued++}` }
				);
			return new Response(null, { status: init.method === 'DELETE' ? 204 : 200 });
		};
		// Four bindings fill the person's slots; a fifth evicts the least recently used idle one, e0, with the
		// relay's own upstream DELETE.
		for (let index = 0; index < 5; index++) await send(initialize());
		const evictions = sent.filter((request) => request.method === 'DELETE');
		expect(evictions.map((request) => request.headers['mcp-session-id'])).toEqual(['e0']);
		const count = sent.length;
		const evicted = await send(undefined, {
			method: 'DELETE',
			headers: { 'mcp-session-id': 'e0' },
		});
		const unknown = await send(undefined, {
			method: 'DELETE',
			headers: { 'mcp-session-id': 'never-issued' },
		});
		expect(evicted.status).toBe(204);
		// The whole answer, every header but the ones each response stamps for itself.
		const shape = (answer: typeof evicted) => {
			const { date: _date, connection: _connection, ...headers } = answer.headers;
			return { status: answer.status, body: answer.body, headers };
		};
		expect(shape(evicted)).toEqual(shape(unknown));
		expect(sent.length).toBe(count);
		// Its use is MOUNT_SESSION_UNKNOWN too: the binding is gone, not merely idle.
		expect(
			refusalOf(await send(call('notes-get'), { headers: { 'mcp-session-id': 'e0' } })).code
		).toBe('MOUNT_SESSION_UNKNOWN');
	});

	it('P6-E5: a refused name is recorded to 128 characters; a stream that ends with no response is recorded MOUNT_RESULT_INVALID', async () => {
		await send(call(`x${'y'.repeat(1000)}`));
		expect((journal.at(-1)?.input as { command?: string } | undefined)?.command).toHaveLength(128);
		script = () =>
			new Response('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n', {
				status: 200,
				headers: { 'content-type': 'text/event-stream' },
			});
		await send(call('notes-get'));
		expect(journal.at(-1)?.result.error?.code).toBe('MOUNT_RESULT_INVALID');
	});

	it('P6-E5: the records are read again after a rediscovery: a membership ended during it refuses the call', async () => {
		await relay.close();
		let now = 1_000_000;
		relay = openRelay({}, {}, () => now);
		await relay.catalogs.rediscover('work');
		now += 31_000;
		script = (body) => {
			if (body.includes('afd-help')) people.delete('usr_bea');
			return undefined;
		};
		expect(refusalOf(await send(call('afd-call', { command: 'notes-new' }))).code).toBe(
			'WORKSPACE_NOT_MEMBER'
		);
	});

	it("P6-E5: every code the relay answers with, but the server's own `SERVER_UNAVAILABLE`, is one of the kernel's", async () => {
		const { MOUNT_FAILURE_CODES } = await import('@lushly-dev/loam-kernel/mounted');
		const { RELAY_CODES } = await import('./refusals.js');
		for (const code of Object.keys(RELAY_CODES).filter((code) => code !== 'SERVER_UNAVAILABLE'))
			expect(MOUNT_FAILURE_CODES.has(code as never), code).toBe(true);
	});

	it("P6-E5: the kernel's `MountFailureCode` and `LoamKernelErrorCode` hold each relay code, at run time and in the types", async () => {
		const { MOUNT_FAILURE_CODES } = await import('@lushly-dev/loam-kernel/mounted');
		const { RELAY_CODES } = await import('./refusals.js');
		// `LoamKernelErrorCode` is a type alone, with no runtime list: `pnpm check`'s typecheck holds it, and fails here
		// on any relay code outside it. `MountFailureCode` holds all but the server's own `SERVER_UNAVAILABLE`, which the
		// browser reads as `MOUNT_UNREACHABLE` (step 6's deviation 3).
		const kernelHolds: [Exclude<RelayCode, LoamKernelErrorCode>] extends [never] ? true : false =
			true;
		const mountHolds: [
			Exclude<Exclude<RelayCode, 'SERVER_UNAVAILABLE'>, MountFailureCode>,
		] extends [never]
			? true
			: false = true;
		expect([kernelHolds, mountHolds]).toEqual([true, true]);
		const codes = Object.keys(RELAY_CODES) as RelayCode[];
		expect(codes).toContain('SERVER_UNAVAILABLE');
		expect(codes.filter((code) => !MOUNT_FAILURE_CODES.has(code as MountFailureCode))).toEqual([
			'SERVER_UNAVAILABLE',
		]);
	});

	it('P5-C2: honors tighter live messageBytes from loam.limits and never raises above limits.request_body_bytes', async () => {
		let liveMessageBytes = 256;
		const bounded = createRelay({
			origin: ORIGIN,
			workspace: WORKSPACE,
			limits: { ...SERVER_LIMITS_V1, request_body_bytes: 512 },
			messageBytes: () => liveMessageBytes,
			instances: [
				{
					entry: entry(),
					url: fixtureUrl,
					bearer: BEARER,
					manifest: async () => ({ plugin: { id: 'notes', kind: 'mounted' } }) as never,
				},
			],
			async session(incoming) {
				const person = incoming.headers['x-test-person'];
				return typeof person === 'string' ? { person } : { refused: 'UNAUTHORIZED' };
			},
			membership: async (person) => ({
				mode: 'provider',
				members: people.has(person)
					? new Map([[person, people.get(person) as 'member']])
					: new Map(),
				digest: 'd',
			}),
			workspaceApp: async (instance) =>
				instance === 'work'
					? ({ id: 'work', listed: 'g1', overrides: {} } as WorkspaceAppV1)
					: null,
			projects: async () => [ATLAS, VAULT],
			journal: async (record) => journal.push(record),
			fetch: recordingFetch as typeof fetch,
			scheduleDiscovery: false,
		});
		const prev = relay;
		relay = bounded;
		try {
			await relay.catalogs.rediscover('work');
			// 300 bytes > liveMessageBytes (256) < request_body_bytes (512) -> 413 REQUEST_TOO_LARGE!
			const tightened = await send(call('notes-get', { text: 'a'.repeat(300) }));
			expect(tightened.status).toBe(413);
			expect(refusalOf(tightened).code).toBe('REQUEST_TOO_LARGE');

			// Raising liveMessageBytes above request_body_bytes (512) NEVER raises the hard ceiling!
			liveMessageBytes = 4096;
			const ceiling = await send(call('notes-get', { text: 'a'.repeat(600) }));
			expect(ceiling.status).toBe(413);
			expect(refusalOf(ceiling).code).toBe('REQUEST_TOO_LARGE');

			// Under both bounds (e.g. 120 bytes) succeeds!
			const ok = await send(call('notes-get', { text: 'ok' }));
			expect(ok.status).toBe(200);
		} finally {
			await bounded.close();
			relay = prev;
		}
	});

	it('#3836: forwards expose.apps-only mounted commands for a granted enabled caller, strips dev.loam/caller, and fails closed once disabled', async () => {
		let callerEnabled = true;
		const appsOnlyEntry = entry({
			projects: ['atlas'],
			commands: {
				'work-delete': { expose: { palette: false, agent: false, apps: true } },
			},
		});
		const grantedRelay = createRelay({
			origin: ORIGIN,
			workspace: WORKSPACE,
			limits: SERVER_LIMITS_V1,
			instances: [
				{
					entry: appsOnlyEntry,
					url: fixtureUrl,
					bearer: BEARER,
					manifest: async () => ({ plugin: { id: 'notes', kind: 'mounted' } }) as never,
				},
			],
			caller: async (instance) =>
				instance === 'viewer'
					? {
							grants: new Set(['calls']),
							calls: [{ app: 'notes', commands: ['work-delete'] }],
						}
					: undefined,
			async session(incoming) {
				const person = incoming.headers['x-test-person'];
				return typeof person === 'string' ? { person } : { refused: 'UNAUTHORIZED' };
			},
			membership: async (person) => ({
				mode: 'provider',
				members: people.has(person)
					? new Map([[person, people.get(person) as 'member']])
					: new Map(),
				digest: 'd',
			}),
			workspaceApp: async (instance) => {
				if (instance === 'work')
					return { id: 'work', listed: 'g1', overrides: {} } as WorkspaceAppV1;
				if (instance === 'viewer')
					return {
						id: 'viewer',
						listed: 'g1',
						overrides: callerEnabled ? {} : { enabled: false },
					} as WorkspaceAppV1;
				return null;
			},
			projects: async () => [ATLAS, VAULT],
			journal: async (record) => journal.push(record),
			fetch: recordingFetch as typeof fetch,
			scheduleDiscovery: false,
		});
		const prev = relay;
		relay = grantedRelay;
		try {
			await relay.catalogs.rediscover('work');
			sent.length = 0;
			journal.length = 0;

			// Without dev.loam/caller: refused (403 MOUNT_COMMAND_NOT_EXPOSED), nothing forwarded upstream.
			const direct = await send({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: {
					name: 'afd-call',
					arguments: { command: 'notes-delete', input: {} },
					_meta: { 'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id } },
				},
			});
			expect(direct.status).toBe(403);
			expect(refusalOf(direct).code).toBe('MOUNT_COMMAND_NOT_EXPOSED');
			expect(sent).toHaveLength(0);

			// With unknown caller: refused.
			const unknown = await send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: {
					name: 'afd-call',
					arguments: { command: 'notes-delete', input: {} },
					_meta: {
						'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id },
						'dev.loam/caller': 'rogue',
					},
				},
			});
			expect(unknown.status).toBe(403);
			expect(refusalOf(unknown).code).toBe('MOUNT_COMMAND_NOT_EXPOSED');
			expect(sent).toHaveLength(0);

			// With granted, enabled caller: forwarded cleanly with dev.loam/caller stripped upstream and journaled.
			const granted = await send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: {
					name: 'afd-call',
					arguments: { command: 'notes-delete', input: { id: 'n1' } },
					_meta: {
						'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id },
						'dev.loam/caller': 'viewer',
					},
				},
			});
			expect(granted.status, granted.body).toBe(200);
			expect(sent).toHaveLength(1);
			const upstreamBody = JSON.parse(sent[0]?.body ?? '{}');
			expect(upstreamBody.params._meta).toEqual({
				'dev.loam/callerKind': 'person',
				'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id },
			});
			expect(upstreamBody.params._meta['dev.loam/caller']).toBeUndefined();
			expect(journal.at(-1)?.input).toMatchObject({
				instance: 'work',
				command: 'notes-delete',
			});

			// Disabling the caller takes effect immediately on the next request.
			callerEnabled = false;
			sent.length = 0;
			const disabled = await send({
				jsonrpc: '2.0',
				id: 4,
				method: 'tools/call',
				params: {
					name: 'afd-call',
					arguments: { command: 'notes-delete', input: { id: 'n1' } },
					_meta: {
						'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id },
						'dev.loam/caller': 'viewer',
					},
				},
			});
			expect(disabled.status).toBe(403);
			expect(refusalOf(disabled).code).toBe('MOUNT_COMMAND_NOT_EXPOSED');
			expect(sent).toHaveLength(0);
		} finally {
			await grantedRelay.close();
			relay = prev;
		}
	});

	it('journals expose.apps calls under claimedCaller rather than verified caller', async () => {
		const appsOnlyEntry = entry({
			projects: ['atlas'],
			commands: {
				'work-delete': { expose: { palette: false, agent: false, apps: true } },
			},
		});
		const grantedRelay = createRelay({
			origin: ORIGIN,
			workspace: WORKSPACE,
			limits: SERVER_LIMITS_V1,
			instances: [
				{
					entry: appsOnlyEntry,
					url: fixtureUrl,
					bearer: BEARER,
					manifest: async () => ({ plugin: { id: 'notes', kind: 'mounted' } }) as never,
				},
			],
			caller: async (instance) =>
				instance === 'viewer'
					? {
							grants: new Set(['calls']),
							calls: [{ app: 'notes', commands: ['work-delete'] }],
						}
					: undefined,
			async session(incoming) {
				const person = incoming.headers['x-test-person'];
				return typeof person === 'string' ? { person } : { refused: 'UNAUTHORIZED' };
			},
			membership: async (person) => ({
				mode: 'provider',
				members: people.has(person)
					? new Map([[person, people.get(person) as 'member']])
					: new Map(),
				digest: 'd',
			}),
			workspaceApp: async (instance) => {
				if (instance === 'work' || instance === 'viewer')
					return { id: instance, listed: 'g1', overrides: {} } as WorkspaceAppV1;
				return null;
			},
			projects: async () => [ATLAS, VAULT],
			journal: async (record) => journal.push(record),
			fetch: recordingFetch as typeof fetch,
			scheduleDiscovery: false,
		});
		const prev = relay;
		relay = grantedRelay;
		try {
			await relay.catalogs.rediscover('work');
			journal.length = 0;
			const granted = await send({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: {
					name: 'afd-call',
					arguments: { command: 'notes-delete', input: { id: 'n1' } },
					_meta: {
						'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id },
						'dev.loam/caller': 'viewer',
					},
				},
			});
			expect(granted.status, granted.body).toBe(200);
			const input = journal.at(-1)?.input as Record<string, unknown>;
			expect(input.claimedCaller).toBe('viewer');
			expect(input.caller).toBeUndefined();
		} finally {
			await grantedRelay.close();
			relay = prev;
		}
	});

	it('caches callee scope_levels across requests, refuses workspace calls to project-only mounts, and fails closed when manifest() rejects', async () => {
		let manifestCalls = 0;
		let failManifest = false;
		const projectOnlyEntry = entry({ projects: undefined });
		const scopedRelay = createRelay({
			origin: ORIGIN,
			workspace: WORKSPACE,
			limits: SERVER_LIMITS_V1,
			instances: [
				{
					entry: projectOnlyEntry,
					url: fixtureUrl,
					bearer: BEARER,
					manifest: async () => {
						manifestCalls += 1;
						if (failManifest) throw new Error('EIO');
						return {
							plugin: { id: 'notes', kind: 'mounted' },
							app: { scope_levels: ['project'] },
						} as never;
					},
				},
			],
			async session(incoming) {
				const person = incoming.headers['x-test-person'];
				return typeof person === 'string' ? { person } : { refused: 'UNAUTHORIZED' };
			},
			membership: async (person) => ({
				mode: 'provider',
				members: people.has(person)
					? new Map([[person, people.get(person) as 'member']])
					: new Map(),
				digest: 'd',
			}),
			workspaceApp: async (instance) =>
				instance === 'work'
					? ({ id: 'work', listed: 'g1', overrides: {} } as WorkspaceAppV1)
					: null,
			projects: async () => [ATLAS, VAULT],
			journal: async (record) => journal.push(record),
			fetch: recordingFetch as typeof fetch,
			scheduleDiscovery: false,
		});
		const prev = relay;
		relay = scopedRelay;
		try {
			await relay.catalogs.rediscover('work');
			manifestCalls = 0;
			sent.length = 0;

			// Workspace-level call fails closed on a project-only mount even without `entry.projects`.
			failManifest = true;
			const unreadable = await send({
				jsonrpc: '2.0',
				id: 1,
				method: 'tools/call',
				params: { name: 'afd-call', arguments: { command: 'notes-get', input: {} } },
			});
			expect(unreadable.status).toBe(403);
			expect(refusalOf(unreadable).code).toBe('MOUNT_PROJECT_NOT_LISTED');
			expect(sent).toHaveLength(0);
			expect(manifestCalls).toBe(1);

			// Transient manifest error did not poison the cache: recovery reads once and caches across requests.
			failManifest = false;
			const workspaceCall = await send({
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: 'afd-call', arguments: { command: 'notes-get', input: {} } },
			});
			expect(workspaceCall.status).toBe(403);
			expect(refusalOf(workspaceCall).code).toBe('MOUNT_PROJECT_NOT_LISTED');
			expect(sent).toHaveLength(0);
			expect(manifestCalls).toBe(2);

			const projectCall = await send({
				jsonrpc: '2.0',
				id: 3,
				method: 'tools/call',
				params: {
					name: 'afd-call',
					arguments: { command: 'notes-get', input: {} },
					_meta: { 'dev.loam/scope': { workspace: WORKSPACE, project: ATLAS.id } },
				},
			});
			expect(projectCall.status, projectCall.body).toBe(200);
			expect(sent).toHaveLength(1);
			// Still 2: second request reused the cached scope_levels promise.
			expect(manifestCalls).toBe(2);
		} finally {
			await scopedRelay.close();
			relay = prev;
		}
	});
});
