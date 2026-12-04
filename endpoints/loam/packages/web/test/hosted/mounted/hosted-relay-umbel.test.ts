/**
 * P6-M1 (phase 6 specification, section 19, "Mounted" place):
 * Phase 1's E3 (with E9 replay with Umbel stopped) and E4 (two Umbel workspaces, wrong bearer, outage and recovery,
 * prefix/shell-domain and stdio refusals, URL/bearer/cookie secret scan) and phase 2's E6 (pinned space, unlisted and
 * restricted project refusals with zero forwarded requests, scope-less discovery, first-class and lazy `afd-call`
 * scope delivery) against stock `umbel` instances through `startDevHost`'s real hosted relay.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JournalEntry } from '@lushly-dev/afd-core';
import { type DevHost, scanSecrets, startDevHost } from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import {
	createFixedEnvironment,
	createFixturePorts,
	replayKernel,
} from '@lushly-dev/loam-kernel/testing';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	agentCall,
	hostedProviderDeployment,
	journal,
	kernelCall,
	launchForDevHost,
	loam,
	openApp,
	openShell,
	packApp,
	type ShellPage,
	settle,
	surfacesIdle,
} from '../../browser/harness';
import { type ScopeServer, startScopeServer } from '../../mounted/scope-server';
import { instanceEntry, packUmbel, runFromConsole, untilInstance } from '../../mounted/support';
import { createUmbelWorkspace, startUmbel, type UmbelInstance } from '../../mounted/umbel-fixture';
import { runLoamHost } from '../production/support';

const WORKSPACE = 'acme';
const PASSWORD = 'correct horse battery staple';
const OWNER = 'olu@acme.example';
const MEMBER = 'bea@acme.example';

interface CountingProxy {
	readonly url: string;
	readonly requests: Array<{ method: string; body: string }>;
	close(): Promise<void>;
}

/** Transparent HTTP pass-through proxy that records every upstream request method and body for E6 assertions. */
async function startCountingProxy(targetUrl: string): Promise<CountingProxy> {
	const target = new URL(targetUrl);
	const requests: Array<{ method: string; body: string }> = [];
	const server: Server = createHttpServer((incoming, outgoing) => {
		const chunks: Buffer[] = [];
		incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
		incoming.on('end', () => {
			const rawBody = Buffer.concat(chunks);
			requests.push({ method: incoming.method ?? 'GET', body: rawBody.toString('utf8') });
			const upstream = httpRequest(
				{
					hostname: target.hostname,
					port: Number(target.port),
					path: target.pathname + target.search,
					method: incoming.method,
					headers: { ...incoming.headers, host: target.host },
				},
				(res) => {
					outgoing.writeHead(res.statusCode ?? 502, res.headers);
					res.pipe(outgoing);
				}
			);
			upstream.on('error', () => {
				if (!outgoing.headersSent) outgoing.writeHead(502);
				outgoing.end();
			});
			upstream.end(rawBody);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}${target.pathname}`,
		requests,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}

let directory: string;
let work: UmbelInstance;
let workProxy: CountingProxy;
let home: UmbelInstance;
let scopeSrv: ScopeServer;
let probeProxy: CountingProxy;
let umbelPackage: string;
let helloPackage: string;
let wrongTokenFile: string;
let host: DevHost;
let browser: Browser;
const opened: ShellPage[] = [];

const commandRow = (page: Page, name: string) =>
	page.locator(`loam-console violet-option[value="${name}"]`);

const notNetwork = (errors: string[]) =>
	errors.filter((error) => !error.startsWith('Failed to load resource'));

async function signIn(
	email: string,
	refresh: readonly string[] = ['hello', 'work', 'home', 'probe', 'badtoken']
): Promise<ShellPage> {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	// Authenticate the context in Chromium (honoring `host.spki`) before opening the shell so stage-A boots signed in
	// via `session-settle { reason: 'provider' }`, letting `replayKernel` replay from `seq 1` offline with zero differences.
	const pre = await context.newPage();
	await pre.goto(`${host.root}api/health`, { waitUntil: 'load' });
	const authStatus = await pre.evaluate(
		async ({ url, email, password }) => {
			const res = await fetch(url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				credentials: 'include',
				body: JSON.stringify({ email, password }),
			});
			return { ok: res.ok, status: res.status, text: await res.text() };
		},
		{ url: `${host.root}api/auth/sign-in/email`, email, password: PASSWORD }
	);
	expect(authStatus.ok, `${authStatus.status}: ${authStatus.text}`).toBe(true);
	await pre.close();
	const shell = await openShell(browser, host.root, {}, context);
	opened.push(shell);
	await shell.page.waitForFunction(
		() => (document.querySelector('loam-shell') as unknown as { account: string }).account !== ''
	);
	for (const instance of refresh) {
		await kernelCall(shell.page, 'app-instance-refresh', { instance }).catch(() => {});
	}
	return shell;
}

interface CallAnswer {
	success: boolean;
	data?: Record<string, unknown>;
	error?: { code?: string; message?: string; suggestion?: string };
	metadata?: Record<string, unknown>;
}

function callIn(
	page: Page,
	name: string,
	input: unknown,
	project: string | undefined,
	agent = false
): Promise<CallAnswer> {
	return page.evaluate(
		async ({ name, input, scope, agent }) => {
			const { kernel } = document.querySelector('loam-shell') as unknown as {
				kernel: {
					call(name: string, input: unknown, options: unknown): Promise<unknown>;
					agent: { call(name: string, input: unknown, options: unknown): Promise<unknown> };
				};
			};
			return (agent ? kernel.agent : kernel).call(name, input, { scope }) as Promise<never>;
		},
		{
			name,
			input,
			scope: project === undefined ? { workspace: WORKSPACE } : { workspace: WORKSPACE, project },
			agent,
		}
	);
}

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-p6-m1-'));
	const workDir = join(directory, 'work');
	const homeDir = join(directory, 'home');
	await createUmbelWorkspace(workDir);
	await createUmbelWorkspace(homeDir);
	work = await startUmbel(workDir);
	workProxy = await startCountingProxy(work.url);
	home = await startUmbel(homeDir);
	scopeSrv = await startScopeServer();
	probeProxy = await startCountingProxy(scopeSrv.url);
	umbelPackage = await packUmbel();
	helloPackage = await packApp('hello', 'mounted');
	wrongTokenFile = join(directory, 'wrong.token');
	await writeFile(wrongTokenFile, 'not-the-real-umbel-token\n', { mode: 0o600 });

	const workTable = [
		'[apps.work]',
		'app = "umbel"',
		`package = ${JSON.stringify(umbelPackage)}`,
		'transport = "http"',
		'prefix = "work"',
		`url = ${JSON.stringify(workProxy.url)}`,
		`bearer_file = ${JSON.stringify(work.tokenFile)}`,
		'audience = "team"',
		'projects = ["atlas", "vault"]',
		'space = { atlas = "main" }',
	].join('\n');

	// Expose `home-event-ack` explicitly on `home` (while `work-event-ack` stays hidden on `work`) to prove both
	// negative and positive E3 mutation-exposure paths through the hosted relay.
	const homeTable = `${instanceEntry('home', 'umbel', umbelPackage, home, {
		prefix: 'home',
		audience: 'person',
	})}\n[apps.home.commands."home-event-ack"]\nexpose = { palette = true }`;

	const badTokenTable = instanceEntry(
		'badtoken',
		'umbel',
		umbelPackage,
		{ url: home.url, tokenFile: wrongTokenFile },
		{ prefix: 'badtoken', audience: 'person' }
	);

	const probeTable = [
		'[apps.probe]',
		'app = "umbel"',
		`package = ${JSON.stringify(umbelPackage)}`,
		'transport = "http"',
		'prefix = "probe"',
		`url = ${JSON.stringify(probeProxy.url)}`,
		'audience = "person"',
	].join('\n');

	const helloTable = instanceEntry('hello', 'hello', helloPackage, work, { audience: 'person' });

	host = await startDevHost({
		config: hostedProviderDeployment(
			['passkey', 'password'],
			helloTable,
			workTable,
			homeTable,
			badTokenTable,
			probeTable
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
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
}, 180_000);

afterAll(async () => {
	await Promise.all(opened.splice(0).map((p) => p.context.close()));
	await browser?.close();
	await host?.close();
	await probeProxy?.close();
	await scopeSrv?.close();
	await workProxy?.close();
	await work?.stop();
	await home?.stop();
	if (directory) await rm(directory, { recursive: true, force: true });
});

describe('P6-M1: E3, E4 and E6 scenarios against stock umbel instances through the hosted relay', () => {
	const projectIds = { atlas: '', beacon: '', vault: '' };
	let ownerEntries: JournalEntry[] = [];

	it('P6-M1: E3: hello mounted and stock Umbel in the console through the hosted relay, with hidden mutations refused', async () => {
		const owner = await signIn(OWNER, ['hello', 'home', 'probe']);
		const { page, errors, violations } = owner;

		// Create Atlas, Beacon, and restricted Vault (owner-only) via the hosted trust-record transport.
		const ownerId = (
			host.db().auth.prepare('SELECT id FROM user WHERE email = ?').get(OWNER) as { id: string }
		).id;
		const createProj = async (input: Record<string, unknown>) => {
			const r = (await kernelCall(page, 'project-create', input)) as {
				success: boolean;
				data?: { id: string };
				error?: unknown;
			};
			expect(r.success, JSON.stringify(r.error)).toBe(true);
			return r.data?.id as string;
		};
		projectIds.atlas = await createProj({ name: 'Atlas' });
		projectIds.beacon = await createProj({ name: 'Beacon' });
		projectIds.vault = await createProj({
			name: 'Vault',
			access: { mode: 'restricted', members: [ownerId] },
		});

		// Clear the expected signed-out boot 403 before refreshing `work` and running signed-in E3 assertions.
		errors.length = 0;
		await kernelCall(page, 'app-instance-refresh', { instance: 'work' });
		await untilInstance(page, 'hello', 'ready');
		await untilInstance(page, 'work', 'ready');
		await untilInstance(page, 'home', 'ready');
		await untilInstance(page, 'probe', 'ready');

		// E3: hello-greet via console form through hosted relay.
		await openApp(page, 'hello');
		await commandRow(page, 'hello-greet').click();
		await page
			.locator('loam-console violet-text-field')
			.filter({ hasText: 'name' })
			.locator('input')
			.fill('Ada');
		const helloOut = await runFromConsole(page);
		expect(helloOut.result).toContain('Hello, Ada!');
		expect(helloOut.labels).toContain('Untrusted: from hello');
		expect(helloOut.labels).toContain('Recorded, not replayable');

		// E3: stock Umbel commands listed, hidden mutation omitted, D55 notice shown, and `work-hello-greet` succeeds in Atlas.
		const switched = (await kernelCall(page, 'scope-set', { project: projectIds.atlas })) as {
			success: boolean;
			error?: unknown;
		};
		expect(switched.success, JSON.stringify(switched.error)).toBe(true);
		await openApp(page, 'work');
		expect(await page.locator('loam-console .notice').allTextContents()).toContain(
			"Umbel sees one principal for every member of this instance's projects. Mount it only where each of them may read all of it."
		);
		const names = await page
			.locator('loam-console violet-option')
			.evaluateAll((rows) => rows.map((row) => (row as HTMLElement & { value: string }).value));
		expect(names).toContain('work-hello-greet');
		expect(names).toContain('work-workspace-show');
		expect(names.filter((name) => name.includes('afd-'))).toEqual([]);
		expect(names).not.toContain('work-event-ack');

		await commandRow(page, 'work-hello-greet').click();
		await page.locator('loam-console form').waitFor();
		await page
			.locator('loam-console violet-text-field')
			.filter({ hasText: 'name' })
			.locator('input')
			.fill('Ada');
		const umbelOut = await runFromConsole(page);
		expect(umbelOut.result).toContain('Hello, Ada!');
		expect(umbelOut.labels).toContain('Untrusted: from work');
		expect(umbelOut.labels).toContain('Recorded, not replayable');

		// E3 hidden mutation refused as COMMAND_NOT_EXPOSED on both human and agent interfaces (`work`).
		const refusedHuman = await callIn(page, 'work-event-ack', { cursor: 'x' }, projectIds.atlas);
		expect(refusedHuman.error?.code).toBe('COMMAND_NOT_EXPOSED');
		const refusedAgent = (await agentCall(page, 'work-event-ack', { cursor: 'x' })) as CallAnswer;
		expect(refusedAgent.error?.code).toBe('COMMAND_NOT_EXPOSED');

		// E3 positive path: explicitly exposed mutation (`home-event-ack`) is listed and reaches Umbel through the relay,
		// returning Umbel's own error labeled as untrusted (never `COMMAND_NOT_EXPOSED`).
		await openApp(page, 'home');
		await commandRow(page, 'home-event-ack').waitFor();
		const exposedMutation = await callIn(page, 'home-event-ack', { cursor: 'nope' }, undefined);
		expect(exposedMutation.metadata?.['dev.loam/trust']).toBe('untrusted');
		expect(exposedMutation.error?.code).not.toBe('COMMAND_NOT_EXPOSED');

		await settle(page);
		ownerEntries = (await page.evaluate(async () => {
			const shell = document.querySelector('loam-shell') as unknown as {
				journal: { read(): Promise<unknown[]> };
			};
			return shell.journal.read();
		})) as JournalEntry[];
		const call = ownerEntries.findLast(({ command }) => command === 'work-hello-greet');
		expect(call?.context).toMatchObject({ app: 'umbel', instance: 'work', replay: 'recorded' });
		expect(errors).toEqual([]);
		expect(violations).toEqual([]);
	});

	it('P6-M1: E4: two Umbel workspaces stay apart, wrong bearer is MOUNT_UNAUTHORIZED, outage skips and recovers, prefix/stdio refusals hold, and no secret leaks', async () => {
		const owner = await signIn(OWNER);
		const { page, errors, violations } = owner;
		await untilInstance(page, 'work', 'ready');
		await untilInstance(page, 'home', 'ready');

		// 1. Two distinct Umbel workspaces (`work` and `home`) keep prefixes and workspace data apart.
		const workShow = await callIn(page, 'work-workspace-show', {}, projectIds.atlas);
		const homeShow = await callIn(page, 'home-workspace-show', {}, undefined);
		expect(workShow.success, JSON.stringify(workShow.error)).toBe(true);
		expect(homeShow.success, JSON.stringify(homeShow.error)).toBe(true);
		expect(JSON.stringify(workShow.data)).toContain('work');
		expect(JSON.stringify(homeShow.data)).toContain('home');

		// 2. Wrong bearer reports `MOUNT_UNAUTHORIZED` without leaking Umbel's token file path (`http.token`).
		const badRow = await untilInstance(page, 'badtoken', 'failed');
		expect(badRow.error?.code).toBe('MOUNT_UNAUTHORIZED');
		await settle(page);
		const badJournal = await journal(page);
		expect(JSON.stringify(badRow)).not.toContain('http.token');
		expect(JSON.stringify(badJournal)).not.toContain('http.token');

		// 3. Stopped `home` instance fails with `MOUNT_UNREACHABLE` while `work` stays working, then recovers on restart.
		await openApp(page, 'home');
		await home.stop();
		const failedRefresh = (await kernelCall(page, 'app-instance-refresh', {
			instance: 'home',
		})) as CallAnswer;
		expect(failedRefresh.error?.code).toBe('MOUNT_UNREACHABLE');
		expect((await untilInstance(page, 'home', 'failed')).error?.code).toBe('MOUNT_UNREACHABLE');
		await surfacesIdle(page);
		await page.locator('loam-console .notice.failure').waitFor();
		expect(await page.locator('loam-console .notice.failure').textContent()).toContain(
			'MOUNT_UNREACHABLE'
		);
		const duringOutage = await callIn(page, 'home-hello-greet', { name: 'Ada' }, undefined);
		expect(duringOutage.error?.code).toBe('MOUNT_UNREACHABLE');
		const otherStillWorks = await callIn(
			page,
			'work-hello-greet',
			{ name: 'Ada' },
			projectIds.atlas
		);
		expect(otherStillWorks.success, JSON.stringify(otherStillWorks.error)).toBe(true);

		await home.restart();
		const recovered = (await kernelCall(page, 'app-instance-refresh', {
			instance: 'home',
		})) as CallAnswer;
		expect(recovered.success, JSON.stringify(recovered.error)).toBe(true);
		await untilInstance(page, 'home', 'ready');
		await surfacesIdle(page);
		await page.locator('loam-console .notice.failure').waitFor({ state: 'detached' });
		const afterRecovery = await callIn(page, 'home-hello-greet', { name: 'Ada' }, undefined);
		expect(afterRecovery.success, JSON.stringify(afterRecovery.error)).toBe(true);
		expect(afterRecovery.data).toMatchObject({ greeting: 'Hello, Ada!' });

		// 4. Duplicate prefix and shell-domain collisions are refused (`INSTANCE_PREFIX_CONFLICT`).
		const dupToml = join(directory, 'dup-prefix.toml');
		await writeFile(
			dupToml,
			hostedProviderDeployment(
				['password'],
				instanceEntry('a', 'umbel', umbelPackage, work, { prefix: 'dup', audience: 'person' }),
				instanceEntry('b', 'umbel', umbelPackage, home, { prefix: 'dup', audience: 'person' }),
				instanceEntry('shelled', 'umbel', umbelPackage, home, {
					prefix: 'project',
					audience: 'person',
				})
			)
		);
		const dupCheck = await loam(['deployment', 'check', dupToml], directory);
		const dupPayload = dupCheck.output as {
			data?: {
				refusals?: Array<{ code?: string; key?: string; message?: string }>;
				instanceRefusals?: Array<{ code?: string; key?: string; message?: string }>;
			};
			error?: {
				details?: {
					refusals?: Array<{ code?: string; key?: string; message?: string }>;
					instanceRefusals?: Array<{ code?: string; key?: string; message?: string }>;
				};
			};
		};
		const allRefusals = [
			...(dupPayload.data?.refusals ?? []),
			...(dupPayload.data?.instanceRefusals ?? []),
			...(dupPayload.error?.details?.refusals ?? []),
			...(dupPayload.error?.details?.instanceRefusals ?? []),
		];
		const prefixConflicts = allRefusals.filter((r) => r.code === 'INSTANCE_PREFIX_CONFLICT');
		expect(
			prefixConflicts.some(
				(r) =>
					r.message?.includes('`dup`') && r.message?.includes('`a`') && r.message?.includes('`b`')
			),
			JSON.stringify(allRefusals)
		).toBe(true);
		expect(
			prefixConflicts.some((r) => r.message?.includes('`project`') || r.key?.includes('shelled')),
			JSON.stringify(allRefusals)
		).toBe(true);

		// 5. `stdio` entry on a hosted `provider` deployment is refused (`DEPLOYMENT_STDIO_TEAM`, D95).
		const stdioToml = join(directory, 'stdio-hosted.toml');
		await writeFile(
			stdioToml,
			hostedProviderDeployment(
				['password'],
				[
					'[apps.localstdio]',
					'app = "umbel"',
					`package = ${JSON.stringify(umbelPackage)}`,
					'prefix = "localstdio"',
					'audience = "person"',
					'transport = "stdio"',
					'command = ["umbel", "--workspace", "/srv/stdio-secret-path", "serve", "--stdio"]',
				].join('\n')
			)
		);
		const stdioServerToml = join(directory, 'stdio-server.toml');
		await writeFile(
			stdioServerToml,
			[
				'server_version = 1',
				'origin = "https://localhost:8443"',
				'listen = "127.0.0.1:8443"',
				`data = ${JSON.stringify(join(directory, 'stdio-data'))}`,
				'[auth]',
				`secret_file = ${JSON.stringify(join(host.data, 'secrets', 'auth'))}`,
				'[mail]',
				'transport = "sink"',
			].join('\n')
		);
		const stdioCheck = await runLoamHost([
			'check',
			'--server',
			stdioServerToml,
			'--deployment',
			stdioToml,
			'--dist',
			join(host.data, 'public', 'site'),
		]);
		expect(stdioCheck.code).toBe(1);
		expect(stdioCheck.raw).toContain('DEPLOYMENT_STDIO_TEAM');

		// 6. Secret scan: no Umbel URL, bearer token, or wrong token leaks into served files, projection, logs, or page.
		const workBearer = (await readFile(work.tokenFile, 'utf8')).trim();
		const homeBearer = (await readFile(home.tokenFile, 'utf8')).trim();
		const { found } = await scanSecrets(
			host,
			[page],
			[workBearer, homeBearer, 'not-the-real-umbel-token', work.url, home.url]
		);
		expect(found).toEqual([]);
		expect(notNetwork(errors)).toEqual([]);
		expect(violations).toEqual([]);
	});

	it('P6-M1: E6: pins Atlas space on stock Umbel, enforces projects/restricted access with zero forwarded requests, keeps discovery scope-less, and delivers scope via first-class and lazy afd-call', async () => {
		const member = await signIn(MEMBER, ['work', 'probe']);
		const { page } = member;
		await untilInstance(page, 'work', 'ready');
		await untilInstance(page, 'probe', 'ready');

		// Discovery runs upstream on refresh and carries NO `_meta["dev.loam/scope"]` on any discovery request.
		const probeReqBeforeRefresh = probeProxy.requests.length;
		const seenBeforeRefresh = scopeSrv.seen.length;
		await kernelCall(page, 'app-instance-refresh', { instance: 'probe' });
		await untilInstance(page, 'probe', 'ready');
		const discoveryReqs = probeProxy.requests.slice(probeReqBeforeRefresh);
		expect(discoveryReqs.length).toBeGreaterThan(0);
		for (const req of discoveryReqs) {
			expect(req.body).not.toContain('dev.loam/scope');
		}
		expect(scopeSrv.seen.length).toBe(seenBeforeRefresh);

		// A command forwarded through the relay. Discovery (`afd-help`, `afd-detail`) is journaled too, and other
		// instances' background discovery can still be running here, so it is not counted (#3980).
		const isForwardedRelay = (entry: Record<string, unknown>) => {
			const command = (entry.input as { command?: string } | undefined)?.command;
			return (
				entry.command === 'mount-relay' &&
				(entry.result as { success?: boolean } | undefined)?.success === true &&
				command !== 'afd-help' &&
				command !== 'afd-detail'
			);
		};
		const relaySuccessCount = async () => (await host.journal()).filter(isForwardedRelay).length;
		const isAtlasWorkRelay = (entry: Record<string, unknown>) => {
			const input = entry.input as { instance?: string; scope?: { project?: string } } | undefined;
			return (
				isForwardedRelay(entry) &&
				input?.instance === 'work' &&
				input.scope?.project === projectIds.atlas
			);
		};
		const atlasWorkRelays = async () => (await host.journal()).filter(isAtlasWorkRelay).length;
		const atlasWorkBeforePin = await atlasWorkRelays();

		// Pinning: Atlas pins space = "main" on stock Umbel through the hosted relay.
		const pinned = await callIn(page, 'work-hello-greet', { name: 'Bea' }, projectIds.atlas);
		expect(pinned.success, JSON.stringify(pinned.error)).toBe(true);
		expect(pinned.data).toMatchObject({ greeting: 'Hello, Bea!', space: 'main' });

		// Refusals: none may send ANY upstream HTTP request to Umbel (`workProxy.requests`) or `scopeSrv`, nor record a
		// forwarded `mount-relay` success in the server journal. The relay journals a forwarded call after its answer
		// has gone back (#3980), so the baseline is read only once the pinned call's own record has landed.
		await expect.poll(atlasWorkRelays, { timeout: 10_000 }).toBe(atlasWorkBeforePin + 1);
		const forwardedBeforeRefusals = await relaySuccessCount();
		const workUpstreamBefore = workProxy.requests.length;

		const wrongSpace = await callIn(page, 'work-hello-greet', { space: 'other' }, projectIds.atlas);
		expect(wrongSpace.error?.code).toBe('MOUNT_SPACE_PINNED');

		const unlisted = await callIn(page, 'work-hello-greet', {}, projectIds.beacon);
		expect(unlisted.error?.code).toBe('MOUNT_PROJECT_NOT_LISTED');

		const workspaceOnly = await callIn(page, 'work-hello-greet', { name: 'nowhere' }, undefined);
		expect(workspaceOnly.error?.code).toBe('SCOPE_PROJECT_REQUIRED');

		const restricted = await callIn(page, 'work-hello-greet', {}, projectIds.vault);
		expect(restricted.error?.code).toBe('PROJECT_NOT_FOUND');

		expect(workProxy.requests.length).toBe(workUpstreamBefore);

		// Restricted project refusal on `probe` also never reaches `probeProxy` or `scopeSrv.ingress`.
		const probeUpstreamBefore = probeProxy.requests.length;
		const ingressBefore = scopeSrv.ingress.length;
		const restrictedProbe = await callIn(page, 'probe-scope-echo', {}, projectIds.vault);
		expect(restrictedProbe.error?.code).toBe('PROJECT_NOT_FOUND');
		expect(probeProxy.requests.length).toBe(probeUpstreamBefore);
		expect(scopeSrv.ingress.length).toBe(ingressBefore);
		expect(await relaySuccessCount()).toBe(forwardedBeforeRefusals);

		// Scope-declaring fixture receives `_meta["dev.loam/scope"]` through first-class, lazy (`afd-call`), and workspace level.
		const seenFrom = scopeSrv.seen.length;
		const atlasScope = { workspace: WORKSPACE, project: projectIds.atlas };
		const firstClass = await callIn(page, 'probe-scope-echo', {}, projectIds.atlas);
		expect(firstClass.success, JSON.stringify(firstClass.error)).toBe(true);
		expect(firstClass.data).toEqual({ scope: atlasScope, space: null });
		const lazy = await callIn(page, 'probe-scope-whisper', {}, projectIds.atlas);
		expect(lazy.success, JSON.stringify(lazy.error)).toBe(true);
		expect(lazy.data).toEqual({ scope: atlasScope, space: null });
		const wsLevel = await callIn(page, 'probe-scope-echo', {}, undefined);
		expect(wsLevel.success, JSON.stringify(wsLevel.error)).toBe(true);
		expect(wsLevel.data).toEqual({ scope: { workspace: WORKSPACE }, space: null });
		expect(scopeSrv.seen.slice(seenFrom)).toEqual([
			{ tool: 'scope-echo', scope: atlasScope },
			{ tool: 'scope-whisper', scope: atlasScope },
			{ tool: 'scope-echo', scope: { workspace: WORKSPACE } },
		]);

		// Server journal recorded forwarded `mount-relay` calls.
		const serverJournal = await host.journal();
		expect(serverJournal.some(isForwardedRelay)).toBe(true);
	});

	it("P6-M1: E3/E9 replay: replays the browser's recorded hosted-relay journal with Umbel stopped and zero differences", async () => {
		expect(ownerEntries.length).toBeGreaterThan(0);
		await work.stop();
		await home.stop();
		const siteDir = join(host.data, 'public', 'site');
		const projection = JSON.parse(await readFile(join(siteDir, 'deployment.json'), 'utf8'));
		const manifestOf = async (instance: string) =>
			JSON.parse(
				await readFile(join(siteDir, 'apps', instance, 'app-manifest.json'), 'utf8')
			) as unknown;
		const { report } = await replayKernel(ownerEntries, {
			environment: createFixedEnvironment(),
			deployment: projection,
			ports: createFixturePorts({
				'apps/hello/': { manifest: await manifestOf('hello') },
				'apps/work/': { manifest: await manifestOf('work') },
				'apps/home/': { manifest: await manifestOf('home') },
				'apps/badtoken/': { manifest: await manifestOf('badtoken') },
				'apps/probe/': { manifest: await manifestOf('probe') },
			}),
		});
		expect(report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		expect(report.entries.length).toBe(ownerEntries.length);
		const recordedCalls = ownerEntries
			.filter(({ context }) => context?.replay === 'recorded')
			.map(({ seq }) => seq);
		expect(recordedCalls.length).toBeGreaterThanOrEqual(2);
		for (const seq of recordedCalls) expect(report.recorded).toContain(seq);
	}, 60_000);
});
