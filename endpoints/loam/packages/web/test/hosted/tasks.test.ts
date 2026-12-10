/**
 * @fileoverview Mail step F8d end-to-end hosted browser + relay MCP Tasks suite
 * (tasks/spec.md §5.2, §7.3, §12.1–§12.3: browser lane over hosted relay, `another-person-cannot-read`,
 * R-T3 direct route check, and R-T5 `scanSecrets`).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { success } from '@lushly-dev/afd-core';
import { createMcpHandler, defineCommand } from '@lushly-dev/afd-server';
import { type DevHost, scanSecrets, startDevHost } from '@lushly-dev/loam-host/testing';
import { TEST_RATE_LIMIT } from '@lushly-dev/loam-identity/testing';
import type { Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
	hostedProviderDeployment,
	kernelCall,
	launchForDevHost,
	openShell,
	type ShellPage,
} from '../browser/harness';
import { untilInstance } from '../mounted/support';
import { fixtureEntry, type Result, relayAs } from './relay-support';

const PASSWORD = 'correct horse battery staple';
const TOKEN = 'hosted-tasks-bearer-0123456789abcdef';

let host: DevHost;
let browser: Browser;
let directory: string;
let fixtureServer: Server;
let fixtureUrl = '';
let ada: ShellPage;
let bo: ShellPage;
const upstreamRequests: Array<{ method: string; body: string }> = [];
const releaseWaiters: Array<() => void> = [];

const callAs = async <T = unknown>(who: ShellPage, name: string, input: unknown = {}) =>
	(await kernelCall(who.page, name, input)) as Result<T>;

beforeAll(async () => {
	directory = await mkdtemp(join(tmpdir(), 'loam-hosted-tasks-'));
	const commands = [
		defineCommand({
			name: 'index-rebuild',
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
			name: 'index-status',
			description: 'Read index rebuild status',
			mutation: false,
			expose: { mcp: true, palette: true, agent: true },
			input: z.object({}),
			async handler() {
				return success({ running: releaseWaiters.length > 0 });
			},
		}),
	];
	const handler = createMcpHandler({
		name: 'hosted-tasks-fixture',
		version: '1.0.0',
		commands,
		bootstrap: true,
		toolStrategy: 'hybrid',
		firstClassTools: ['index-rebuild'],
		host: '127.0.0.1',
		createContext: () => ({ actor: { kind: 'service', id: 'loam-relay' } }),
		taskOptions: {
			maxRunMs: 3_600_000,
			ttlMs: 3_600_000,
			pollIntervalMs: 1_000,
			callersIdentifiedByHook: true,
		},
	});
	fixtureServer = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (c: Buffer) => chunks.push(c));
		req.on('end', () => {
			const body = Buffer.concat(chunks).toString('utf8');
			upstreamRequests.push({ method: req.method ?? 'POST', body });
			const replay = Readable.from([Buffer.from(body, 'utf8')]);
			Object.assign(replay, {
				method: req.method,
				url: req.url,
				headers: req.headers,
				socket: req.socket,
			});
			void handler(replay as never, res);
		});
	});
	await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
	fixtureUrl = `http://127.0.0.1:${(fixtureServer.address() as AddressInfo).port}/mcp`;

	host = await startDevHost({
		config: hostedProviderDeployment(
			['passkey', 'password'],
			'',
			await fixtureEntry(directory, 'work', fixtureUrl, TOKEN, [
				'audience = "team"',
				'tasks = true',
				'commands."work-index-rebuild" = { expose = { palette = true, agent = true }, task_state = "work-index-status" }',
				'commands."work-index-status" = { expose = { palette = true, agent = true } }',
			])
		),
		basePath: '/loam/',
		organization: { slug: 'acme', name: 'Acme' },
		people: [
			{
				email: 'ada@acme.example',
				name: 'Ada',
				role: 'owner',
				methods: ['password'],
				password: PASSWORD,
			},
			{
				email: 'bo@acme.example',
				name: 'Bo',
				role: 'member',
				methods: ['password'],
				password: PASSWORD,
			},
		],
		rateLimit: TEST_RATE_LIMIT,
	});
	browser = await launchForDevHost(host);
	const adaCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	const boCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
	ada = await openShell(browser, host.root, {}, adaCtx);
	bo = await openShell(browser, host.root, {}, boCtx);

	for (const [who, email] of [
		[ada, 'ada@acme.example'],
		[bo, 'bo@acme.example'],
	] as const) {
		const signedIn = await callAs(who, 'auth-sign-in', {
			method: 'credentials',
			email,
			password: PASSWORD,
		});
		expect(signedIn.success, JSON.stringify(signedIn.error)).toBe(true);
		await callAs(who, 'app-instance-refresh', { instance: 'work' });
		await untilInstance(who.page, 'work', 'ready');
	}
}, 240_000);

afterAll(async () => {
	for (const fn of releaseWaiters) fn();
	await ada?.context.close();
	await bo?.context.close();
	await browser?.close();
	await host?.close();
	if (fixtureServer) {
		fixtureServer.closeAllConnections();
		await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
	}
	if (directory) await rm(directory, { recursive: true, force: true });
});

describe('F8d hosted browser lane + relay MCP Tasks', () => {
	it('runs task-start/get/cancel end-to-end, blocks Bo on both Loam id and raw upstream id (R-T3), and keeps scanSecrets clean (R-T5)', async () => {
		// Capture the raw upstream taskId from the HTTP response to Ada's page so we can test R-T3 and R-T5.
		let rawUpstreamId: string | undefined;
		const pending: Promise<void>[] = [];
		const capture = (response: import('playwright').Response) => {
			if (!response.url().includes('/mounts/work/mcp')) return;
			pending.push(
				response
					.text()
					.then((text) => {
						const m = /"taskId":"([^"]+)"/.exec(text);
						if (m?.[1] && rawUpstreamId === undefined) rawUpstreamId = m[1];
					})
					.catch(() => {})
			);
		};
		ada.page.on('response', capture);

		const started = await callAs<{ task: { id: string; state: string } }>(ada, 'task-start', {
			command: 'work-index-rebuild',
			input: { mode: 'wait' },
		});
		ada.page.off('response', capture);
		await Promise.all(pending);
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const loamTaskId = started.data?.task.id ?? '';
		expect(loamTaskId.length).toBeGreaterThan(0);
		expect(started.data?.task.state).toBe('working');
		expect(typeof rawUpstreamId).toBe('string');
		const upstreamId = rawUpstreamId ?? '';
		expect(upstreamId.length).toBeGreaterThanOrEqual(8);
		// Upstream id is never returned in Loam's result.
		expect(JSON.stringify(started)).not.toContain(upstreamId);

		// Bo cannot read or cancel by Loam task id (`another-person-cannot-read`).
		const boGet = await callAs(bo, 'task-get', { task: loamTaskId });
		expect(boGet.success).toBe(false);
		expect(boGet.error?.code).toBe('NOT_FOUND');
		const boCancel = await callAs(bo, 'task-cancel', { task: loamTaskId });
		expect(boCancel.success).toBe(false);
		expect(boCancel.error?.code).toBe('NOT_FOUND');

		// R-T3: Bo sending `tasks/get` and `tasks/cancel` directly to the relay with Ada's raw upstream id
		// gets JSON-RPC -32602 from the relay and NEVER reaches the fixture server!
		const beforeCount = upstreamRequests.length;
		for (const method of ['tasks/get', 'tasks/cancel']) {
			const direct = await relayAs(host, bo.context, 'work', {
				jsonrpc: '2.0',
				id: 99,
				method,
				params: {
					taskId: rawUpstreamId,
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': { name: 'loam', version: '1' },
						'io.modelcontextprotocol/clientCapabilities': {
							extensions: { 'io.modelcontextprotocol/tasks': {} },
						},
					},
				},
			});
			expect(direct.status).toBe(200);
			expect(JSON.parse(direct.body)).toEqual({
				jsonrpc: '2.0',
				id: 99,
				error: { code: -32602, message: 'Task not found' },
			});
		}
		// Ignore any unrelated background discovery/session requests; assert zero tasks/* or
		// upstreamId-bearing requests reached the upstream fixture during Bo's blocked calls.
		const leakedToUpstream = upstreamRequests
			.slice(beforeCount)
			.filter((r) => r.body.includes('"tasks/') || r.body.includes(upstreamId));
		expect(leakedToUpstream).toEqual([]);

		// Ada still reads and cancels her task through the browser lane + hosted relay.
		const adaRead = await callAs<{ task: { state: string } }>(ada, 'task-get', {
			task: loamTaskId,
		});
		expect(adaRead.success, JSON.stringify(adaRead.error)).toBe(true);
		expect(adaRead.data?.task.state).toBe('working');

		const adaCancelled = await callAs<{ task: { cancelRequested: boolean } }>(ada, 'task-cancel', {
			task: loamTaskId,
		});
		expect(adaCancelled.success, JSON.stringify(adaCancelled.error)).toBe(true);
		expect(adaCancelled.data?.task.cancelRequested).toBe(true);

		// R-T5: scanSecrets confirms neither the raw upstream taskId nor the bearer appears in
		// the server's data directory (loam.sqlite, WAL, journal.jsonl, logs) or Bo's browser storage.
		const serverScan = await scanSecrets(host, [bo.page], [upstreamId, TOKEN]);
		expect(serverScan.found).toEqual([]);
		const bearerScan = await scanSecrets(host, [ada.page, bo.page], [TOKEN]);
		expect(bearerScan.found).toEqual([]);
	});
});
