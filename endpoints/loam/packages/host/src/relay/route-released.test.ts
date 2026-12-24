/**
 * #3571 over the relay's route, against a real AFD server that names the deployment's bearer an approver and serves
 * `ui://` views, and through AFD's own client as the page's `mount` chunk uses it, so the SDK reads every answer the
 * relay rebuilt: a person's approval (phase 5 specification, 7.2) and a mounted view (9.3).
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHttpTransport } from '@lushly-dev/afd-client/streamable-http';
import { type JournalRecord, success } from '@lushly-dev/afd-core';
import { createApprovalMiddleware, createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import { APPROVAL_META_KEY, HOLD_MS, MOUNTED_VIEW_LIMITS } from '@lushly-dev/loam-kernel/mounted';
import { SERVER_LIMITS_V1 } from '@lushly-dev/loam-manifest/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { APPROVAL_HANDLE } from './approvals.js';
import { createRelay, type Relay, type RelayInstance } from './route.js';

const ORIGIN = 'https://loam.test';
const WORKSPACE = 'acme';
const BEARER = 'bearer-secret-0123456789';
const VIEW = 'ui://notes/board';
const HTML = '<!doctype html><p>board</p>';
const SCOPE = { 'dev.loam/scope': { workspace: WORKSPACE } };

const ran: unknown[] = [];
const note = z.object({ id: z.string(), to: z.string().optional() });
const COMMANDS = [
	defineCommand({
		name: 'notes-get',
		description: 'Get a note',
		mutation: false,
		expose: { mcp: true, palette: true, agent: true },
		input: note,
		handler: async (input) => success({ id: input.id }),
	}),
	defineCommand({
		name: 'notes-send',
		description: 'Send a note',
		mutation: true,
		approval: 'required',
		expose: { mcp: true, palette: true, agent: true },
		input: note,
		async handler(input) {
			ran.push(input);
			return success({ sent: input.id });
		},
	}),
];

let fixture: Server;
let fixtureUrl = '';
let page: Server;
let pageBase = '';
let relay: Relay;
let now = 0;
/** What the relay sent the instance, and what the page read of the relay. */
const sent: Array<{ headers: Headers; body: string }> = [];
const read: string[] = [];
const journal: JournalRecord[] = [];
/** Answers a request in the instance's place, or lets it through. */
let instead: (body: string, init?: RequestInit) => Promise<Response> | undefined = () => undefined;
/** Whether the workspace lists the instance. */
let listed = true;
/** How long the workspace's record of it takes to read. */
let slow = 0;

async function open(
	extra: Record<string, unknown> = {},
	limits = {},
	identity?: RelayInstance['identity']
): Promise<void> {
	await relay?.close();
	relay = createRelay({
		origin: ORIGIN,
		workspace: WORKSPACE,
		limits: { ...SERVER_LIMITS_V1, ...limits },
		instances: [
			{
				entry: {
					instance: 'work',
					app: 'notes',
					package: 'apps/notes/',
					transport: 'http',
					prefix: 'work',
					route: 'mounts/work/mcp',
					...extra,
				} as never,
				url: fixtureUrl,
				bearer: BEARER,
				manifest: async () => ({ plugin: { id: 'notes', kind: 'mounted' } }) as never,
				...(identity ? { identity } : {}),
			},
		],
		session: async (incoming) => ({ person: String(incoming.headers['x-test-person']) }),
		membership: async () => ({
			mode: 'provider',
			members: new Map([
				['usr_bea', 'member'],
				['usr_olu', 'owner'],
			]),
			digest: 'd',
		}),
		workspaceApp: async () => {
			if (slow > 0) await new Promise((done) => setTimeout(done, slow));
			return (listed ? { id: 'work', listed: 'g1', overrides: {} } : null) as never;
		},
		projects: async () => [],
		journal: async (record) => journal.push(record),
		fetch: (async (input, init) => {
			sent.push({ headers: new Headers(init?.headers), body: String(init?.body ?? '') });
			return instead(String(init?.body ?? ''), init) ?? fetch(input, init);
		}) as typeof fetch,
		scheduleDiscovery: false,
		clock: () => now,
	});
	await relay.catalogs.rediscover('work');
	sent.length = 0;
	read.length = 0;
	journal.length = 0;
}

/** The held command, named by its entry: the person may run it, and `preview` is the read shown before it. */
const sendEntry = (preview?: string) => ({
	'work-send': {
		expose: { palette: true },
		...(preview ? { preview: { command: preview, input: ['id'] } } : {}),
	},
});
const RELEASED = { approvals: 'shell', commands: sendEntry('work-get') };

/** AFD's client through the relay, as a person's page. */
async function shell(person = 'usr_bea', mode: 'auto' | 'legacy' = 'auto') {
	const transport = new StreamableHttpTransport(`${pageBase}/mounts/work/mcp`, {
		clientName: 'loam',
		clientVersion: '1',
		mode,
		fetch: async (input, init) => {
			if ((init?.method ?? 'GET') === 'GET') return new Response(null, { status: 405 });
			const headers = new Headers(init?.headers);
			headers.set('origin', ORIGIN);
			headers.set('x-test-person', person);
			const response = await fetch(input, { ...init, headers });
			read.push(await response.clone().text());
			return response;
		},
	});
	await transport.connect();
	let id = 0;
	const request = (method: string, params: unknown) =>
		transport.send({ jsonrpc: '2.0', id: ++id, method, params } as never);
	return {
		transport,
		request,
		async send(input: Record<string, unknown>, approval?: string, name = 'notes-send') {
			const response = await request('tools/call', {
				name: 'afd-call',
				arguments: { command: name, input },
				_meta: { ...SCOPE, ...(approval !== undefined ? { [APPROVAL_META_KEY]: approval } : {}) },
			});
			const result = response.result as { content: Array<{ text: string }> };
			const structured = (result as { structuredContent?: unknown }).structuredContent;
			return (structured ?? JSON.parse(result.content[0]?.text ?? '')) as {
				success: boolean;
				data?: unknown;
				error?: { code: string; details?: { approvalToken?: string } };
			};
		},
	};
}

const tokenOf = (answer: { error?: { details?: { approvalToken?: string } } }) =>
	answer.error?.details?.approvalToken;

beforeAll(async () => {
	const handler = createMcpHandler({
		name: 'notes-fixture',
		version: '0.0.0',
		commands: COMMANDS as never,
		contextFields: [
			{
				name: 'scope',
				meta: 'dev.loam/scope',
				schema: z.strictObject({ workspace: z.string(), project: z.string().optional() }),
			},
		],
		host: '127.0.0.1',
		toolStrategy: 'hybrid',
		firstClassTools: ['notes-get', 'notes-send'],
		bootstrap: true,
		createContext: () => ({
			credentials: { issuer: 'https://id.test', subject: 'loam-host', clientId: 'loam' },
			actor: { kind: 'human', id: 'loam-host' },
		}),
		approver: () => true,
		middleware: [
			createApprovalMiddleware({
				secret: 'test-approver-secret-0123456789abcdef',
				commands: COMMANDS as never,
			}),
		],
		resources: {
			list: () => [
				{ uri: VIEW, name: 'Board', mimeType: 'text/html;profile=mcp-app', content: HTML },
				{ uri: 'notes://private', name: 'Private', mimeType: 'text/plain', content: 'secret' },
			],
		} as never,
	});
	fixture = createServer(handler);
	await new Promise<void>((done) => fixture.listen(0, '127.0.0.1', done));
	fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/mcp`;
	page = createServer((incoming, outgoing) => {
		void relay.handle(incoming, outgoing, (incoming.url ?? '/').slice(1));
	});
	await new Promise<void>((done) => page.listen(0, '127.0.0.1', done));
	pageBase = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await relay?.close();
	for (const server of [page, fixture]) {
		if (!server) continue;
		server.closeAllConnections();
		await new Promise((done) => server.close(done));
	}
});

beforeEach(() => {
	now += 10 * 60_000;
	ran.length = 0;
	listed = true;
	slow = 0;
	instead = () => undefined;
});
afterEach(() => {
	vi.restoreAllMocks();
});

/** The instance's answer, never given until the relay gives up on it. */
const hangs = (init?: RequestInit) =>
	new Promise<Response>((_done, failed) => {
		const signal = init?.signal;
		signal?.addEventListener('abort', () => failed(signal.reason), { once: true });
	});
const refusal = () => JSON.parse(read.at(-1) ?? '').code;

describe("#3571: a person's approval over the relay (phase 5, 7.2)", () => {
	it("runs a held command once on the handle's retry, and the server's token never reaches the page", async () => {
		await open(RELEASED);
		const bea = await shell();
		expect(bea.transport.protocolVersion).toBe('2026-07-28');
		const held = await bea.send({ id: 'n1' });
		expect(held.error?.code).toBe('APPROVAL_REQUIRED');
		const handle = tokenOf(held) as string;
		expect(handle).toMatch(APPROVAL_HANDLE);
		expect(ran).toEqual([]);

		expect(await bea.send({ id: 'n1' }, handle)).toMatchObject({
			success: true,
			data: { sent: 'n1' },
		});
		expect(ran).toEqual([{ id: 'n1' }]);
		const carried = JSON.parse(sent.at(-1)?.body ?? '').params._meta[APPROVAL_META_KEY];
		expect(carried).toMatch(/^afdap1\./);
		expect(read.join('\n')).not.toContain('afdap1');
		// The record says that an approval was carried, and holds neither the handle nor the token.
		expect(journal.map((each) => (each.input as { approved?: boolean }).approved)).toEqual([
			undefined,
			true,
		]);
		expect(JSON.stringify(journal)).not.toContain(handle);
		expect(JSON.stringify(journal)).not.toContain(carried);

		// Spent: nothing more is forwarded for it.
		const before = sent.length;
		await expect(bea.send({ id: 'n1' }, handle)).rejects.toThrow();
		expect(sent).toHaveLength(before);
		expect(ran).toHaveLength(1);
		expect(journal.at(-1)?.result).toMatchObject({ error: { code: 'REQUEST_INVALID' } });
	});

	it("keeps an approval while the account's ID can't be read, and runs the command once after (#5639)", async () => {
		let fail = false;
		await open(
			RELEASED,
			{},
			{
				async subscription() {
					if (fail) throw new Error('disk');
					return {};
				},
			}
		);
		const bea = await shell();
		const handle = tokenOf(await bea.send({ id: 'n1' })) as string;
		const before = sent.length;
		fail = true;
		await expect(bea.send({ id: 'n1' }, handle)).rejects.toThrow();
		expect(refusal()).toBe('MOUNT_ACCOUNT_UNAVAILABLE');
		expect(sent).toHaveLength(before);
		fail = false;
		expect(await bea.send({ id: 'n1' }, handle)).toMatchObject({ success: true });
		expect(ran).toEqual([{ id: 'n1' }]);
	});

	it("forwards nothing for another input, another person, an expired handle, or the server's own token", async () => {
		await open(RELEASED);
		const bea = await shell();
		const olu = await shell('usr_olu');
		const handleFor = async (id: string) => tokenOf(await bea.send({ id })) as string;
		const refused = async (attempt: () => Promise<unknown>) => {
			const before = sent.length;
			await expect(attempt()).rejects.toThrow();
			expect(sent).toHaveLength(before);
		};
		const other = await handleFor('n1');
		await refused(() => bea.send({ id: 'n2' }, other));
		const theirs = await handleFor('n1');
		await refused(() => olu.send({ id: 'n1' }, theirs));
		const late = await handleFor('n1');
		now += HOLD_MS;
		await refused(() => bea.send({ id: 'n1' }, late));
		await refused(() => bea.send({ id: 'n1' }, 'afdap1.forged.token'));
		await refused(() => bea.send({ id: 'n1', [APPROVAL_META_KEY]: 'x' }));
		expect(ran).toEqual([]);
	});

	it.each([
		['the entry does not say `approvals = "shell"`', { commands: RELEASED.commands }],
		['the command has no preview', { approvals: 'shell', commands: sendEntry() }],
		[
			'its preview names a command that is no read',
			{ approvals: 'shell', commands: sendEntry('work-send') },
		],
	])('gives no handle when %s', async (_why, extra) => {
		await open(extra);
		const bea = await shell();
		const held = await bea.send({ id: 'n1' });
		expect(held.error?.code).toBe('APPROVAL_REQUIRED');
		expect(tokenOf(held)).toBeUndefined();
		expect(read.join('\n')).not.toContain('afdap1');
	});

	it('hashes and sends one input, so a first-class `confirm` changes neither', async () => {
		await open(RELEASED);
		const bea = await shell();
		const direct = (input: Record<string, unknown>, approval?: string) =>
			bea.request('tools/call', {
				name: 'notes-send',
				arguments: input,
				_meta: { ...SCOPE, ...(approval ? { [APPROVAL_META_KEY]: approval } : {}) },
			});
		await direct({ id: 'n1', confirm: true });
		const handle = /"approvalToken":"([^"\\]+)"/.exec(read.at(-1) ?? '')?.[1] as string;
		expect(handle).toMatch(APPROVAL_HANDLE);
		expect(await bea.send({ id: 'n1' }, handle)).toMatchObject({ success: true });
		expect(ran).toEqual([{ id: 'n1' }]);
	});

	it('keeps the handle when a limit refuses the retry, and forgets every handle when the relay closes', async () => {
		await open(RELEASED, { relay_concurrency_per_person: 1 });
		const bea = await shell();
		const handle = tokenOf(await bea.send({ id: 'n1' })) as string;
		let free = () => {};
		const busy = new Promise<void>((done) => {
			free = done;
		});
		let reached = () => {};
		const inFlight = new Promise<void>((done) => {
			reached = done;
		});
		instead = (body, init) => {
			if (!body.includes('notes-get')) return undefined;
			reached();
			return busy.then(() => fetch(fixtureUrl, init));
		};
		const reading = bea.send({ id: 'n1' }, undefined, 'notes-get').catch(() => {});
		await inFlight;
		await expect(bea.send({ id: 'n1' }, handle)).rejects.toThrow();
		expect(refusal()).toBe('MOUNT_LIMIT');
		free();
		await reading;
		expect(await bea.send({ id: 'n1' }, handle)).toMatchObject({ success: true });

		const later = tokenOf(await bea.send({ id: 'n2' })) as string;
		await open(RELEASED);
		await expect((await shell()).send({ id: 'n2' }, later)).rejects.toThrow();
		expect(refusal()).toBe('REQUEST_INVALID');
		expect(ran).toEqual([{ id: 'n1' }]);
	});

	it("discovers again when the catalog lacks the read a command's preview names", async () => {
		await open(RELEASED);
		// As a catalog held from before the instance gained the read.
		const catalog = relay.catalogs.get('work');
		const commands = catalog?.commands as unknown as Array<{ name: string }>;
		commands.splice(
			commands.findIndex(({ name }) => name === 'work-get'),
			1
		);
		const bea = await shell();
		now += 60_000;
		expect(tokenOf(await bea.send({ id: 'n1' }))).toMatch(APPROVAL_HANDLE);
	});

	it('gives no handle to a page on the 2025 era, whose approval AFD takes from nobody', async () => {
		await open(RELEASED);
		const bea = await shell('usr_bea', 'legacy');
		const held = await bea.send({ id: 'n1' });
		expect(held.error?.code).toBe('APPROVAL_REQUIRED');
		expect(tokenOf(held)).toBeUndefined();
		expect(read.join('\n')).not.toContain('afdap1');
	});
});

describe('#3571: a mounted view over the relay (phase 5, 9.3)', () => {
	it.each(['auto', 'legacy'] as const)(
		'lists the `ui://` views and reads one, through the SDK (%s)',
		async (mode) => {
			await open({ views: true });
			const bea = await shell('usr_bea', mode);
			const listed = await bea.request('resources/list', {});
			expect(listed.error).toBeUndefined();
			expect((listed.result as { resources: unknown[] }).resources).toEqual([
				{ uri: VIEW, name: 'Board', mimeType: 'text/html;profile=mcp-app' },
			]);
			journal.length = 0;
			const view = await bea.request('resources/read', { uri: VIEW });
			expect(view.error).toBeUndefined();
			expect((view.result as { contents: unknown[] }).contents).toEqual([
				{ uri: VIEW, mimeType: 'text/html;profile=mcp-app', text: HTML },
			]);
			expect(sent.at(-1)?.headers.get('authorization')).toBe(`Bearer ${BEARER}`);
			expect(journal).toHaveLength(1);
			expect(journal[0]?.input).toEqual({ instance: 'work', command: 'resources/read' });
		}
	);

	it('refuses a resource that is no `ui://` view, and one the instance does not list, before forwarding a read', async () => {
		await open({ views: true });
		const bea = await shell();
		sent.length = 0;
		for (const uri of ['notes://private', 'ui://notes/none'])
			await expect(bea.request('resources/read', { uri })).rejects.toThrow();
		expect(sent.filter(({ body }) => body.includes('resources/read'))).toEqual([]);
		// An image's read is not carried here (#4859), and a view the instance does not list is not one.
		expect(
			journal.map((each) => (each.result as { error?: { code: string } }).error?.code)
		).toEqual(['MOUNT_COMMAND_NOT_EXPOSED', 'MOUNT_COMMAND_NOT_EXPOSED']);
	});

	it('#4859: forwards `resources/templates/list`, passing back only templates the kernel counts', async () => {
		await open({ views: true });
		const bea = await shell();
		instead = (body) =>
			body.includes('resources/templates/list')
				? Promise.resolve(
						Response.json({
							jsonrpc: '2.0',
							id: JSON.parse(body).id,
							result: {
								nextCursor: 'more',
								resourceTemplates: [
									{
										uriTemplate: 'notes://images/{id}',
										name: 'Image',
										mimeType: 'image/png',
										_meta: { x: 1 },
									},
									{ uriTemplate: 'notes://images/{id}', name: 'again' },
									{ uriTemplate: 'ui://notes/{id}', name: 'view' },
									{ uriTemplate: 'notes://raw/{+path}', name: 'reserved' },
									{ uriTemplate: 7 },
								],
							},
						})
					)
				: undefined;
		const listed = await bea.request('resources/templates/list', {});
		expect(listed.error).toBeUndefined();
		expect((listed.result as { resourceTemplates: unknown[] }).resourceTemplates).toEqual([
			{ uriTemplate: 'notes://images/{id}', name: 'Image', mimeType: 'image/png' },
		]);
		expect(sent.at(-1)?.body).toContain('"method":"resources/templates/list"');
	});

	it('#4859: refuses an image’s read without forwarding it, suggesting the desktop or a local relay', async () => {
		await open({ views: true });
		const bea = await shell();
		sent.length = 0;
		await expect(bea.request('resources/read', { uri: 'notes://images/a' })).rejects.toThrow();
		const refused = JSON.parse(read.at(-1) ?? '');
		expect(refused).toMatchObject({
			code: 'MOUNT_COMMAND_NOT_EXPOSED',
			suggestion: 'Open this app on the desktop or through a local relay to see its images',
		});
		expect(sent.filter(({ body }) => body.includes('resources/read'))).toEqual([]);
	});

	it('refuses all three methods for an instance whose entry does not say `views = true`', async () => {
		await open();
		const bea = await shell();
		sent.length = 0;
		await expect(bea.request('resources/list', {})).rejects.toThrow();
		await expect(bea.request('resources/read', { uri: VIEW })).rejects.toThrow();
		await expect(bea.request('resources/templates/list', {})).rejects.toThrow();
		expect(sent).toEqual([]);
		expect(read.slice(-3).map((text) => JSON.parse(text).code)).toEqual([
			'MOUNT_METHOD_REFUSED',
			'MOUNT_METHOD_REFUSED',
			'MOUNT_METHOD_REFUSED',
		]);
	});

	it('keeps the views it holds when one `resources/list` of a later discovery fails', async () => {
		await open({ views: true });
		expect(relay.catalogs.get('work')?.views).toHaveLength(1);
		now += 60_000;
		let failed = 0;
		instead = (body) => {
			if (!body.includes('resources/list')) return undefined;
			failed += 1;
			return Promise.resolve(new Response(null, { status: 503 }));
		};
		await relay.catalogs.rediscover('work');
		expect(failed).toBeGreaterThan(0);
		expect(relay.catalogs.get('work')?.views).toHaveLength(1);
	});

	it('reads nothing of an instance disabled while its views were discovered again', async () => {
		await open({ views: true });
		const bea = await shell();
		(relay.catalogs.get('work')?.views as unknown[]).length = 0;
		now += 60_000;
		instead = (body) => {
			if (body.includes('resources/list')) listed = false;
			return undefined;
		};
		await expect(bea.request('resources/read', { uri: VIEW })).rejects.toThrow();
		expect(listed).toBe(false);
		expect(refusal()).toBe('INSTANCE_UNKNOWN');
		expect(sent.filter(({ body }) => body.includes('resources/read'))).toEqual([]);
	});

	it('counts the discovery within the deadline of a read, and forwards nothing past it', async () => {
		await open({ views: true }, { relay_timeout_ms: 300 });
		const bea = await shell();
		now += 60_000;
		instead = (_body, init) => hangs(init);
		await expect(bea.request('resources/read', { uri: 'ui://notes/none' })).rejects.toThrow();
		expect(refusal()).toBe('MOUNT_TIMEOUT');
		expect(sent.filter(({ body }) => body.includes('resources/read'))).toEqual([]);
	});

	it('forwards no read whose deadline passed while the records were read again', async () => {
		await open({ views: true }, { relay_timeout_ms: 200 });
		const bea = await shell();
		(relay.catalogs.get('work')?.views as unknown[]).length = 0;
		now += 60_000;
		instead = (body) => {
			if (body.includes('resources/list')) slow = 400;
			return undefined;
		};
		await expect(bea.request('resources/read', { uri: VIEW })).rejects.toThrow();
		expect(refusal()).toBe('MOUNT_TIMEOUT');
		expect(sent.filter(({ body }) => body.includes('resources/read'))).toEqual([]);
	});

	it("ends a view's read at the kernel's ten seconds, not the relay's own longer deadline", async () => {
		await open({ views: true });
		const bea = await shell();
		instead = (body, init) => (body.includes('resources/read') ? hangs(init) : undefined);
		const real = globalThis.setTimeout;
		// Ten seconds pass at once; the relay's own deadline does not.
		vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms = 0) =>
			real(
				run,
				ms > MOUNTED_VIEW_LIMITS.ms - 1_000 && ms <= MOUNTED_VIEW_LIMITS.ms ? 20 : ms
			)) as typeof setTimeout);
		await expect(bea.request('resources/read', { uri: VIEW })).rejects.toThrow();
		expect(refusal()).toBe('MOUNT_TIMEOUT');
	});

	it('suggests a listed resource for a view the instance does not list', async () => {
		await open({ views: true });
		const bea = await shell();
		await expect(bea.request('resources/read', { uri: 'ui://notes/none' })).rejects.toThrow();
		expect(JSON.parse(read.at(-1) ?? '').suggestion).toContain('ui://');
	});
});
