/**
 * @fileoverview Shared test harnesses for hosted relay `subscriptions/listen` unit and host
 * lifecycle suites (`#5068` Step 2b).
 */

import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type JournalRecord, success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand, type McpHandler } from '@lushly-dev/afd-server';
import { seedTestPeople, TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { ProjectV1 } from '@lushly-dev/loam-kernel/mounted';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { expect } from 'vitest';
import { z } from 'zod';
import { restrictAcls } from '../acl.js';
import { runBootstrap, withBootstrapProvider } from '../bootstrap.js';
import { type DevProfile, runDev } from '../dev.js';
import { deploymentFile, fixtureDist } from '../test-support.js';
import { trustingFetch } from '../testing/fetch.js';
import { createRelay, type Relay, type RelayOptions, type SessionRead } from './route.js';

export const RELAY_ORIGIN = 'https://loam.test';
export const RELAY_WORKSPACE = 'acme';
export const RELAY_BEARER = 'sub-relay-bearer-0123456789';

export interface SseStreamHandle {
	readonly status: number;
	readonly headers: Headers;
	readonly errorText: string;
	readonly events: Array<Record<string, unknown>>;
	readonly done: Promise<{ cut: boolean }>;
	abort(): void;
}

export const listenBody = (
	uris: readonly string[],
	options: { id?: number | string; scope?: { workspace: string; project?: string } } = {}
) =>
	JSON.stringify({
		jsonrpc: '2.0',
		id: options.id ?? 1,
		method: 'subscriptions/listen',
		params: {
			notifications: { resourceSubscriptions: [...uris] },
			_meta: {
				'io.modelcontextprotocol/protocolVersion': '2026-07-28',
				'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
				...(options.scope ? { 'dev.loam/scope': options.scope } : {}),
			},
		},
	});

export function makeTestProject(id: string, slug: string, access: ProjectV1['access']): ProjectV1 {
	return {
		id,
		workspace: RELAY_WORKSPACE,
		slug,
		name: slug,
		icon: 'folder',
		status: 'active',
		access,
		memberEpoch: 0,
		createdAt: 0,
		updatedAt: 0,
		createdBy: 'usr_olu',
		updatedBy: 'usr_olu',
	};
}

export async function readSseResponse(
	response: Response,
	controller: AbortController
): Promise<SseStreamHandle> {
	const events: Array<Record<string, unknown>> = [];
	if (response.status !== 200) {
		return {
			status: response.status,
			headers: response.headers,
			errorText: await response.text(),
			events,
			done: Promise.resolve({ cut: false }),
			abort: () => controller.abort(),
		};
	}
	let cut = false;
	const done = (async () => {
		if (!response.body) return { cut: false };
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buf = '';
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buf += decoder.decode(chunk.value, { stream: true });
				for (;;) {
					const idx = buf.indexOf('\n\n');
					if (idx === -1) break;
					const block = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					const data = block
						.split('\n')
						.filter((line) => line.startsWith('data:'))
						.map((line) => line.slice(5).trimStart())
						.join('\n');
					if (data) events.push(JSON.parse(data) as Record<string, unknown>);
				}
			}
		} catch {
			cut = true;
		} finally {
			await reader.cancel().catch(() => {});
		}
		return { cut };
	})();
	return {
		status: response.status,
		headers: response.headers,
		errorText: '',
		events,
		done,
		abort: () => controller.abort(),
	};
}

export interface RouteSubHarness {
	now: number;
	listed: boolean;
	readonly sent: Array<{ headers: Headers; body: string }>;
	readonly journal: JournalRecord[];
	readonly members: Map<string, 'owner' | 'admin' | 'member'>;
	projects: ProjectV1[];
	readonly sessions: Map<string, { person: string; sessionId: string; expiresAt?: number }>;
	instead: (body: string, init?: RequestInit) => Promise<Response> | undefined;
	readonly fixtureHandler: McpHandler;
	readonly relay: Relay;
	open(
		entryExtra?: Record<string, unknown>,
		relayExtra?: Partial<RelayOptions>,
		limitsExtra?: Record<string, unknown>
	): Promise<void>;
	openStream(
		body: string,
		sessionKey?: string,
		extraHeaders?: Record<string, string>
	): Promise<SseStreamHandle>;
	postRaw(
		body: string,
		sessionKey?: string
	): Promise<{ status: number; headers: Headers; text: string }>;
	close(): Promise<void>;
}

export async function createRouteSubHarness(): Promise<RouteSubHarness> {
	const fixtureHandler = createMcpHandler({
		name: 'notes-sub-fixture',
		version: '0.1.0',
		host: '127.0.0.1',
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['notes-ping'],
		commands: [
			defineCommand({
				name: 'notes-ping',
				description: 'Ping',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ pong: true }),
			}),
		] as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.strictObject({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		resources: {
			list: () => [
				{
					uri: 'ui://notes/board',
					name: 'Board',
					mimeType: 'text/html;profile=mcp-app',
					content: '<!doctype html><p>board</p>',
				},
			],
		} as never,
		resourceSubscriptions: {
			enabled: true,
			canSubscribe: () => true,
		},
	});
	const fixture = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
		incoming.on('end', () => {
			void fixtureHandler(incoming, outgoing, Buffer.concat(chunks).toString('utf8'));
		});
	});
	await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done));
	const fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;

	let activeRelay: Relay | undefined;
	const page = createServer((incoming, outgoing) => {
		void activeRelay?.handle(incoming, outgoing, (incoming.url ?? '/').slice(1));
	});
	await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
	const pageBase = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;

	const harness: RouteSubHarness = {
		now: 1_700_000_000_000,
		listed: true,
		sent: [],
		journal: [],
		members: new Map([
			['usr_bea', 'member'],
			['usr_olu', 'owner'],
		]),
		projects: [
			makeTestProject('prj_atlas', 'atlas', { mode: 'workspace' }),
			makeTestProject('prj_vault', 'vault', { mode: 'restricted', members: ['usr_olu'] }),
		],
		sessions: new Map([
			['sess_bea_1', { person: 'usr_bea', sessionId: 'sid_bea_1' }],
			['sess_bea_2', { person: 'usr_bea', sessionId: 'sid_bea_2' }],
			['sess_olu_1', { person: 'usr_olu', sessionId: 'sid_olu_1' }],
		]),
		instead: () => undefined,
		fixtureHandler,
		get relay() {
			return activeRelay as Relay;
		},
		async open(entryExtra = { views: true }, relayExtra = {}, limitsExtra = {}) {
			await activeRelay?.close();
			activeRelay = createRelay({
				origin: RELAY_ORIGIN,
				workspace: RELAY_WORKSPACE,
				limits: { ...SERVER_LIMITS_V1, ...limitsExtra },
				instances: [
					{
						entry: {
							instance: 'work',
							app: 'notes',
							package: 'apps/notes/',
							transport: 'http',
							prefix: 'work',
							route: 'mounts/work/mcp',
							...entryExtra,
						} as never,
						url: fixtureUrl,
						bearer: RELAY_BEARER,
						manifest: async () => ({ plugin: { id: 'notes', kind: 'mounted' } }) as never,
					},
				],
				session: async (incoming): Promise<SessionRead> => {
					const sid = String(incoming.headers['x-test-session'] ?? '');
					const found = harness.sessions.get(sid);
					if (!found) return { refused: 'UNAUTHORIZED' };
					return {
						person: found.person,
						sessionId: found.sessionId,
						...(found.expiresAt !== undefined ? { expiresAt: found.expiresAt } : {}),
					};
				},
				membership: async () => ({
					mode: 'provider',
					members: new Map(harness.members),
					digest: 'd',
				}),
				workspaceApp: async () =>
					(harness.listed ? { id: 'work', listed: 'g1', overrides: {} } : null) as never,
				projects: async () => [...harness.projects],
				journal: async (record) => {
					harness.journal.push(record);
				},
				fetch: (async (input, init) => {
					harness.sent.push({
						headers: new Headers(init?.headers),
						body: String(init?.body ?? ''),
					});
					return harness.instead(String(init?.body ?? ''), init) ?? fetch(input, init);
				}) as typeof fetch,
				scheduleDiscovery: false,
				clock: () => harness.now,
				...relayExtra,
			});
			await activeRelay.catalogs.rediscover('work');
			harness.sent.length = 0;
			harness.journal.length = 0;
		},
		async openStream(body, sessionKey = 'sess_bea_1', extraHeaders = {}) {
			const controller = new AbortController();
			const response = await fetch(`${pageBase}/mounts/work/mcp`, {
				method: 'POST',
				headers: {
					origin: RELAY_ORIGIN,
					'content-type': 'application/json',
					accept: 'text/event-stream, application/json',
					'x-test-session': sessionKey,
					...extraHeaders,
				},
				body,
				signal: controller.signal,
			});
			return readSseResponse(response, controller);
		},
		async postRaw(body, sessionKey = 'sess_bea_1') {
			const response = await fetch(`${pageBase}/mounts/work/mcp`, {
				method: 'POST',
				headers: {
					origin: RELAY_ORIGIN,
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream',
					'x-test-session': sessionKey,
				},
				body,
			});
			return { status: response.status, headers: response.headers, text: await response.text() };
		},
		async close() {
			await activeRelay?.close();
			fixtureHandler.dispose();
			for (const server of [page, fixture]) {
				server.closeAllConnections();
				await new Promise((done) => server.close(done));
			}
		},
	};
	return harness;
}

const HOST_BASE = '/loam/';
const HOST_PASSWORD = 'correct horse battery staple';
const HOST_BEARER = 'host-lifecycle-sub-bearer-0123456789';

const PROBE_MODULE = `
async function readJson(incoming) {
	const chunks = [];
	for await (const chunk of incoming) chunks.push(chunk);
	return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}
export default {
	name: 'subprobe',
	register(services) {
		return async (incoming, outgoing, subpath) => {
			if (subpath !== '/call') {
				outgoing.writeHead(404);
				return outgoing.end();
			}
			const who = await services.sessionPrincipal(incoming);
			if ('refused' in who) {
				outgoing.writeHead(who.status, { 'content-type': 'application/json' });
				return outgoing.end(JSON.stringify(who));
			}
			const { command, input, scope } = await readJson(incoming);
			const result = await services.callAs(who.principal, command, input, scope);
			outgoing.writeHead(200, { 'content-type': 'application/json' });
			return outgoing.end(JSON.stringify(result));
		};
	},
};
`;

export interface HostSubHarness {
	readonly base: string;
	readonly profile: DevProfile;
	readonly hostFetch: typeof fetch;
	readonly ids: Record<string, string>;
	readonly ownerCookie: string;
	readonly beaCookie1: string;
	readonly beaCookie2: string;
	hostClosed: boolean;
	kernelCall(
		cookie: string,
		personId: string,
		command: string,
		input: unknown
	): Promise<{ success: boolean; data?: Record<string, unknown>; error?: unknown }>;
	openStream(
		cookie: string,
		uris: readonly string[],
		options: { id: string; project?: string }
	): Promise<SseStreamHandle>;
	close(): Promise<void>;
}

export async function expectCloseWithin(
	stream: SseStreamHandle,
	label: string,
	timeoutMs = 2_000
): Promise<{ cut: boolean }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			stream.done,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => {
					stream.abort();
					reject(
						new Error(`${label}: idle subscription stream did not close within ${timeoutMs}ms`)
					);
				}, timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export async function createHostSubHarness(
	prefix = 'loam-host-sub-',
	/** The instance's `caller_identity`, which a version 5 deployment alone takes (#5639). */
	callerIdentity?: readonly string[],
	/** `tasks` opts the instance into MCP Tasks and lets `notes-ping` run as one (#5678). */
	{ tasks = false }: { tasks?: boolean } = {}
): Promise<HostSubHarness> {
	const suiteRoot = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	if (process.platform === 'win32') restrictAcls([suiteRoot]);

	const fixtureHandler = createMcpHandler({
		name: 'notes-lifecycle',
		version: '0.1.0',
		host: '127.0.0.1',
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['notes-ping'],
		commands: [
			defineCommand({
				name: 'notes-ping',
				description: 'Ping',
				mutation: false,
				...(tasks ? { task: 'optional' as const } : {}),
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ pong: true }),
			}),
		] as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.strictObject({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		resources: {
			list: () => [
				{
					uri: 'ui://notes/board',
					name: 'Board',
					mimeType: 'text/html;profile=mcp-app',
					content: '<!doctype html><p>board</p>',
				},
			],
		} as never,
		resourceSubscriptions: {
			enabled: true,
			canSubscribe: () => true,
		},
		...(tasks
			? {
					createContext: () => ({ actor: { kind: 'service' as const, id: 'loam-relay' } }),
					taskOptions: { callersIdentifiedByHook: true },
				}
			: {}),
	});
	const fixture: Server = createServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
		incoming.on('end', () => {
			void fixtureHandler(incoming, outgoing, Buffer.concat(chunks).toString('utf8'));
		});
	});
	await new Promise<void>((resolve) => fixture.listen(0, '127.0.0.1', resolve));
	const fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;

	const pkgDir = join(suiteRoot, 'notes-pkg');
	await mkdir(pkgDir, { recursive: true });
	await writeFile(
		join(pkgDir, 'app-manifest.json'),
		JSON.stringify({
			manifest_version: 5,
			protocol: 1,
			afd_contract: '1.0',
			plugin: {
				id: 'notes',
				title: 'Notes',
				version: '0.1.0',
				description: 'Notes lifecycle fixture',
				kind: 'mounted',
				domains: ['notes'],
			},
			mount: { prefix: 'notes', transport: 'http' },
			app: { scope_levels: ['workspace', 'project'] },
		})
	);
	const bearerFile = join(suiteRoot, 'notes.token');
	await writeFile(bearerFile, HOST_BEARER, { mode: 0o600 });
	await chmod(bearerFile, 0o600);
	const probeFile = join(suiteRoot, 'subprobe.mjs');
	await writeFile(probeFile, PROBE_MODULE);

	const toml = [
		'[workspace]',
		'id = "acme"',
		'',
		'[identity]',
		'mode = "provider"',
		'organization = "acme"',
		'methods = ["passkey", "password"]',
		'',
		'[site]',
		`base_path = "${HOST_BASE}"`,
		'',
		'[apps.notes]',
		'app = "notes"',
		`package = ${JSON.stringify(pkgDir)}`,
		'transport = "http"',
		'prefix = "notes"',
		`url = ${JSON.stringify(fixtureUrl)}`,
		`bearer_file = ${JSON.stringify(bearerFile)}`,
		'views = true',
		'audience = "team"',
		...(tasks ? ['tasks = true'] : []),
		...(callerIdentity ? [`caller_identity = ${JSON.stringify(callerIdentity)}`] : []),
		'',
	].join('\n');

	const deployment = await deploymentFile(suiteRoot, toml, callerIdentity ? 5 : 4);
	const dist = await fixtureDist(suiteRoot);
	const report = await runBootstrap({
		form: 'dev',
		deployment,
		slug: 'acme',
		name: 'Acme',
		ownerEmail: 'first@acme.example',
	});
	let ids: Record<string, string> = {};
	await withBootstrapProvider({ form: 'dev', deployment }, async ({ provider }) => {
		ids = await seedTestPeople(provider.auth, report.organization.id, [
			{ email: 'olu@acme.example', name: 'Olu', role: 'owner', password: HOST_PASSWORD },
			{ email: 'bea@acme.example', name: 'Bea', role: 'member', password: HOST_PASSWORD },
		]);
	});
	const profile = await runDev({
		deployment,
		dist,
		rateLimit: TEST_RATE_LIMIT,
		modules: [probeFile],
	});
	const hostFetch = trustingFetch(readFileSync(profile.certificate));

	const signIn = async (email: string): Promise<string> => {
		const res = await hostFetch(`${profile.origin}${HOST_BASE}api/auth/sign-in/email`, {
			method: 'POST',
			headers: { origin: profile.origin, 'content-type': 'application/json' },
			body: JSON.stringify({ email, password: HOST_PASSWORD }),
		});
		expect(res.status, await res.clone().text()).toBe(200);
		return (res.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
	};

	const harness: HostSubHarness = {
		base: HOST_BASE,
		profile,
		hostFetch,
		ids,
		ownerCookie: await signIn('olu@acme.example'),
		beaCookie1: await signIn('bea@acme.example'),
		beaCookie2: await signIn('bea@acme.example'),
		hostClosed: false,
		async kernelCall(cookie, personId, command, input) {
			const res = await hostFetch(`${profile.origin}${HOST_BASE}api/kernel/call`, {
				method: 'POST',
				headers: {
					origin: profile.origin,
					'content-type': 'application/json',
					cookie,
					'loam-person': personId,
				},
				body: JSON.stringify({ command, input, scope: { workspace: 'acme' } }),
			});
			expect(res.status, await res.clone().text()).toBe(200);
			return (
				(await res.json()) as {
					result: { success: boolean; data?: Record<string, unknown>; error?: unknown };
				}
			).result;
		},
		async openStream(cookie, uris, options) {
			const controller = new AbortController();
			const res = await hostFetch(`${profile.origin}${HOST_BASE}mounts/notes/mcp`, {
				method: 'POST',
				headers: {
					origin: profile.origin,
					'content-type': 'application/json',
					accept: 'text/event-stream, application/json',
					cookie,
				},
				body: JSON.stringify({
					jsonrpc: '2.0',
					id: options.id,
					method: 'subscriptions/listen',
					params: {
						notifications: { resourceSubscriptions: [...uris] },
						_meta: {
							'io.modelcontextprotocol/protocolVersion': '2026-07-28',
							'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
							'dev.loam/scope': options.project
								? { workspace: 'acme', project: options.project }
								: { workspace: 'acme' },
						},
					},
				}),
				signal: controller.signal,
			});
			return readSseResponse(res, controller);
		},
		async close() {
			if (!harness.hostClosed) {
				await profile.host.close();
			}
			fixtureHandler.dispose();
			fixture.closeAllConnections();
			await new Promise((resolve) => fixture.close(resolve));
			await rm(suiteRoot, { recursive: true, force: true });
		},
	};
	return harness;
}
