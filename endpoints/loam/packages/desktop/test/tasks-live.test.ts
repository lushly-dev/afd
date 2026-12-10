/**
 * Mail F8c desktop tests T-D1, T-D2, and T-D4 (tasks/spec.md §12.3) against the real `loam-mail`
 * binary on its scripted IMAP server (`fixtures/mail-engine.ts`), driven through Loam's real
 * `createDesktopMountTransport` (HTTP MCP 2026-07-28 lane with `era.rs` headers) and `createKernel`
 * over a persistent SQLite store (`SqliteAdapter`).
 *
 * - T-D1: `task-start mail-sync` over the `http` lane against real `loam-mail`, verifying `Mcp-Name`
 *   carries the upstream task id on `tasks/get` and polling `task-get` to `completed`.
 * - T-D2: Loam quit (`kernel.dispose()` + SQLite close) and reopened (fresh `SqliteAdapter` +
 *   `createKernel` over the same SQLite file) while `loam-mail` serves the task: `task-list` shows
 *   it and `task-get` reads it to `completed`.
 * - T-D4: Entry with `tasks = true` and no `approvals = "shell"` opens MCP 2026-07-28, its lane does
 *   not claim `approvals: true`, `task-start mail-sync` runs, and calling a held command refuses with
 *   `MOUNT_APPROVAL_UNAVAILABLE` (the kernel releases nothing through it).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { createKernel, type KernelPorts, type LoamKernel } from '@lushly-dev/loam-kernel';
import { LocalAuthAdapter } from '@lushly-dev/loam-kernel/local-auth';
import { createFixedEnvironment } from '@lushly-dev/loam-kernel/testing';
import { SqliteAdapter } from '@lushly-dev/local-db/sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DesktopInvoke } from '../../web/src/desktop-ipc.ts';
import { createDesktopMountTransport } from '../../web/src/mount-desktop.ts';
import { type MailEngine, startMailEngine } from './fixtures/mail-engine.ts';
import { type Desktop, openDesktop, packApp, untilInstance } from './harness';

interface RecordedHttpCall {
	method: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/**
 * Compute MCP 2026-07-28 HTTP headers identically to `src-tauri/src/era.rs` (`headers`) and send
 * one JSON-RPC request over loopback HTTP to `loam-mail`, recording every outgoing header.
 */
function createHttpDesktopBridge(
	url: string,
	bearer: string
): { invoke: DesktopInvoke; calls: RecordedHttpCall[] } {
	const calls: RecordedHttpCall[] = [];
	let nextHandle = 1;
	const handles = new Set<number>();

	const invoke: DesktopInvoke = async (command, args = {}) => {
		if (command === 'mount_open') {
			const h = nextHandle++;
			handles.add(h);
			return h;
		}
		if (command === 'mount_close') {
			const h = (args as { handle?: number }).handle;
			if (typeof h === 'number') handles.delete(h);
			return null;
		}
		if (command !== 'mount_send') {
			throw new Error(`Unexpected IPC command: ${command}`);
		}
		const { handle, message } = args as {
			handle: number;
			message: Record<string, unknown>;
		};
		if (!handles.has(handle)) throw 'MOUNT_UNREACHABLE';

		const rpcMethod = typeof message.method === 'string' ? message.method : '';
		const params =
			typeof message.params === 'object' && message.params !== null
				? (message.params as Record<string, unknown>)
				: {};
		const meta =
			typeof params._meta === 'object' && params._meta !== null
				? (params._meta as Record<string, unknown>)
				: {};
		const version = meta['io.modelcontextprotocol/protocolVersion'];

		const headers: Record<string, string> = {
			'Content-Type': 'application/json',
			Accept: 'application/json, text/event-stream',
			Authorization: `Bearer ${bearer}`,
		};
		if (version === '2026-07-28') {
			headers['MCP-Protocol-Version'] = '2026-07-28';
			headers['Mcp-Method'] = rpcMethod;
			// Exact `era.rs` mapping: `tools/call` -> params.name; `tasks/get`|`tasks/cancel` -> params.taskId.
			if (rpcMethod === 'tools/call' && typeof params.name === 'string') {
				headers['Mcp-Name'] = params.name;
			} else if (
				(rpcMethod === 'tasks/get' || rpcMethod === 'tasks/cancel') &&
				typeof params.taskId === 'string'
			) {
				headers['Mcp-Name'] = params.taskId;
			}
		}

		calls.push({ method: rpcMethod, headers, body: message });

		const response = await fetch(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(message),
		});
		if (response.status === 401 || response.status === 403) throw 'MOUNT_UNAUTHORIZED';
		if (response.status === 202 || response.status === 204) return null;
		if (!response.ok) throw 'MOUNT_UNREACHABLE';

		const contentType = response.headers.get('content-type') ?? '';
		const text = await response.text();
		if (contentType.includes('text/event-stream')) {
			// Parse last JSON-RPC data line from SSE stream (same as Rust's HTTP lane).
			const dataLines = text
				.split(/\r?\n/)
				.filter((line) => line.startsWith('data:'))
				.map((line) => line.slice(5).trim())
				.filter((line) => line.length > 0);
			const last = dataLines.at(-1);
			if (!last) throw 'MOUNT_RESULT_INVALID';
			return JSON.parse(last);
		}
		return text.trim().length > 0 ? JSON.parse(text) : null;
	};

	return { invoke, calls };
}

const MAIL_APP_MANIFEST = {
	manifest_version: 5,
	protocol: 1,
	plugin: {
		id: 'mail',
		title: 'Mail',
		version: '0.1.0',
		description: 'Mail engine mount for desktop MCP Tasks tests.',
		kind: 'mounted',
		domains: ['mail'],
	},
	mount: { prefix: 'mail', transport: 'http' },
};

function makeDeployment(approvals: 'shell' | 'none') {
	return {
		deployment_version: 5 as const,
		generation: `mail-tasks-live-${approvals}`,
		workspace: { id: 'personal', name: 'Personal' },
		identity: { mode: 'local' as const },
		host: { kind: 'desktop' as const },
		apps: [
			{
				instance: 'mail',
				app: 'mail',
				package: 'apps/mail/',
				order: 1,
				prefix: 'mail',
				audience: 'person' as const,
				transport: 'http' as const,
				route: 'mounts/mail/mcp',
				labels: 'per-part' as const,
				approvals,
				tasks: true,
				expose: { agent: true, palette: true },
				commands: {
					'mail-sync': {
						expose: { agent: true, palette: true },
						task_state: 'mail-status',
					},
					'mail-draft-send': {
						expose: { agent: true, palette: true },
						...(approvals === 'shell'
							? { preview: { command: 'mail-draft-show', input: ['draft', 'revision'] } }
							: {}),
					},
				},
			},
		],
	};
}

interface LiveTaskRow {
	id: string;
	instance: string;
	command: string;
	state: string;
	startedBy: string;
	pollIntervalMs?: number;
}

describe('Mail F8c desktop live tests (T-D1, T-D2, T-D4) against real loam-mail', () => {
	let engine: MailEngine;
	let bearer = '';
	let tempDir = '';

	beforeAll(async () => {
		engine = await startMailEngine('loam-desktop');
		bearer = (await readFile(engine.approverTokenFile, 'utf8')).trim();
		tempDir = await mkdtemp(join(tmpdir(), 'loam-f8c-live-'));
	}, 180_000);

	afterAll(async () => {
		if (engine) await engine.close();
		if (tempDir) await rm(tempDir, { recursive: true, force: true });
	});

	async function openLiveKernel(opts: {
		dbPath: string;
		approvals: 'shell' | 'none';
		bridge: { invoke: DesktopInvoke };
		clock?: () => number;
	}): Promise<{ kernel: LoamKernel; store: SqliteAdapter }> {
		const store = new SqliteAdapter({ path: opts.dbPath });
		const ports: KernelPorts = {
			baseUrl: 'http://loam.test/',
			async fetchJson(url) {
				if (url.endsWith('/apps/mail/app-manifest.json')) {
					return structuredClone(MAIL_APP_MANIFEST);
				}
				throw new Error(`Unexpected manifest fetch: ${url}`);
			},
			async fetchText() {
				throw new Error('Unexpected fetchText');
			},
			async importNative() {
				throw new Error('Unexpected importNative');
			},
			openHandlerFrame() {
				throw new Error('Unexpected openHandlerFrame');
			},
			async mountTransport(entry) {
				const approvals = (entry as { approvals?: unknown }).approvals === 'shell';
				const tasks = (entry as { tasks?: unknown }).tasks === true;
				return createDesktopMountTransport(entry.instance, {
					...(approvals || tasks ? { era: 'modern' as const, approvals, tasks } : {}),
					invoke: opts.bridge.invoke,
				});
			},
		};
		const kernel = await createKernel({
			store,
			storeKind: 'sqlite',
			journal: new MemoryJournalSink(),
			auth: new LocalAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			...(opts.clock ? { clock: opts.clock } : {}),
			deployment: makeDeployment(opts.approvals) as never,
			ports,
		});
		const signedIn = await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		expect(signedIn.success, JSON.stringify(signedIn.error)).toBe(true);
		await kernel.startInstances();
		return { kernel, store };
	}

	async function pollUntilCompleted(
		kernel: LoamKernel,
		taskId: string,
		advance: (ms: number) => void
	) {
		for (let i = 0; i < 40; i++) {
			advance(3_000);
			const res = await kernel.call<{ task: LiveTaskRow; result?: { success: boolean } }>(
				'task-get',
				{ task: taskId }
			);
			expect(res.success, JSON.stringify(res.error)).toBe(true);
			if (res.data?.task.state === 'completed') {
				return res;
			}
			await new Promise((r) => setTimeout(r, 150));
		}
		throw new Error(`Task ${taskId} did not reach completed within timeout`);
	}

	it('T-D1: task-start mail-sync over http lane sends Mcp-Name on tasks/get and completes', async () => {
		const bridge = createHttpDesktopBridge(engine.url, bearer);
		let now = Date.now();
		const { kernel, store } = await openLiveKernel({
			dbPath: join(tempDir, 'td1.sqlite'),
			approvals: 'shell',
			bridge,
			clock: () => now,
		});
		try {
			const summary = kernel.listCommands().find((c) => c.name === 'mail-sync');
			expect(summary?.task).toBe('optional');
			expect(summary?.taskState).toBe('mail-status');

			const started = await kernel.call<{ task: LiveTaskRow }>('task-start', {
				command: 'mail-sync',
				input: {},
			});
			expect(started.success, JSON.stringify(started.error)).toBe(true);
			const task = started.data?.task as LiveTaskRow;
			expect(task.id).toMatch(/^tsk_[a-z2-7]{26}$/);
			expect(task.state).toBe('working');
			expect('upstream' in task).toBe(false);

			const completed = await pollUntilCompleted(kernel, task.id, (ms) => {
				now += ms;
			});
			expect(completed.data?.task.state).toBe('completed');
			expect(completed.data?.result?.success).toBe(true);

			// Verify HTTP wire contract: `tasks/get` carried `Mcp-Name` equal to the upstream task id (not Loam's tsk_ id).
			const getCalls = bridge.calls.filter((c) => c.method === 'tasks/get');
			expect(getCalls.length).toBeGreaterThan(0);
			for (const call of getCalls) {
				expect(call.headers['MCP-Protocol-Version']).toBe('2026-07-28');
				expect(call.headers['Mcp-Method']).toBe('tasks/get');
				const upstreamTaskId = (call.body.params as { taskId?: string } | undefined)?.taskId;
				expect(typeof upstreamTaskId).toBe('string');
				expect(call.headers['Mcp-Name']).toBe(upstreamTaskId);
				expect(upstreamTaskId).not.toBe(task.id);
				// Upstream task id never appears in task-get answer.
				expect(JSON.stringify(completed)).not.toContain(upstreamTaskId as string);
			}
		} finally {
			await kernel.dispose();
			await store.close();
		}
	});

	it('T-D2: quit and reopen Loam over the same SQLite store while task lives on loam-mail', async () => {
		const dbPath = join(tempDir, 'td2.sqlite');
		const bridge1 = createHttpDesktopBridge(engine.url, bearer);
		let now = Date.now();
		const first = await openLiveKernel({
			dbPath,
			approvals: 'shell',
			bridge: bridge1,
			clock: () => now,
		});
		let taskId = '';
		try {
			const started = await first.kernel.call<{ task: LiveTaskRow }>('task-start', {
				command: 'mail-sync',
				input: {},
			});
			expect(started.success, JSON.stringify(started.error)).toBe(true);
			const startedTask = started.data?.task;
			if (!startedTask) throw new Error('Expected task from task-start');
			taskId = startedTask.id;
		} finally {
			// Quit Loam completely: dispose kernel and close SQLite connection.
			await first.kernel.dispose();
			await first.store.close();
		}

		// Reopen Loam against the SAME SQLite file while loam-mail still holds the task.
		const bridge2 = createHttpDesktopBridge(engine.url, bearer);
		const second = await openLiveKernel({
			dbPath,
			approvals: 'shell',
			bridge: bridge2,
			clock: () => now,
		});
		try {
			const listed = await second.kernel.call<{ tasks: LiveTaskRow[] }>('task-list', {});
			expect(listed.success, JSON.stringify(listed.error)).toBe(true);
			expect(listed.data?.tasks.some((t) => t.id === taskId)).toBe(true);

			const completed = await pollUntilCompleted(second.kernel, taskId, (ms) => {
				now += ms;
			});
			expect(completed.data?.task.state).toBe('completed');
			expect(completed.data?.result?.success).toBe(true);
		} finally {
			await second.kernel.dispose();
			await second.store.close();
		}
	});

	it('T-D4: tasks = true without approvals opens MCP 2026-07-28, omits approvals: true, and releases nothing', async () => {
		const bridge = createHttpDesktopBridge(engine.url, bearer);

		// Verify the desktop transport directly: opens 2026-07-28 WITHOUT claiming approvals: true.
		const directTransport = createDesktopMountTransport('mail', {
			era: 'modern',
			approvals: false,
			tasks: true,
			invoke: bridge.invoke,
		});
		const info = await directTransport.connect();
		expect(info.protocolVersion).toBe('2026-07-28');
		expect(info.approvals).not.toBe(true);
		await directTransport.close();

		// Now boot a full kernel with `tasks: true, approvals: 'none'`.
		let now = Date.now();
		const { kernel, store } = await openLiveKernel({
			dbPath: join(tempDir, 'td4.sqlite'),
			approvals: 'none',
			bridge,
			clock: () => now,
		});
		try {
			// 1. task-start mail-sync works on the tasks-only modern lane.
			const started = await kernel.call<{ task: LiveTaskRow }>('task-start', {
				command: 'mail-sync',
				input: {},
			});
			expect(started.success, JSON.stringify(started.error)).toBe(true);
			const startedTask = started.data?.task;
			if (!startedTask) throw new Error('Expected task from task-start');
			const completed = await pollUntilCompleted(kernel, startedTask.id, (ms) => {
				now += ms;
			});
			expect(completed.data?.task.state).toBe('completed');

			// 2. Held command (`mail-draft-send`) refuses with MOUNT_APPROVAL_UNAVAILABLE — kernel releases nothing.
			const held = await kernel.call('mail-draft-send', { draft: 'd-1', revision: 1 });
			expect(held.success).toBe(false);
			expect(held.error?.code).toBe('MOUNT_APPROVAL_UNAVAILABLE');
		} finally {
			await kernel.dispose();
			await store.close();
		}
	});
});

interface DesktopTaskFixtureServer {
	url: string;
	cancelledIds: string[];
	close(): Promise<void>;
}

const DESKTOP_TU1_BEARER = 'loam-desktop-tasks-tu1-bearer';
const DESKTOP_TU1_MARKUP = '<img src=x onerror="window.__xss=1"><b>50% done</b>';

async function startDesktopTaskFixture(): Promise<DesktopTaskFixtureServer> {
	let seq = 0;
	const cancelledIds: string[] = [];
	const tasks = new Map<
		string,
		{ taskId: string; status: string; statusMessage: string; createdAt: string }
	>();
	const server: Server = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${DESKTOP_TU1_BEARER}`) {
			res.writeHead(401).end();
			return;
		}
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const bodyText = Buffer.concat(chunks).toString('utf8');
		const msg = (bodyText ? JSON.parse(bodyText) : {}) as Record<string, unknown>;
		const id = msg.id;
		const method = msg.method as string;
		const params = (msg.params ?? {}) as Record<string, unknown>;
		const meta = (params._meta ?? {}) as Record<string, unknown>;
		const caps = (meta['io.modelcontextprotocol/clientCapabilities'] ?? {}) as Record<
			string,
			unknown
		>;
		const extensions = (caps.extensions ?? {}) as Record<string, unknown>;
		const wantsTask = 'io.modelcontextprotocol/tasks' in extensions;

		let reply: Record<string, unknown>;
		if (method === 'server/discover') {
			reply = {
				jsonrpc: '2.0',
				id,
				result: {
					supportedVersions: ['2026-07-28'],
					serverInfo: { name: 'mail-tu1-desktop', version: '1.0.0' },
					capabilities: { tools: {}, extensions: { 'io.modelcontextprotocol/tasks': {} } },
				},
			};
		} else if (method === 'tools/list') {
			reply = {
				jsonrpc: '2.0',
				id,
				result: {
					tools: [
						{
							name: 'afd-help',
							description: 'List commands',
							inputSchema: { type: 'object', properties: {} },
						},
						{
							name: 'afd-detail',
							description: 'Describe commands',
							inputSchema: {
								type: 'object',
								properties: { command: { type: 'array', items: { type: 'string' } } },
							},
						},
						{
							name: 'mail-sync',
							description: 'Sync mail accounts',
							inputSchema: { type: 'object', properties: {} },
							execution: { taskSupport: 'optional' },
						},
						{
							name: 'mail-status',
							description: 'Show sync status',
							inputSchema: { type: 'object', properties: {} },
						},
					],
				},
			};
		} else if (method === 'tools/call') {
			const name = params.name as string;
			const args = (params.arguments ?? {}) as Record<string, unknown>;
			if (name === 'afd-help') {
				const data = {
					success: true,
					data: {
						toolStrategy: 'hybrid',
						firstClassTools: ['mail-sync', 'mail-status'],
						commands: [
							{ name: 'mail-sync', title: 'Sync mail', description: 'Sync mail accounts' },
							{ name: 'mail-status', title: 'Mail status', description: 'Show sync status' },
						],
					},
				};
				reply = {
					jsonrpc: '2.0',
					id,
					result: {
						structuredContent: data,
						content: [{ type: 'text', text: JSON.stringify(data) }],
					},
				};
			} else if (name === 'afd-detail') {
				const asked = Array.isArray(args.command) ? (args.command as string[]) : [];
				const catalog: Record<string, Record<string, unknown>> = {
					'mail-sync': {
						name: 'mail-sync',
						title: 'Sync mail',
						description: 'Sync mail accounts',
						mutation: true,
						task: 'optional',
						inputSchema: { type: 'object', properties: {} },
						found: true,
						callable: true,
					},
					'mail-status': {
						name: 'mail-status',
						title: 'Mail status',
						description: 'Show sync status',
						mutation: false,
						inputSchema: { type: 'object', properties: {} },
						found: true,
						callable: true,
					},
				};
				const data = {
					success: true,
					data: asked.map((cmd) => catalog[cmd] ?? { name: cmd, found: false }),
				};
				reply = {
					jsonrpc: '2.0',
					id,
					result: {
						structuredContent: data,
						content: [{ type: 'text', text: JSON.stringify(data) }],
					},
				};
			} else if (wantsTask && name === 'mail-sync') {
				const taskId = `desktop_up_${++seq}`;
				const record = {
					taskId,
					status: 'working',
					statusMessage: DESKTOP_TU1_MARKUP,
					createdAt: new Date().toISOString(),
				};
				tasks.set(taskId, record);
				reply = {
					jsonrpc: '2.0',
					id,
					result: {
						resultType: 'task',
						...record,
						ttlMs: 3_600_000,
						pollIntervalMs: 2_000,
					},
				};
			} else {
				const data = { success: true, data: { ok: true } };
				reply = {
					jsonrpc: '2.0',
					id,
					result: {
						structuredContent: data,
						content: [{ type: 'text', text: JSON.stringify(data) }],
					},
				};
			}
		} else if (method === 'tasks/get') {
			const record = tasks.get(params.taskId as string);
			reply = record
				? {
						jsonrpc: '2.0',
						id,
						result: { ...record, ttlMs: 3_600_000, pollIntervalMs: 2_000 },
					}
				: { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown task' } };
		} else if (method === 'tasks/cancel') {
			const taskId = params.taskId as string;
			const record = tasks.get(taskId);
			if (!record) {
				reply = { jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown task' } };
			} else {
				cancelledIds.push(taskId);
				record.status = 'cancelled';
				record.statusMessage = 'cancelled on desktop';
				reply = {
					jsonrpc: '2.0',
					id,
					result: { ...record, ttlMs: 3_600_000 },
				};
			}
		} else {
			reply = { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method ${method}` } };
		}

		res.writeHead(200, { 'Content-Type': 'application/json' });
		res.end(JSON.stringify(reply));
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/mcp`,
		cancelledIds,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

describe('Mail F8e desktop WebDriver T-U1: live loam-titlebar indicator, loam-task-panel, Cancel, and plain-text statusMessage', () => {
	let desktop: Desktop | undefined;
	let fixture: DesktopTaskFixtureServer | undefined;
	let scratch = '';

	beforeAll(async () => {
		fixture = await startDesktopTaskFixture();
		scratch = await mkdtemp(join(tmpdir(), 'loam-desktop-tu1-'));
		const tokenFile = join(scratch, 'token');
		await writeFile(tokenFile, DESKTOP_TU1_BEARER, { mode: 0o600 });
		const pkgDir = join(scratch, 'mail-pkg');
		await mkdir(pkgDir, { recursive: true });
		await writeFile(
			join(pkgDir, 'loam-app.toml'),
			[
				'manifest_version = 4',
				'protocol = 1',
				'afd_contract = "1.0"',
				'',
				'[plugin]',
				'id = "mail"',
				'title = "Mail"',
				'version = "0.1.0"',
				'description = "Mail fixture for desktop WebDriver T-U1."',
				'kind = "mounted"',
				'domains = ["mail"]',
				'homepage = "https://afd.dev"',
				'',
				'[mount]',
				'prefix = "mail"',
				'transport = "http"',
				'',
				'[[mount.tools]]',
				'tool = "mail-sync"',
				'effects = ["plugin-state"]',
				'',
				'[[mount.tools]]',
				'tool = "mail-status"',
				'effects = ["inspect"]',
				'',
				'[app]',
				'scope_levels = ["workspace", "project"]',
				'',
			].join('\n')
		);
		const packed = await packApp(pkgDir);
		const deployment = [
			'deployment_version = 5',
			'',
			'[host]',
			'kind = "desktop"',
			'',
			'[identity]',
			'mode = "local"',
			'',
			'[apps.mail]',
			'app = "mail"',
			`package = ${JSON.stringify(packed)}`,
			'transport = "http"',
			`url = ${JSON.stringify(fixture.url)}`,
			`bearer_file = ${JSON.stringify(tokenFile)}`,
			'audience = "person"',
			'tasks = true',
			'',
			'[apps.mail.commands."mail-sync"]',
			'expose = { palette = true, agent = true }',
			'task_state = "mail-status"',
			'',
			'[apps.mail.commands."mail-status"]',
			'expose = { palette = true, agent = true }',
			'',
		].join('\n');
		desktop = await openDesktop({ deployment });
		await untilInstance(desktop, 'mail', 'ready');
	}, 240_000);

	afterAll(async () => {
		await desktop?.close();
		await fixture?.close();
		if (scratch) await rm(scratch, { recursive: true, force: true });
	});

	it('T-U1 (WebKitGTK): shows live indicator, renders HTML-like statusMessage strictly as plain text, and cancels cleanly', async () => {
		if (!desktop || !fixture) throw new Error('expected desktop and fixture');
		const live = desktop;

		const started = await live.call('task-start', { command: 'mail-sync', input: {} });
		expect(started.success, JSON.stringify(started.error)).toBe(true);

		// 1. Live <loam-titlebar> running indicator shows "Tasks 1 running".
		await expect
			.poll(
				() =>
					live.browser.execute(() => {
						const shell = document.querySelector('loam-shell');
						const bar = shell?.shadowRoot?.querySelector('loam-titlebar');
						const btn = bar?.shadowRoot?.querySelector<HTMLButtonElement>('button.tasks');
						return btn ? btn.getAttribute('aria-label') : null;
					}),
				{ timeout: 15_000 }
			)
			.toBe('Tasks 1 running');

		// 2. Click the indicator to open <loam-task-panel> and inspect the row + plain-text statusMessage.
		await live.browser.execute(() => {
			const shell = document.querySelector('loam-shell');
			const bar = shell?.shadowRoot?.querySelector('loam-titlebar');
			bar?.shadowRoot?.querySelector<HTMLButtonElement>('button.tasks')?.click();
		});

		const rowState = await expect
			.poll(
				() =>
					live.browser.execute(() => {
						const shell = document.querySelector('loam-shell');
						const panel = shell?.shadowRoot?.querySelector('loam-task-panel');
						const dialog = panel?.shadowRoot?.querySelector('dialog[open]');
						const row = dialog?.querySelector('li.task-card');
						if (!row) return null;
						const status = row.querySelector('.status-message');
						return {
							title: row.querySelector('.row-title')?.textContent?.trim() ?? '',
							badge: row.querySelector('.badge')?.textContent?.trim() ?? '',
							meta: row.querySelector('.meta')?.textContent?.trim() ?? '',
							statusText: status?.textContent?.trim() ?? '',
							statusChildren: status?.children.length ?? -1,
							xssFlag: (window as unknown as { __xss?: unknown }).__xss ?? null,
						};
					}),
				{ timeout: 15_000 }
			)
			.toEqual({
				title: 'Sync mail',
				badge: 'Running',
				meta: expect.stringContaining('Mail'),
				statusText: DESKTOP_TU1_MARKUP,
				statusChildren: 0,
				xssFlag: null,
			});
		void rowState;

		// 3. Click Cancel inside <loam-task-panel> -> calls task-cancel, badge becomes Cancelled, indicator drops to 0.
		await live.browser.execute(() => {
			const shell = document.querySelector('loam-shell');
			const panel = shell?.shadowRoot?.querySelector('loam-task-panel');
			panel?.shadowRoot?.querySelector<HTMLButtonElement>('button.cancel-action')?.click();
		});

		await expect
			.poll(
				() =>
					live.browser.execute(() => {
						const shell = document.querySelector('loam-shell');
						const panel = shell?.shadowRoot?.querySelector('loam-task-panel');
						const row = panel?.shadowRoot?.querySelector('li.task-card');
						return {
							badge: row?.querySelector('.badge')?.textContent?.trim() ?? '',
							cancelHidden:
								row?.querySelector<HTMLButtonElement>('button.cancel-action')?.hidden ?? false,
							runningTasks: (shell as unknown as { runningTasks?: number })?.runningTasks ?? -1,
						};
					}),
				{ timeout: 15_000 }
			)
			.toEqual({
				badge: 'Cancelled',
				cancelHidden: true,
				runningTasks: 0,
			});
		expect(fixture.cancelledIds).toHaveLength(1);
	});
});
