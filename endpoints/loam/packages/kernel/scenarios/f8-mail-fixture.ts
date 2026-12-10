/**
 * @fileoverview Mail F8 scenario fixture and `f8-base` seed (Mail tasks/spec.md §9.2–§9.3).
 *
 * Mounts `mail` over an in-process `MountTransportV4` serving MCP Tasks on the scenario's clock:
 * - `mail-sync` (`task: 'optional'`, mutation, `expose: { agent: true, palette: true }`, `task_state: 'mail-status'`):
 *   a 90 s pass reporting `account <N>: <headers> of 2000 headers` every 30 s, run budget 1 h, retention 1 h after
 *   finish, `pollIntervalMs: 2000`. Direct calls return immediately `{ work: 'sync', queued: true }` and join an
 *   active pass for the same account; cancelling withdraws the task's request and stops the pass unless another
 *   request waits on it (when it keeps running and `statusMessage` says the pass goes on).
 * - `mail-status` (read, `expose: { agent: true, palette: true, apps: true }`)
 * - `mail-draft-send` (held `approval: 'required'`, `task: 'never'`, `expose: { agent: true, apps: true }`, preview `mail-draft-show`)
 * - `mail-draft-show` (read, `expose: { agent: true, palette: true, apps: true }`)
 *
 * Also installs `mailapp` with a `[[calls]]` table naming `mail-status` (NOT `mail-sync`), so `mailapp` reaches
 * `task-*` and `mail-status` without permission to start `mail-sync` (spec §9.2, job 5).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { type AppDefinitionV1, defineApp, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { createKernel } from '../src/kernel.js';
import { createFixedEnvironment } from '../src/testing.js';
import type {
	KernelPorts,
	LoamKernel,
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountTransport,
} from '../src/types.js';
import type { SeededKernel } from './seeds.js';

const PASS_DURATION_MS = 90_000;
const RUN_BUDGET_MS = 3_600_000;
const RETENTION_MS = 3_600_000;
const POLL_INTERVAL_MS = 2_000;

export const F8_MAIL_MANIFEST = {
	manifest_version: 2,
	protocol: 1,
	plugin: {
		id: 'mail',
		title: 'Mail',
		version: '0.1.0',
		description: 'Fixture mail engine serving MCP Tasks for F8 scenarios.',
		kind: 'mounted',
		domains: ['mail'],
	},
	mount: { prefix: 'mail', transport: 'http' },
} as unknown as ManifestV5;

export const F8_MAILAPP_MANIFEST = {
	manifest_version: 3,
	protocol: 1,
	plugin: {
		id: 'mailapp',
		title: 'Mail App',
		version: '0.1.0',
		description: 'Fixture native mail app for F8 scenarios.',
		kind: 'native',
		domains: ['mailapp'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	grants: [{ name: 'calls', reason: 'Reads mail engine status.' }],
	calls: [{ app: 'mail', commands: ['mail-status'] }],
	commands: [
		{
			name: 'mailapp-ping',
			title: 'Ping',
			description: 'Health read for mailapp.',
			effects: ['inspect'],
			input_schema: { type: 'object', properties: {}, additionalProperties: false },
		},
	],
} as unknown as ManifestV5;

export const F8_MAILAPP_DEFINITION: AppDefinitionV1 = defineApp({
	sdk: 1,
	handlers: {
		'mailapp-ping': async () => success({ ok: true }),
	},
});

export const F8_CONSOLE_MANIFEST = {
	manifest_version: 2,
	protocol: 1,
	plugin: {
		id: 'console',
		title: 'Console',
		version: '0.1.0',
		description: 'Plain app opened for inactive-caller scenario steps.',
		kind: 'native',
		domains: ['console'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	commands: [],
} as unknown as ManifestV5;

export const F8_CONSOLE_DEFINITION: AppDefinitionV1 = defineApp({
	sdk: 1,
	handlers: {},
});

interface SyncPass {
	account: number;
	startedAt: number;
	endsAt: number;
	directJoined: boolean;
	stopped: boolean;
}

interface FixtureTask {
	taskId: string;
	account: number;
	createdAt: number;
	pass: SyncPass;
	cancelledAt?: number;
	cancelMessage?: string;
	finishedAt?: number;
}

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const mountErr = (code: string) => Object.assign(new Error(code), { code });

export interface F8MailFixture {
	transport(): MountTransport;
	restart(): void;
}

export function createF8MailFixture(now: () => number): F8MailFixture {
	let seq = 0;
	let tasks = new Map<string, FixtureTask>();
	let activePass: SyncPass | null = null;
	let lastPass: { account: number; outcome: string; finishedAt: number } | null = null;

	function settlePass(): void {
		const t = now();
		if (activePass && !activePass.stopped && t >= activePass.endsAt) {
			lastPass = {
				account: activePass.account,
				outcome: 'ok',
				finishedAt: activePass.endsAt,
			};
			activePass = null;
		}
	}

	function statusMessageFor(pass: SyncPass, t: number): string {
		const elapsed = Math.max(0, t - pass.startedAt);
		const step = Math.min(3, Math.floor(elapsed / 30_000));
		const headers = Math.min(2000, step * 650);
		return `account ${pass.account}: ${headers} of 2000 headers`;
	}

	function evaluateTask(task: FixtureTask): McpTaskState | undefined {
		settlePass();
		const t = now();
		if (task.cancelledAt !== undefined) {
			if (t >= task.cancelledAt + RETENTION_MS) {
				tasks.delete(task.taskId);
				return undefined;
			}
			return {
				taskId: task.taskId,
				status: 'cancelled',
				...(task.cancelMessage !== undefined ? { statusMessage: task.cancelMessage } : {}),
				createdAt: new Date(task.createdAt).toISOString(),
				lastUpdatedAt: new Date(task.cancelledAt).toISOString(),
				ttlMs: Math.max(0, task.cancelledAt - task.createdAt) + RETENTION_MS,
				pollIntervalMs: POLL_INTERVAL_MS,
			};
		}
		if (t >= task.pass.endsAt) {
			task.finishedAt ??= task.pass.endsAt;
			if (t >= task.finishedAt + RETENTION_MS) {
				tasks.delete(task.taskId);
				return undefined;
			}
			return {
				taskId: task.taskId,
				status: 'completed',
				statusMessage: `account ${task.account}: 2000 of 2000 headers`,
				createdAt: new Date(task.createdAt).toISOString(),
				lastUpdatedAt: new Date(task.finishedAt).toISOString(),
				ttlMs: Math.max(0, task.finishedAt - task.createdAt) + RETENTION_MS,
				pollIntervalMs: POLL_INTERVAL_MS,
				result: asResult({
					success: true,
					data: { work: 'sync', account: task.account, finished: true, outcome: 'ok' },
				}),
			};
		}
		return {
			taskId: task.taskId,
			status: 'working',
			statusMessage: statusMessageFor(task.pass, t),
			createdAt: new Date(task.createdAt).toISOString(),
			lastUpdatedAt: new Date(t).toISOString(),
			ttlMs: RUN_BUDGET_MS + RETENTION_MS,
			pollIntervalMs: POLL_INTERVAL_MS,
		};
	}

	function ensurePass(account: number, direct: boolean): SyncPass {
		settlePass();
		if (activePass && !activePass.stopped && activePass.account === account) {
			if (direct) activePass.directJoined = true;
			return activePass;
		}
		const t = now();
		const pass: SyncPass = {
			account,
			startedAt: t,
			endsAt: t + PASS_DURATION_MS,
			directJoined: direct,
			stopped: false,
		};
		activePass = pass;
		return pass;
	}

	const catalog = [
		{
			name: 'mail-sync',
			title: 'Sync mail',
			description: 'Sync an account with its IMAP server.',
			mutation: true,
			task: 'optional' as const,
			inputSchema: {
				type: 'object',
				properties: { account: { type: 'integer' } },
				additionalProperties: false,
			},
		},
		{
			name: 'mail-status',
			title: 'Mail status',
			description: 'Read current sync state and last sync outcome.',
			mutation: false,
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		},
		{
			name: 'mail-draft-send',
			title: 'Send draft',
			description: 'Send a draft message (requires person approval).',
			mutation: true,
			approval: 'required' as const,
			task: 'never' as const,
			inputSchema: {
				type: 'object',
				properties: { draft: { type: 'integer' }, revision: { type: 'integer' } },
				required: ['draft', 'revision'],
				additionalProperties: false,
			},
		},
		{
			name: 'mail-draft-show',
			title: 'Show draft',
			description: 'Read a draft message.',
			mutation: false,
			inputSchema: {
				type: 'object',
				properties: { draft: { type: 'integer' }, revision: { type: 'integer' } },
				required: ['draft'],
				additionalProperties: false,
			},
		},
	];

	function handleTool(name: string, args: unknown): McpToolCallResult {
		const input = (typeof args === 'object' && args !== null ? args : {}) as Record<
			string,
			unknown
		>;
		if (name === 'afd-help') {
			return asResult({
				success: true,
				data: {
					toolStrategy: 'hybrid',
					firstClassTools: catalog.map((c) => c.name),
					commands: catalog.map((c) => ({ name: c.name, description: c.description })),
				},
			});
		}
		if (name === 'afd-detail') {
			const asked = Array.isArray(input.command) ? input.command : [];
			return asResult({
				success: true,
				data: asked.map((cmd) => {
					const found = catalog.find((c) => c.name === cmd);
					return found ? { ...found, found: true, callable: true } : { name: cmd, found: false };
				}),
			});
		}
		if (name === 'afd-call') {
			return handleTool(String(input.command ?? ''), input.input);
		}
		if (name === 'mail-status') {
			settlePass();
			return asResult({
				success: true,
				data: {
					work: {
						sync: {
							running: activePass && !activePass.stopped ? { account: activePass.account } : null,
							last: lastPass ? { account: lastPass.account, outcome: lastPass.outcome } : null,
						},
					},
				},
			});
		}
		if (name === 'mail-sync') {
			const account = typeof input.account === 'number' ? input.account : 1;
			ensurePass(account, true);
			return asResult({
				success: true,
				data: { work: 'sync', account, queued: true },
			});
		}
		if (name === 'mail-draft-show') {
			return asResult({
				success: true,
				data: { draft: input.draft ?? 1, revision: input.revision ?? 1, subject: 'Draft' },
			});
		}
		if (name === 'mail-draft-send') {
			return asResult({
				success: false,
				error: { code: 'APPROVAL_REQUIRED', message: 'Needs approval' },
			});
		}
		return asResult({
			success: false,
			error: { code: 'COMMAND_NOT_FOUND', message: `Unknown command '${name}'` },
		});
	}

	const transport = (): MountTransport => ({
		async connect() {
			return { protocolVersion: '2026-07-28', approvals: true };
		},
		async listTools() {
			return [];
		},
		async callTool(name, args) {
			return handleTool(name, args);
		},
		async callToolAsTask(name, args) {
			const cmd =
				name === 'afd-call' && typeof args === 'object' && args !== null
					? String((args as { command?: unknown }).command ?? '')
					: name;
			const cmdInput =
				name === 'afd-call' && typeof args === 'object' && args !== null
					? ((args as { input?: unknown }).input ?? {})
					: args;
			if (cmd !== 'mail-sync') {
				return { result: handleTool(cmd, cmdInput) };
			}
			const parsed = (typeof cmdInput === 'object' && cmdInput !== null ? cmdInput : {}) as {
				account?: unknown;
			};
			const account = typeof parsed.account === 'number' ? parsed.account : 1;
			const pass = ensurePass(account, false);
			const t = now();
			const taskId = `upstream${String(++seq).padStart(18, '0')}`;
			const record: FixtureTask = { taskId, account, createdAt: t, pass };
			tasks.set(taskId, record);
			const info: McpTaskInfo = {
				taskId,
				status: 'working',
				statusMessage: statusMessageFor(pass, t),
				createdAt: new Date(t).toISOString(),
				lastUpdatedAt: new Date(t).toISOString(),
				ttlMs: RUN_BUDGET_MS + RETENTION_MS,
				pollIntervalMs: POLL_INTERVAL_MS,
			};
			return { task: info };
		},
		async getTask(taskId) {
			const found = tasks.get(taskId);
			if (!found) throw mountErr('MOUNT_TASK_UNKNOWN');
			const state = evaluateTask(found);
			if (!state) throw mountErr('MOUNT_TASK_UNKNOWN');
			return state;
		},
		async cancelTask(taskId) {
			const found = tasks.get(taskId);
			if (!found) throw mountErr('MOUNT_TASK_UNKNOWN');
			const current = evaluateTask(found);
			if (!current) throw mountErr('MOUNT_TASK_UNKNOWN');
			if (current.status !== 'working' && current.status !== 'input_required') {
				return {};
			}
			const t = now();
			found.cancelledAt = t;
			if (found.pass.directJoined) {
				found.cancelMessage = `account ${found.account}: cancelled; pass goes on for another request`;
			} else {
				found.pass.stopped = true;
				if (activePass === found.pass) activePass = null;
				found.cancelMessage = `account ${found.account}: pass stopped`;
			}
			return {};
		},
		async close() {},
	});

	return {
		transport,
		restart() {
			// Engine restarts: in-memory task store is empty; work state settles or stops.
			settlePass();
			tasks = new Map();
			if (activePass) {
				activePass.stopped = true;
				activePass = null;
			}
		},
	};
}

/** Build the `f8-base` scenario seed (spec §9.2–§9.3). */
export async function f8Base(personId: string): Promise<SeededKernel> {
	let clockMs = Date.parse('2026-12-08T09:00:00Z');
	const clock = () => clockMs;
	const store = new MemoryAdapter();
	const journal = new MemoryJournalSink();
	const fixture = createF8MailFixture(clock);

	const deployment: ProjectionV5 = {
		deployment_version: 5,
		generation: 'f8-base',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: null,
		identity: { mode: 'local' },
		host: { kind: 'desktop' },
		apps: [
			{
				instance: 'mail',
				app: 'mail',
				package: 'apps/mail/',
				order: 1,
				prefix: 'mail',
				audience: 'person',
				transport: 'http',
				route: 'mounts/mail/mcp',
				labels: 'per-part',
				approvals: 'shell',
				tasks: true,
				expose: { agent: true, palette: true },
				commands: {
					'mail-sync': {
						expose: { agent: true, palette: true },
						task_state: 'mail-status',
					},
					'mail-status': {
						expose: { agent: true, palette: true, apps: true },
					},
					'mail-draft-send': {
						expose: { agent: true, apps: true },
						preview: { command: 'mail-draft-show', input: ['draft', 'revision'] },
					},
					'mail-draft-show': {
						expose: { agent: true, palette: true, apps: true },
					},
				},
			} as never,
			{ instance: 'mailapp', app: 'mailapp', package: 'apps/mailapp/', order: 2 },
			{ instance: 'console', app: 'console', package: 'apps/console/', order: 3 },
		],
	};

	const manifests: Record<string, ManifestV5> = {
		mail: F8_MAIL_MANIFEST,
		mailapp: F8_MAILAPP_MANIFEST,
		console: F8_CONSOLE_MANIFEST,
	};
	const definitions: Record<string, AppDefinitionV1> = {
		mailapp: F8_MAILAPP_DEFINITION,
		console: F8_CONSOLE_DEFINITION,
	};

	const ports: KernelPorts = {
		baseUrl: 'http://loam.test/',
		async fetchJson(url) {
			const match = /\/apps\/([^/]+)\/app-manifest\.json$/.exec(url);
			const manifest = match?.[1] ? manifests[match[1]] : undefined;
			if (!manifest) throw new Error(`No fixture manifest for ${url}`);
			return structuredClone(manifest);
		},
		async fetchText(url) {
			throw new Error(`No fixture text for ${url}`);
		},
		async importNative(url) {
			const match = /\/apps\/([^/]+)\//.exec(url);
			const def = match?.[1] ? definitions[match[1]] : undefined;
			if (!def) throw new Error(`No fixture native module for ${url}`);
			return def;
		},
		openHandlerFrame() {
			throw new Error('No handler frames in f8-base');
		},
		async mountTransport(entry) {
			if (entry.instance === 'mail') return fixture.transport();
			throw new Error(`No fixture mount transport for ${entry.instance}`);
		},
	};

	async function bootOne(): Promise<{ kernel: LoamKernel; auth: MockAuthAdapter }> {
		const auth = new MockAuthAdapter();
		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock,
			deployment,
			ports,
		});
		await kernel.call('auth-sign-in', {
			provider: 'credentials',
			credentials: { email: personId, password: 'dev' },
		});
		await kernel.startInstances();
		return { kernel, auth };
	}

	let current = await bootOne();
	const setAutonomy = await current.kernel.call('autonomy-set', {
		level: 'workspace',
		instance: 'mail',
		command: 'mail-sync',
		mode: 'act',
	});
	if (!setAutonomy.success) {
		throw new Error(`f8-base autonomy-set failed: ${JSON.stringify(setAutonomy.error)}`);
	}

	const seeded: SeededKernel = {
		get kernel() {
			return current.kernel;
		},
		journal,
		store,
		deployment,
		ports,
		get auth() {
			return current.auth;
		},
		setClock(ms: number) {
			clockMs = ms;
		},
		async reload() {
			await current.kernel.dispose();
			current = await bootOne();
		},
		async restart(instance: string) {
			if (instance !== 'mail')
				throw new Error(`f8-base cannot restart unknown instance '${instance}'`);
			fixture.restart();
		},
		async dispose() {
			await current.kernel.dispose();
		},
	};
	return seeded;
}
