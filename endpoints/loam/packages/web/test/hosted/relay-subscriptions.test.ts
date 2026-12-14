/**
 * #5068 Step 2b on the hosted development profile, with the built shell in Chromium and real local
 * AFD MCP fixtures: live `mount-notified` resource subscriptions through `loam-host`'s hosted relay,
 * per-person/per-scope isolation, method allow-list (`views = true`, no legacy `resources/subscribe`),
 * stream caps & 64 KiB per-event limits, survival past `relay_timeout_ms`, and immediate teardown on
 * project revocation (`project-update`) and sign-out (`/api/auth/sign-out`).
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import {
	createServer,
	type IncomingHttpHeaders,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { success } from '@lushly-dev/afd-core';
import {
	createMcpHandler,
	defineCommand,
	MCP_APP_MIME_TYPE,
	type McpHandler,
} from '@lushly-dev/afd-server';
import {
	type DevHost,
	scanSecrets,
	startDevHost,
	trustingFetch,
} from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser, BrowserContext, Frame, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	openShell,
	type ShellPage,
	surfacesIdle,
} from '../browser/harness';
import { untilInstance } from '../mounted/support';
import {
	codeOf,
	cookieOf,
	fixtureEntry,
	modern,
	type Result,
	relayAs,
	rpc,
	scoped,
	WORKSPACE,
} from './relay-support';
import { hosted } from './support';

const PASSWORD = 'correct horse battery staple';
const TOKEN = 'hosted-sub-bearer-0123456789abcdef';
const OWNER = 'olu@acme.example';
const MEMBER = 'bea@acme.example';
const BOARD_URI = 'ui://board/main';
const RELAY_TIMEOUT_MS = 2_000;

interface LoggedRequest {
	method: string;
	headers: IncomingHttpHeaders;
	body: string;
}

type ScriptedAnswer = (
	req: LoggedRequest,
	res: ServerResponse
) => boolean | Promise<boolean> | undefined;

interface SubscribedViewFixture {
	readonly url: string;
	readonly log: LoggedRequest[];
	answer: ScriptedAnswer | undefined;
	externalAddItem(label: string, uri: string): void;
	activeSubscriptions(): number;
	close(): Promise<void>;
}

function viewHtml(): string {
	return `<!doctype html>
<html lang="en">
	<head><meta charset="utf-8" /><title>Hosted board</title></head>
	<body>
		<main><h1 id="items">initial</h1></main>
		<script>
			const waiting = new Map();
			let next = 1;
			window.heard = [];
			window.rpc = (method, params) => new Promise((resolve) => {
				const id = next++;
				waiting.set(id, resolve);
				parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
			});
			addEventListener('message', (event) => {
				const message = event.data;
				if (event.source !== parent) return;
				if (waiting.has(message?.id)) {
					waiting.get(message.id)(message);
					waiting.delete(message.id);
					return;
				}
				if (
					message?.method === 'ui/notifications/host-context-changed' &&
					message.params?.['dev.loam/eventsChanged']?.kinds?.includes('mount-notified')
				) {
					window.heard.push(message);
					void window.rpc('tools/call', { name: 'board-items-list', arguments: {} }).then((answer) => {
						const list = answer.result?.structuredContent?.data?.items ?? [];
						const el = document.getElementById('items');
						if (el) el.textContent = list.join(',');
					});
				}
			});
			window.rpc('ui/initialize', {
				protocolVersion: '2026-01-26',
				appInfo: { name: 'hosted-board', version: '0.1.0' },
				appCapabilities: {},
			}).then(() => {
				parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
				window.ready = true;
			});
		</script>
	</body>
</html>`;
}

async function readBody(incoming: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of incoming) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString('utf8');
}

async function startSubscribedViewFixture(): Promise<SubscribedViewFixture> {
	const log: LoggedRequest[] = [];
	const items: string[] = [];
	let openListenStreams = 0;
	let answer: ScriptedAnswer | undefined;
	const handler: McpHandler = createMcpHandler({
		name: 'hosted-board-fixture',
		version: '0.1.0',
		host: '127.0.0.1',
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['board-items-list'],
		commands: [
			defineCommand({
				name: 'board-items-list',
				description: 'List current board items',
				mutation: false,
				expose: { mcp: true, palette: true, agent: true },
				input: z.object({}),
				handler: async () => success({ items: [...items] }),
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
			list: () => [{ uri: BOARD_URI, name: 'Board', mimeType: MCP_APP_MIME_TYPE }],
			read: (uri) =>
				uri === BOARD_URI ? { content: viewHtml(), mimeType: MCP_APP_MIME_TYPE } : undefined,
		},
		resourceSubscriptions: {
			enabled: true,
			canSubscribe(uri, caller) {
				const scope = caller.contextFields?.scope as
					| { workspace?: string; project?: string }
					| undefined;
				if (uri === 'board://state/workspace') return scope?.workspace === WORKSPACE;
				const match = /^board:\/\/state\/project\/([a-z0-9_-]+)$/.exec(uri);
				if (match) return scope?.project !== undefined && scope.project === match[1];
				return false;
			},
		},
	});

	const server: Server = createServer((incoming, outgoing) => {
		void (async () => {
			const body = await readBody(incoming);
			const logged: LoggedRequest = {
				method: incoming.method ?? 'GET',
				headers: incoming.headers,
				body,
			};
			log.push(logged);
			if (await answer?.(logged, outgoing)) return;
			if (body.includes('"subscriptions/listen"')) {
				openListenStreams++;
				outgoing.once('close', () => {
					openListenStreams = Math.max(0, openListenStreams - 1);
				});
			}
			await handler(incoming, outgoing, body);
		})().catch(() => {
			if (!outgoing.headersSent) outgoing.writeHead(500).end();
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		log,
		get answer() {
			return answer;
		},
		set answer(next) {
			answer = next;
		},
		externalAddItem(label: string, uri: string) {
			items.push(label);
			handler.notifyResourceUpdated?.(uri);
		},
		activeSubscriptions: () => openListenStreams,
		async close() {
			handler.dispose();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

async function openHostedStream(
	host: DevHost,
	context: BrowserContext,
	instance: string,
	body: unknown
) {
	const controller = new AbortController();
	const response = await trustingFetch(readFileSync(host.certificate))(
		`${host.root}mounts/${instance}/mcp`,
		{
			method: 'POST',
			body: JSON.stringify(body),
			headers: {
				origin: host.origin,
				'content-type': 'application/json',
				accept: 'text/event-stream, application/json',
				cookie: await cookieOf(host, context),
			},
			signal: controller.signal,
		}
	);
	const events: Array<Record<string, unknown>> = [];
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
		events,
		done,
		abort: () => controller.abort(),
	};
}

const listenRpc = (
	uris: readonly string[],
	options: { id?: number | string; project?: string } = {}
) =>
	rpc(
		'subscriptions/listen',
		{
			notifications: { resourceSubscriptions: [...uris] },
			_meta: {
				...modern,
				...(options.project
					? scoped(options.project)
					: { 'dev.loam/scope': { workspace: WORKSPACE } }),
			},
		},
		options.id ?? 1
	);

async function innerViewFrame(page: Page): Promise<Frame> {
	const element = page.locator('loam-main loam-view-frame[data-mounted-ui] iframe');
	await element.waitFor({ timeout: 15_000 });
	let inner: Frame | undefined;
	await expect
		.poll(
			async () => {
				const outer = await (await element.elementHandle())?.contentFrame();
				inner = outer?.childFrames()[0];
				return inner
					? await inner.evaluate(() => Boolean((window as { ready?: boolean }).ready))
					: false;
			},
			{ timeout: 15_000 }
		)
		.toBe(true);
	return inner as Frame;
}

const askFrame = (frame: Frame, method: string, params: unknown) =>
	frame.evaluate(
		({ method, params }) =>
			(
				window as unknown as {
					rpc(
						method: string,
						params: unknown
					): Promise<{ result?: unknown; error?: { code: number; data?: { code?: string } } }>;
				}
			).rpc(method, params),
		{ method, params }
	);

let directory: string;
let fixture: SubscribedViewFixture;
let host: DevHost;
let browser: Browser;
let ownerShell: ShellPage;
let memberShell: ShellPage;
let atlasId = '';
let vaultId = '';
let ownerId = '';
let memberId = '';

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-hosted-subs-'));
	fixture = await startSubscribedViewFixture();
	host = await startDevHost({
		config: hostedProviderDeployment(
			['passkey', 'password'],
			['[sandbox]', 'origin = "https://sandbox.example"'].join('\n'),
			await fixtureEntry(directory, 'board', fixture.url, TOKEN, [
				'audience = "team"',
				'views = true',
			]),
			await fixtureEntry(directory, 'plain', fixture.url, TOKEN, ['audience = "team"'])
		),
		basePath: '/loam/',
		organization: { slug: WORKSPACE, name: 'Acme' },
		people: [
			{
				email: OWNER,
				name: 'Olu',
				role: 'owner',
				methods: ['password'],
				password: PASSWORD,
			},
			{
				email: MEMBER,
				name: 'Bea',
				role: 'member',
				methods: ['password'],
				password: PASSWORD,
			},
		],
		limits: { relay_timeout_ms: RELAY_TIMEOUT_MS },
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);

	const openSignedIn = async (email: string) => {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
		const shell = await openShell(browser, host.root, {}, context);
		const signedIn = (await kernelCall(shell.page, 'auth-sign-in', {
			method: 'credentials',
			email,
			password: PASSWORD,
		})) as Result;
		expect(signedIn.success, JSON.stringify(signedIn.error)).toBe(true);
		await kernelCall(shell.page, 'app-instance-refresh', { instance: 'board' });
		await untilInstance(shell.page, 'board', 'ready');
		return shell;
	};

	ownerShell = await openSignedIn(OWNER);
	memberShell = await openSignedIn(MEMBER);

	ownerId = (
		host.db().auth.prepare('SELECT id FROM user WHERE email = ?').get(OWNER) as { id: string }
	).id;
	memberId = (
		host.db().auth.prepare('SELECT id FROM user WHERE email = ?').get(MEMBER) as { id: string }
	).id;

	const atlas = (await kernelCall(ownerShell.page, 'project-create', {
		name: 'Atlas',
	})) as Result<{ id: string }>;
	expect(atlas.success, JSON.stringify(atlas.error)).toBe(true);
	atlasId = atlas.data?.id as string;

	const vault = (await kernelCall(ownerShell.page, 'project-create', {
		name: 'Vault',
		access: { mode: 'restricted', members: [ownerId] },
	})) as Result<{ id: string }>;
	expect(vault.success, JSON.stringify(vault.error)).toBe(true);
	vaultId = vault.data?.id as string;
}, 240_000);

afterAll(async () => {
	await ownerShell?.context.close();
	await memberShell?.context.close();
	await browser?.close();
	await host?.close();
	await fixture?.close();
	if (directory) await rm(directory, { recursive: true, force: true });
});

describe('#5068 Step 2b: hosted relay subscriptions/listen E2E', () => {
	it('delivers live mount-notified wakeups to an open hosted view without reload, isolates scopes, and tears down on slot close', async () => {
		const opened = (await kernelCall(ownerShell.page, 'shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'board',
				uri: BOARD_URI,
				scope: { workspace: WORKSPACE, project: atlasId },
			},
		})) as Result;
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		const inner = await innerViewFrame(ownerShell.page);

		// Subscribe to Atlas state URI inside the hosted sandboxed iframe.
		const sub = await askFrame(inner, 'resources/subscribe', {
			uri: `board://state/project/${atlasId}`,
		});
		expect(sub.result).toEqual({});
		await expect.poll(() => fixture.activeSubscriptions()).toBe(1);

		// Cross-project URI (Vault) and skill:// URI are both refused cleanly.
		const cross = await askFrame(inner, 'resources/subscribe', {
			uri: `board://state/project/${vaultId}`,
		});
		expect(cross.error?.data?.code).toBe('VIEW_CALL_REFUSED');
		const skill = await askFrame(inner, 'resources/subscribe', {
			uri: 'SKILL://board/SKILL.md',
		});
		expect(skill.error?.data?.code).toBe('VIEW_CALL_REFUSED');

		// External mutation on Vault does NOT wake Atlas's open view.
		fixture.externalAddItem('vault-only', `board://state/project/${vaultId}`);
		await new Promise((resolve) => setTimeout(resolve, 150));
		expect(await inner.locator('#items').textContent()).toBe('initial');

		// External mutation on Atlas wakes the hosted view with mount-notified and re-reads items without reload.
		fixture.externalAddItem('atlas-live', `board://state/project/${atlasId}`);
		await expect
			.poll(() => inner.locator('#items').textContent(), { timeout: 10_000 })
			.toContain('atlas-live');
		expect(await inner.evaluate(() => (window as unknown as { heard: unknown[] }).heard)).toEqual([
			{
				jsonrpc: '2.0',
				method: 'ui/notifications/host-context-changed',
				params: { 'dev.loam/eventsChanged': { kinds: ['mount-notified'] } },
			},
		]);

		// Closing the slot tears down the hosted relay + upstream SSE stream immediately.
		await kernelCall(ownerShell.page, 'section-open', { section: 'inbox' });
		await surfacesIdle(ownerShell.page);
		await expect.poll(() => fixture.activeSubscriptions()).toBe(0);
		expect(ownerShell.errors).toEqual([]);
	});

	it('enforces views allow-list, scope isolation, survival past relay_timeout_ms, per-session stream cap, and 64 KiB + dev.loam/* guards', async () => {
		const before = fixture.log.length;
		// views = false refuses subscriptions/listen with zero upstream requests.
		const noViews = await relayAs(
			host,
			memberShell.context,
			'plain',
			listenRpc(['board://state/workspace'])
		);
		expect(codeOf(noViews)).toEqual({ status: 400, code: 'MOUNT_METHOD_REFUSED', marked: '1' });

		// Legacy resources/subscribe refused even when views = true.
		const legacy = await relayAs(
			host,
			memberShell.context,
			'board',
			rpc('resources/subscribe', { uri: 'board://state/workspace' })
		);
		expect(codeOf(legacy)).toEqual({ status: 400, code: 'MOUNT_METHOD_REFUSED', marked: '1' });

		// Member Bea cannot subscribe to restricted Vault (zero upstream requests).
		const foreign = await relayAs(
			host,
			memberShell.context,
			'board',
			listenRpc([`board://state/project/${vaultId}`], { project: vaultId })
		);
		expect(codeOf(foreign)).toEqual({ status: 403, code: 'PROJECT_NOT_FOUND', marked: '1' });
		expect(fixture.log.slice(before)).toEqual([]);

		// Stream survives past relay_timeout_ms (2000 ms) while delivering updates after the RPC timeout.
		const longStream = await openHostedStream(
			host,
			memberShell.context,
			'board',
			listenRpc([`board://state/project/${atlasId}`], { id: 'long-1', project: atlasId })
		);
		expect(longStream.status).toBe(200);
		await expect.poll(() => longStream.events.length).toBe(1);
		await new Promise((resolve) => setTimeout(resolve, RELAY_TIMEOUT_MS + 400));
		fixture.externalAddItem('after-rpc-timeout', `board://state/project/${atlasId}`);
		await expect.poll(() => longStream.events.length).toBe(2);
		expect(longStream.events[1]).toEqual({
			jsonrpc: '2.0',
			method: 'notifications/resources/updated',
			params: {
				uri: `board://state/project/${atlasId}`,
				_meta: { 'io.modelcontextprotocol/subscriptionId': 'long-1' },
			},
		});

		// Per-session stream cap (8): 7 more streams succeed (total 8), 9th fails 429 MOUNT_LIMIT with zero upstream calls.
		const extras = await Promise.all(
			Array.from({ length: 7 }, (_, i) =>
				openHostedStream(
					host,
					memberShell.context,
					'board',
					listenRpc([`board://state/project/${atlasId}`], { id: `cap-${i}`, project: atlasId })
				)
			)
		);
		for (const s of extras) {
			expect(s.status).toBe(200);
			await expect.poll(() => s.events.length).toBe(1);
		}
		const beforeCap = fixture.log.length;
		const ninth = await relayAs(
			host,
			memberShell.context,
			'board',
			listenRpc([`board://state/project/${atlasId}`], { id: 'cap-9', project: atlasId })
		);
		expect(codeOf(ninth)).toEqual({ status: 429, code: 'MOUNT_LIMIT', marked: '1' });
		expect(ninth.headers['retry-after']).toBe('1');
		expect(fixture.log.slice(beforeCap)).toEqual([]);

		longStream.abort();
		for (const s of extras) s.abort();
		await Promise.all([longStream.done, ...extras.map((s) => s.done)]);
		await expect.poll(() => fixture.activeSubscriptions()).toBe(0);

		// Adversarial upstream: spoofed dev.loam/* dropped, unacknowledged URI dropped, >64 KiB event cuts stream.
		let releaseHuge = () => {};
		const waitHuge = new Promise<void>((done) => {
			releaseHuge = done;
		});
		fixture.answer = (req, res) => {
			if (!req.body.includes('"subscriptions/listen"')) return false;
			const parsed = JSON.parse(req.body) as { id: string | number };
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			res.flushHeaders?.();
			const send = (msg: unknown) => res.write(`data: ${JSON.stringify(msg)}\n\n`);
			send({
				jsonrpc: '2.0',
				method: 'notifications/subscriptions/acknowledged',
				params: {
					notifications: { resourceSubscriptions: [`board://state/project/${atlasId}`] },
					_meta: { 'io.modelcontextprotocol/subscriptionId': parsed.id },
				},
			});
			void waitHuge.then(() => {
				send({
					jsonrpc: '2.0',
					method: 'dev.loam/eventsChanged',
					params: { kinds: ['mount-notified'] },
				});
				send({
					jsonrpc: '2.0',
					method: 'notifications/resources/updated',
					params: {
						uri: `board://state/project/${vaultId}`,
						_meta: { 'io.modelcontextprotocol/subscriptionId': parsed.id },
					},
				});
				res.write(`data: {"huge":"${'z'.repeat(65 * 1024)}"}\n\n`);
				res.end();
			});
			return true;
		};
		try {
			const hostile = await openHostedStream(
				host,
				memberShell.context,
				'board',
				listenRpc([`board://state/project/${atlasId}`], { id: 'hostile-1', project: atlasId })
			);
			await expect.poll(() => hostile.events.length).toBe(1);
			releaseHuge();
			await hostile.done;
			expect(hostile.events).toHaveLength(1);
			expect(hostile.events[0]).toMatchObject({
				method: 'notifications/subscriptions/acknowledged',
			});
		} finally {
			fixture.answer = undefined;
		}
	});

	it('closes active relayed streams immediately on project revocation and sign-out with zero secret leakage', async () => {
		// Grant Bea temporary access to restricted Vault, open stream, then revoke via project-update.
		const granted = (await kernelCall(ownerShell.page, 'project-update', {
			project: vaultId,
			access: { mode: 'restricted', members: [ownerId, memberId] },
		})) as Result;
		expect(granted.success, JSON.stringify(granted.error)).toBe(true);

		const vaultStream = await openHostedStream(
			host,
			memberShell.context,
			'board',
			listenRpc([`board://state/project/${vaultId}`], { id: 'rev-proj', project: vaultId })
		);
		expect(vaultStream.status).toBe(200);
		await expect.poll(() => vaultStream.events.length).toBe(1);
		await expect.poll(() => fixture.activeSubscriptions()).toBe(1);

		const revoked = (await kernelCall(ownerShell.page, 'project-update', {
			project: vaultId,
			access: { mode: 'restricted', members: [ownerId] },
		})) as Result;
		expect(revoked.success, JSON.stringify(revoked.error)).toBe(true);

		// Stream closes immediately with graceful SubscriptionsListenResult and upstream closes too.
		expect(await vaultStream.done).toEqual({ cut: false });
		expect(vaultStream.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'rev-proj',
			result: { resultType: 'complete' },
		});
		await expect.poll(() => fixture.activeSubscriptions()).toBe(0);

		// Open another stream as Bea in Atlas, then sign Bea out via /api/auth/sign-out.
		const signOutStream = await openHostedStream(
			host,
			memberShell.context,
			'board',
			listenRpc([`board://state/project/${atlasId}`], { id: 'rev-signout', project: atlasId })
		);
		expect(signOutStream.status).toBe(200);
		await expect.poll(() => signOutStream.events.length).toBe(1);
		await expect.poll(() => fixture.activeSubscriptions()).toBe(1);

		const cookie = await cookieOf(host, memberShell.context);
		const memberCookieSecrets = new Set<string>();
		for (const { value } of await memberShell.context.cookies(host.origin)) {
			const decoded = (() => {
				try {
					return decodeURIComponent(value);
				} catch {
					return value;
				}
			})();
			for (const candidate of [value, decoded, decoded.split('.')[0] ?? '']) {
				if (candidate.length >= 12) memberCookieSecrets.add(candidate);
			}
		}
		expect(memberCookieSecrets.size).toBeGreaterThan(0);
		const signOutRes = await hosted(host, '/loam/api/auth/sign-out', {
			method: 'POST',
			headers: { origin: host.origin, 'content-type': 'application/json', cookie },
			body: '{}',
		});
		expect(signOutRes.status).toBe(200);

		expect(await signOutStream.done).toEqual({ cut: false });
		expect(signOutStream.events.at(-1)).toMatchObject({
			jsonrpc: '2.0',
			id: 'rev-signout',
			result: { resultType: 'complete' },
		});
		await expect.poll(() => fixture.activeSubscriptions()).toBe(0);

		// Confirm zero bearer/password leaks via scanSecrets (host + pages) and zero raw, decoded,
		// or bare-token session-cookie leaks in upstream requests, relay journal, or host logs.
		const scan = await scanSecrets(host, [ownerShell.page, memberShell.page], [TOKEN, PASSWORD]);
		expect(scan.found).toEqual([]);
		const upstreamDump = JSON.stringify(fixture.log);
		const journalDump = readFileSync(join(host.data, 'journal.jsonl'), 'utf8');
		const hostLogsDump = host.logs();
		for (const secret of [TOKEN, ...memberCookieSecrets]) {
			expect(journalDump).not.toContain(secret);
			expect(hostLogsDump).not.toContain(secret);
			if (secret !== TOKEN) {
				expect(upstreamDump).not.toContain(secret);
			}
		}
	});
});
