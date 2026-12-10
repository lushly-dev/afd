/**
 * @fileoverview Mail F8d hosted scenario fixture and `f8-hosted` seed (Mail tasks/spec.md §3 job 6, §12.1).
 *
 * Mounts a shared team fixture instance `work` with `tasks = true` for two workspace members,
 * `ada` and `bo`, each running in their own browser kernel over their own store.
 * The real HTTP relay (`@lushly-dev/loam-host`, including SHA-256 hashing, per-person ownership
 * enforcement, and the 8-running cap) is tested directly in `host/src/relay/route-tasks.test.ts`
 * (R-T1..R-T8) and end-to-end in `web/test/hosted/tasks.test.ts` (preserving the D162 `loam-hosted`
 * lane boundary).
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { type AppDefinitionV1, defineApp } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { createKernel } from '../src/kernel.js';
import type { MembershipV1 } from '../src/scope/access.js';
import { createFixedEnvironment } from '../src/testing.js';
import type { ServerCallAnswerV1 } from '../src/trust-records.js';
import type {
	KernelPorts,
	LoamKernel,
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountTransport,
} from '../src/types.js';
import type { SeededKernel } from './seeds.js';

const REBUILD_DURATION_MS = 90_000;
const RUN_BUDGET_MS = 3_600_000;
const RETENTION_MS = 3_600_000;
const POLL_INTERVAL_MS = 2_000;

const F8_WORK_MANIFEST = {
	manifest_version: 2,
	protocol: 1,
	plugin: {
		id: 'work',
		title: 'Work',
		version: '0.1.0',
		description: 'Shared team fixture instance serving MCP Tasks for f8-hosted.',
		kind: 'mounted',
		domains: ['work'],
	},
	mount: { prefix: 'work', transport: 'http' },
} as unknown as ManifestV5;

const F8_CONSOLE_MANIFEST = {
	manifest_version: 2,
	protocol: 1,
	plugin: {
		id: 'console',
		title: 'Console',
		version: '0.1.0',
		description: 'Plain app for inactive-caller directives.',
		kind: 'native',
		domains: ['console'],
	},
	native: { entry: 'dist/native.js' },
	app: { scope_levels: ['workspace', 'project'] },
	commands: [],
} as unknown as ManifestV5;

const F8_CONSOLE_DEFINITION: AppDefinitionV1 = defineApp({ sdk: 1, handlers: {} });

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const mountErr = (code: string) => Object.assign(new Error(code), { code });

interface WorkTask {
	taskId: string;
	createdAt: number;
	endsAt: number;
	cancelledAt?: number;
	finishedAt?: number;
}

/** Shared single-owner upstream fixture serving `work-index-rebuild` and `work-status`. */
function createF8HostedFixture(now: () => number) {
	let seq = 0;
	const tasks = new Map<string, WorkTask>();

	const catalog = [
		{
			name: 'work-index-rebuild',
			title: 'Rebuild work index',
			description: 'Rebuild the shared team search index.',
			mutation: true,
			task: 'optional' as const,
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		},
		{
			name: 'work-status',
			title: 'Work status',
			description: 'Read current index rebuild status.',
			mutation: false,
			inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		},
	];

	function evaluateTask(task: WorkTask): McpTaskState | undefined {
		const t = now();
		if (task.cancelledAt !== undefined) {
			if (t >= task.cancelledAt + RETENTION_MS) {
				tasks.delete(task.taskId);
				return undefined;
			}
			return {
				taskId: task.taskId,
				status: 'cancelled',
				statusMessage: 'index rebuild cancelled',
				createdAt: new Date(task.createdAt).toISOString(),
				lastUpdatedAt: new Date(task.cancelledAt).toISOString(),
				ttlMs: Math.max(0, task.cancelledAt - task.createdAt) + RETENTION_MS,
				pollIntervalMs: POLL_INTERVAL_MS,
			};
		}
		if (t >= task.endsAt) {
			task.finishedAt ??= task.endsAt;
			if (t >= task.finishedAt + RETENTION_MS) {
				tasks.delete(task.taskId);
				return undefined;
			}
			return {
				taskId: task.taskId,
				status: 'completed',
				statusMessage: 'index rebuilt (100%)',
				createdAt: new Date(task.createdAt).toISOString(),
				lastUpdatedAt: new Date(task.finishedAt).toISOString(),
				ttlMs: Math.max(0, task.finishedAt - task.createdAt) + RETENTION_MS,
				pollIntervalMs: POLL_INTERVAL_MS,
				result: asResult({ success: true, data: { work: 'index-rebuild', finished: true } }),
			};
		}
		const pct = Math.min(99, Math.floor(((t - task.createdAt) / REBUILD_DURATION_MS) * 100));
		return {
			taskId: task.taskId,
			status: 'working',
			statusMessage: `rebuilding index (${pct}%)`,
			createdAt: new Date(task.createdAt).toISOString(),
			lastUpdatedAt: new Date(t).toISOString(),
			ttlMs: RUN_BUDGET_MS + RETENTION_MS,
			pollIntervalMs: POLL_INTERVAL_MS,
		};
	}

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
		if (name === 'work-status') {
			const active = [...tasks.values()].some(
				(task) => task.cancelledAt === undefined && now() < task.endsAt
			);
			return asResult({ success: true, data: { running: active } });
		}
		if (name === 'work-index-rebuild') {
			return asResult({ success: true, data: { work: 'index-rebuild', queued: true } });
		}
		return asResult({
			success: false,
			error: { code: 'COMMAND_NOT_FOUND', message: `Unknown command '${name}'` },
		});
	}

	return {
		transport(): MountTransport {
			return {
				async connect() {
					return { protocolVersion: '2026-07-28' };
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
					if (cmd !== 'work-index-rebuild') {
						return { result: handleTool(name, args) };
					}
					const t = now();
					const taskId = `workup${String(++seq).padStart(18, '0')}`;
					tasks.set(taskId, {
						taskId,
						createdAt: t,
						endsAt: t + REBUILD_DURATION_MS,
					});
					const info: McpTaskInfo = {
						taskId,
						status: 'working',
						statusMessage: 'rebuilding index (0%)',
						createdAt: new Date(t).toISOString(),
						lastUpdatedAt: new Date(t).toISOString(),
						ttlMs: RUN_BUDGET_MS + RETENTION_MS,
						pollIntervalMs: POLL_INTERVAL_MS,
					};
					return { task: info };
				},
				async getTask(taskId) {
					const found = tasks.get(taskId);
					const state = found ? evaluateTask(found) : undefined;
					if (!state) throw mountErr('MOUNT_TASK_UNKNOWN');
					return state;
				},
				async cancelTask(taskId) {
					const found = tasks.get(taskId);
					const current = found ? evaluateTask(found) : undefined;
					if (!current) throw mountErr('MOUNT_TASK_UNKNOWN');
					if (found && (current.status === 'working' || current.status === 'input_required')) {
						found.cancelledAt = now();
					}
					return { status: 'cancelled', statusMessage: 'index rebuild cancelled' };
				},
				async close() {},
			};
		},
	};
}

/** Build the `f8-hosted` scenario seed (Mail tasks/spec.md §3 job 6, §12.1). */
export async function f8Hosted(): Promise<SeededKernel> {
	let clockMs = Date.parse('2026-12-08T09:00:00Z');
	const clock = () => clockMs;
	const fixture = createF8HostedFixture(clock);

	const roster: MembershipV1 = {
		mode: 'provider',
		members: new Map([
			['mock-user-ada@example.com', 'owner'],
			['mock-user-bo@example.com', 'member'],
		]),
		digest: 'f8-hosted-team',
	};

	const deployment: ProjectionV5 = {
		deployment_version: 5,
		generation: 'f8-hosted',
		workspace: { id: 'personal', name: 'Acme' },
		sandbox_origin: null,
		identity: {
			mode: 'provider',
			organization: 'acme',
			path: 'api/auth',
			methods: ['passkey'],
		},
		host: { kind: 'hosted' },
		apps: [
			{
				instance: 'work',
				app: 'work',
				package: 'apps/work/',
				order: 1,
				prefix: 'work',
				audience: 'team',
				transport: 'http',
				route: 'mounts/work/mcp',
				labels: 'per-part',
				tasks: true,
				expose: { agent: true, palette: true },
				commands: {
					'work-index-rebuild': {
						expose: { agent: true, palette: true },
						task_state: 'work-status',
					},
					'work-status': {
						expose: { agent: true, palette: true },
					},
				},
			} as never,
			{ instance: 'console', app: 'console', package: 'apps/console/', order: 2 },
		],
	};

	const manifests: Record<string, ManifestV5> = {
		work: F8_WORK_MANIFEST,
		console: F8_CONSOLE_MANIFEST,
	};

	const workspaceApps = [
		{ id: 'work', workspace: 'personal', listed: 'f8-hosted', overrides: {} },
		{ id: 'console', workspace: 'personal', listed: 'f8-hosted', overrides: {} },
	];

	const browsers = new Map<
		string,
		{ kernel: LoamKernel; store: MemoryAdapter; journal: MemoryJournalSink }
	>();

	async function openBrowser(personId: string) {
		const existing = browsers.get(personId);
		if (existing) return existing;
		const store = new MemoryAdapter();
		const journal = new MemoryJournalSink();
		const auth = new MockAuthAdapter({ clock: { now: clock } });
		await auth.signIn({
			method: 'credentials',
			email: personId.replace(/^mock-user-/, ''),
			password: 'dev',
		});

		const serverCall: NonNullable<KernelPorts['serverCall']> = async (
			req
		): Promise<ServerCallAnswerV1> => {
			if (req.command === 'trust-record-snapshot') {
				return {
					result: {
						success: true,
						data: {
							generation: 'f8-hosted-gen-1',
							projects: [],
							workspaceApps,
							agents: [],
						},
					},
					generation: 'f8-hosted-gen-1',
				};
			}
			return {
				result: {
					success: false,
					error: {
						code: 'SERVER_COMMAND_NOT_SERVED',
						message: `Not served in f8-hosted: ${req.command}`,
						suggestion: 'Use task-* commands',
					},
				},
			};
		};

		const ports: KernelPorts = {
			baseUrl: 'https://loam.test/',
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
				if (/\/apps\/console\//.test(url)) return F8_CONSOLE_DEFINITION;
				throw new Error(`No fixture native module for ${url}`);
			},
			openHandlerFrame() {
				throw new Error('No handler frames in f8-hosted');
			},
			serverCall,
			async mountTransport(entry) {
				if (entry.instance === 'work') return fixture.transport();
				throw new Error(`No fixture mount transport for ${entry.instance}`);
			},
		};

		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal,
			auth,
			environment: createFixedEnvironment(),
			host: 'browser',
			clock,
			deployment,
			ports,
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['passkey'],
			},
			membership: roster,
		});
		await kernel.call('shell-info-get');
		await kernel.startInstances();
		const opened = { kernel, store, journal };
		browsers.set(personId, opened);
		return opened;
	}

	const ada = await openBrowser('mock-user-ada@example.com');

	return {
		kernel: ada.kernel,
		journal: ada.journal,
		store: ada.store,
		deployment,
		setClock(ms: number) {
			clockMs = ms;
		},
		async person(short: string) {
			const email = short.includes('@') ? short : `mock-user-${short}@example.com`;
			const opened = await openBrowser(email);
			return opened.kernel;
		},
		async dispose() {
			for (const entry of [...browsers.values()].reverse()) {
				await entry.kernel.dispose();
			}
		},
	};
}
