/**
 * @fileoverview Kernel unit tests for Mail step F8c (tasks/spec.md §12.3, T-K1 through T-K13).
 *
 * Exercises MCP Tasks in the kernel with a controllable in-process fixture lane:
 * - T-K1: §6.3 decision order, named-command autonomy vs `shell/*`, destructive confirmation, no request/confirm on ineligible
 * - T-K2: `starting` before request, `working` before answer, `tsk_<26 base32>`, 60 s starting -> unreadable, upstream id secrecy
 * - T-K3: Owner matrix (person, shell-agent, agt_* agent member, specialist, app), identical NOT_FOUND, removed-from-project
 * - T-K4: Poller `max(pollIntervalMs, 2 s)`, backoff to 30 s, visibility pause, `task-get` inside `pollIntervalMs`
 * - T-K5: Deadlines (`getTask`/`cancelTask` 10 s, `callToolAsTask` 60 s), silent fixture -> `MOUNT_TIMEOUT`, record unchanged
 * - T-K6: `required` direct call -> `MOUNT_TASK_REQUIRED` -> `HOST_LOAM_TASK_REQUIRED` with recovery; via `task-start` runs
 * - T-K7: `-32602` -> `MOUNT_TASK_UNKNOWN`, running -> unreadable, read finished -> `HOST_LOAM_TASK_RESULT_GONE`, expiry bounds
 * - T-K8: 9th running on one instance -> `RATE_LIMITED`; 33rd with none finished -> `RATE_LIMITED`; 33rd evicts oldest finished; instance `RATE_LIMITED` passes through
 * - T-K9: Completed result labels/taint/depth/tokens; `failed` -> `MOUNT_RESULT_INVALID`; `statusMessage` taints copilot context
 * - T-K10: Inline call to `optional` command outside `task-start` declares NO tasks extension
 * - T-K11: `task-settle` journaled once per record; projects `mount-mutated` for mutations, nothing for reads; replay parity
 * - T-K12: Exposure (palette, app with/without `[[calls]]`, worker claiming `task` domain refused, an agent outside Loam)
 * - T-K13: Catalog (`afd-detail` `task` in `CatalogCommandV1` & `CommandSummary` with `taskState`, `mail-sync` exposure, legacy catalog, plain MCP)
 */

import { createHash } from 'node:crypto';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, type JournalEntry, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, PackManifestV1, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { readManifest } from '@lushly-dev/loam-manifest/validate';
import { type AppDefinitionV1, defineApp, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInboundDispatcher, DESKTOP_MCP_COMMANDS } from '../inbound/index.js';
import { createKernel, createKernelParts } from '../kernel.js';
import type { AgentMemberV1, ProjectV1 } from '../scope/records.js';
import { AGENT_MEMBER_TABLE } from '../scope/tables.js';
import { createFixedEnvironment, replayKernel } from '../testing.js';
import type {
	CommandSummary,
	KernelPorts,
	LoamKernel,
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountTransport,
} from '../types.js';
import { createTaskPoller } from './task-poller.js';
import { type StoredTaskV1, TASK_TABLE, type TaskRecordV1 } from './tasks.js';

const ADA = 'mock-user-ada@example.com';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const mountErr = (code: string) => Object.assign(new Error(code), { code });

interface FixtureTool {
	name: string;
	mutation: boolean;
	destructive?: boolean;
	approval?: 'required';
	task?: 'optional' | 'required' | 'never';
	inputSchema?: Record<string, unknown>;
}

interface FixtureLogEntry {
	kind: 'callTool' | 'callToolAsTask' | 'getTask' | 'cancelTask';
	name: string;
	args?: unknown;
	meta?: Record<string, unknown>;
}

interface ControlledFixture {
	log: FixtureLogEntry[];
	tasks: Map<string, McpTaskState>;
	transport: MountTransport;
	onCallToolAsTask?: (
		name: string,
		args: unknown,
		signal?: AbortSignal,
		meta?: Record<string, unknown>
	) => Promise<{ task: McpTaskInfo } | { result: McpToolCallResult }>;
	onGetTask?: (taskId: string, signal?: AbortSignal) => Promise<McpTaskState>;
	onCancelTask?: (
		taskId: string,
		signal?: AbortSignal
	) => Promise<Partial<McpTaskState> | undefined>;
	onCallTool?: (
		name: string,
		args: unknown,
		signal?: AbortSignal,
		meta?: Record<string, unknown>
	) => Promise<McpToolCallResult>;
}

function createControlledFixture(
	tools: FixtureTool[],
	options: {
		protocolVersion?: string;
		approvals?: true;
		plainMcp?: boolean;
		noTaskMethods?: boolean;
		now: () => number;
	}
): ControlledFixture {
	let seq = 0;
	const log: FixtureLogEntry[] = [];
	const tasks = new Map<string, McpTaskState>();

	const fixture: ControlledFixture = {
		log,
		tasks,
		transport: undefined as unknown as MountTransport,
	};

	const baseTransport: MountTransport = {
		async connect() {
			return {
				protocolVersion: options.protocolVersion ?? '2026-07-28',
				...(options.approvals ? { approvals: true as const } : {}),
			};
		},
		async listTools() {
			if (!options.plainMcp) return [];
			return tools.map((t) => ({
				name: t.name,
				description: `Plain MCP ${t.name}`,
				inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
			}));
		},
		async callTool(name, args, signal, meta) {
			if (name === 'afd-help') {
				if (options.plainMcp) {
					return asResult({ success: false, error: { code: 'COMMAND_NOT_FOUND', message: 'no' } });
				}
				return asResult({
					success: true,
					data: {
						toolStrategy: 'hybrid',
						firstClassTools: tools.map((t) => t.name),
						commands: tools.map((t) => ({ name: t.name, description: `Tool ${t.name}` })),
					},
				});
			}
			if (name === 'afd-detail') {
				const asked = Array.isArray((args as { command?: unknown })?.command)
					? (args as { command: string[] }).command
					: [];
				return asResult({
					success: true,
					data: asked.map((cmd) => {
						const found = tools.find((t) => t.name === cmd);
						if (!found) return { name: cmd, found: false };
						return {
							name: found.name,
							title: found.name,
							description: `Tool ${found.name}`,
							mutation: found.mutation,
							...(found.destructive ? { destructive: true } : {}),
							...(found.approval ? { approval: found.approval } : {}),
							...(found.task ? { task: found.task } : {}),
							inputSchema: found.inputSchema ?? {
								type: 'object',
								properties: {
									account: { type: 'integer' },
									space: { type: 'string' },
								},
							},
							found: true,
							callable: true,
						};
					}),
				});
			}
			log.push({ kind: 'callTool', name, args, ...(meta ? { meta } : {}) });
			if (fixture.onCallTool) return fixture.onCallTool(name, args, signal, meta);
			const tool = tools.find((t) => t.name === name);
			if (tool?.task === 'required') throw mountErr('MOUNT_TASK_REQUIRED');
			return asResult({ success: true, data: { ok: true, direct: name, args } });
		},
		...(options.noTaskMethods
			? {}
			: {
					async callToolAsTask(
						name: string,
						args: unknown,
						signal?: AbortSignal,
						meta?: Record<string, unknown>
					) {
						log.push({ kind: 'callToolAsTask', name, args, ...(meta ? { meta } : {}) });
						if (fixture.onCallToolAsTask) {
							return fixture.onCallToolAsTask(name, args, signal, meta);
						}
						const taskId = `up_secret_${String(++seq).padStart(16, '0')}`;
						const t = options.now();
						const info: McpTaskInfo = {
							taskId,
							status: 'working',
							statusMessage: `running ${name}`,
							createdAt: new Date(t).toISOString(),
							lastUpdatedAt: new Date(t).toISOString(),
							ttlMs: 3_600_000,
							pollIntervalMs: 2_000,
						};
						tasks.set(taskId, { ...info });
						return { task: info };
					},
					async getTask(taskId: string, signal?: AbortSignal) {
						log.push({ kind: 'getTask', name: taskId });
						if (fixture.onGetTask) return fixture.onGetTask(taskId, signal);
						const found = tasks.get(taskId);
						if (!found) throw mountErr('MOUNT_TASK_UNKNOWN');
						return structuredClone(found);
					},
					async cancelTask(taskId: string, signal?: AbortSignal) {
						log.push({ kind: 'cancelTask', name: taskId });
						if (fixture.onCancelTask) return fixture.onCancelTask(taskId, signal);
						const found = tasks.get(taskId);
						if (!found) throw mountErr('MOUNT_TASK_UNKNOWN');
						tasks.set(taskId, { ...found, status: 'cancelled' });
						return {};
					},
				}),
		async close() {},
	};

	fixture.transport = baseTransport;
	return fixture;
}

const DEFAULT_TOOLS: FixtureTool[] = [
	{ name: 'mail-sync', mutation: true, task: 'optional' },
	{ name: 'mail-read-long', mutation: false, task: 'optional' },
	{ name: 'mail-purge', mutation: true, destructive: true, task: 'optional' },
	{ name: 'mail-required', mutation: true, task: 'required' },
	{ name: 'mail-status', mutation: false },
	{ name: 'mail-held', mutation: true, approval: 'required', task: 'optional' },
	{ name: 'mail-previewed', mutation: true, task: 'optional' },
	{ name: 'mail-never', mutation: true, task: 'never' },
	{ name: 'mail-hidden', mutation: true, task: 'optional' },
];

interface HarnessOptions {
	tools?: FixtureTool[];
	tasksFlag?: boolean;
	labels?: 'whole' | 'per-part';
	approvals?: 'none' | 'shell';
	projects?: string[];
	callerIdentity?: string[];
	space?: Record<string, string>;
	protocolVersion?: string;
	plainMcp?: boolean;
	noTaskMethods?: boolean;
	omitMailSyncOverride?: boolean;
	provider?: boolean;
	store?: MemoryAdapter;
	journal?: MemoryJournalSink;
	clock?: () => number;
	extraProjects?: ProjectV1[];
	agentMembers?: AgentMemberV1[];
	withUnprivilegedApp?: boolean;
	withCopilot?: boolean;
	copilotRunner?: import('../copilot/types.js').CopilotRunnerV1;
	withPackSpecialist?: {
		id: string;
		tools: Array<{ tool: string; instance: string; app: string }>;
	};
}

const disposers: Array<() => Promise<void>> = [];

afterEach(async () => {
	while (disposers.length > 0) {
		await disposers.pop()?.();
	}
	vi.useRealTimers();
});

/** The id of a `mail-sync` task started now. */
async function started(h: Awaited<ReturnType<typeof bootHarness>>): Promise<string> {
	const made = await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
		command: 'mail-sync',
		input: {},
	});
	expect(made.success, JSON.stringify(made.error)).toBe(true);
	return (made.data as { task: TaskRecordV1 }).task.id;
}

async function bootHarness(opts: HarnessOptions = {}) {
	let clockMs = Date.parse('2026-12-08T09:00:00Z');
	const clock = opts.clock ?? (() => clockMs);
	const store = opts.store ?? new MemoryAdapter();
	const journal = opts.journal ?? new MemoryJournalSink();
	const fixture = createControlledFixture(opts.tools ?? DEFAULT_TOOLS, {
		protocolVersion: opts.protocolVersion ?? '2026-07-28',
		...(opts.approvals === 'shell' ? { approvals: true as const } : {}),
		plainMcp: opts.plainMcp === true,
		noTaskMethods: opts.noTaskMethods === true,
		now: clock,
	});

	for (const project of opts.extraProjects ?? []) {
		await store.create('project', project);
	}
	for (const member of opts.agentMembers ?? []) {
		await store.create(AGENT_MEMBER_TABLE, member);
	}

	const mailManifest = {
		manifest_version: 2,
		protocol: 1,
		plugin: {
			id: 'mail',
			title: 'Mail',
			version: '0.1.0',
			description: 'Fixture mail mount.',
			kind: 'mounted',
			domains: ['mail'],
		},
		mount: { prefix: 'mail', transport: 'http' },
	} as unknown as ManifestV5;

	const grantedAppManifest = {
		manifest_version: 3,
		protocol: 1,
		plugin: {
			id: 'callerapp',
			title: 'Caller App',
			version: '0.1.0',
			description: 'Native app with [[calls]] grant.',
			kind: 'native',
			domains: ['callerapp'],
		},
		native: { entry: 'dist/native.js' },
		app: { scope_levels: ['workspace', 'project'] },
		grants: [{ name: 'calls', reason: 'Starts mail sync.' }],
		calls: [{ app: 'mail', commands: ['mail-sync', 'mail-status'] }],
		commands: [
			{
				name: 'callerapp-noop',
				title: 'Noop',
				description: 'Native app command.',
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
	} as unknown as ManifestV5;

	const plainAppManifest = {
		manifest_version: 3,
		protocol: 1,
		plugin: {
			id: 'plainapp',
			title: 'Plain App',
			version: '0.1.0',
			description: 'Native app without [[calls]].',
			kind: 'native',
			domains: ['plainapp'],
		},
		native: { entry: 'dist/native.js' },
		app: { scope_levels: ['workspace', 'project'] },
		commands: [
			{
				name: 'plainapp-noop',
				title: 'Noop',
				description: 'Plain app command.',
				effects: ['inspect'],
				input_schema: { type: 'object', properties: {}, additionalProperties: false },
			},
		],
	} as unknown as ManifestV5;

	const commandsOverride: Record<string, unknown> = {
		...(opts.omitMailSyncOverride
			? {}
			: {
					'mail-sync': {
						expose: { agent: true, palette: true, apps: true },
						task_state: 'mail-status',
					},
				}),
		'mail-read-long': {
			expose: { agent: true, palette: true },
			task_state: 'mail-status',
		},
		'mail-purge': {
			expose: { agent: true, palette: true },
			task_state: 'mail-status',
		},
		'mail-required': {
			expose: { agent: true, palette: true },
			task_state: 'mail-status',
		},
		'mail-status': {
			expose: { agent: true, palette: true, apps: true },
		},
		'mail-held': {
			expose: { agent: true, palette: true },
		},
		'mail-previewed': {
			expose: { agent: true, palette: true },
			preview: { command: 'mail-status', input: ['account'] },
		},
		'mail-never': {
			expose: { agent: true, palette: true },
		},
		'mail-hidden': {
			expose: { agent: false, palette: false },
		},
	};

	const packData = opts.withPackSpecialist
		? (() => {
				const manifest: PackManifestV1 = {
					pack_version: 1,
					id: 'f8-pack',
					title: 'F8 Pack',
					version: '1.0.0',
					description: 'Pack for T-K1/T-K3 specialist checks.',
					bundleSha256: 'b'.repeat(64),
					skills: [],
					commands: [],
					specialists: [
						{
							id: opts.withPackSpecialist.id,
							title: 'F8 Specialist',
							description: 'Test specialist.',
							instructions: 'Use declared tools.',
							tools: opts.withPackSpecialist.tools,
							budget: { calls: 10, rounds: 4 },
						},
					],
					candidateConnectors: [],
				};
				const raw = `${JSON.stringify(manifest, null, '\t')}\n`;
				const sha = createHash('sha256').update(raw).digest('hex');
				return { raw, sha };
			})()
		: undefined;

	const deployment: ProjectionV5 = {
		deployment_version: 5,
		generation: 'tasks-test',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: null,
		identity: opts.provider
			? { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] }
			: { mode: 'local' },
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
				labels: opts.labels ?? 'per-part',
				approvals: opts.approvals ?? 'none',
				...(opts.tasksFlag !== false ? { tasks: true } : {}),
				...(opts.projects ? { projects: opts.projects } : {}),
				...(opts.callerIdentity ? { caller_identity: opts.callerIdentity } : {}),
				...(opts.space ? { space: opts.space } : {}),
				expose: { agent: true, palette: true },
				commands: commandsOverride,
			} as never,
			{ instance: 'callerapp', app: 'callerapp', package: 'apps/callerapp/', order: 2 },
			...(opts.withUnprivilegedApp
				? [{ instance: 'plainapp', app: 'plainapp', package: 'apps/plainapp/', order: 3 }]
				: []),
		],
		...(packData
			? {
					packs: [
						{
							id: 'f8-pack',
							title: 'F8 Pack',
							version: '1.0.0',
							bundleSha256: 'b'.repeat(64),
							manifestSha256: packData.sha,
							enabled: true,
							scopeLevels: ['workspace', 'project'],
							package: 'packs/f8-pack/',
						},
					],
				}
			: {}),
	};

	const manifests: Record<string, ManifestV5> = {
		mail: mailManifest,
		callerapp: grantedAppManifest,
		plainapp: plainAppManifest,
	};
	const defs: Record<string, AppDefinitionV1> = {
		callerapp: defineApp({
			sdk: 1,
			handlers: { 'callerapp-noop': async () => success({ ok: true }) },
		}),
		plainapp: defineApp({
			sdk: 1,
			handlers: { 'plainapp-noop': async () => success({ ok: true }) },
		}),
	};

	const ports: KernelPorts = {
		baseUrl: 'http://loam.test/',
		async fetchJson(url) {
			const match = /\/apps\/([^/]+)\/app-manifest\.json$/.exec(url);
			const found = match?.[1] ? manifests[match[1]] : undefined;
			if (!found) throw new Error(`Missing manifest ${url}`);
			return structuredClone(found);
		},
		async fetchText(url) {
			if (packData && url.endsWith('/packs/f8-pack/pack-manifest.json')) return packData.raw;
			throw new Error('no text');
		},
		async fetchBytes(url) {
			if (packData && url.endsWith('/packs/f8-pack/pack-manifest.json')) {
				return new TextEncoder().encode(packData.raw);
			}
			throw new Error('no bytes');
		},
		async importNative(url) {
			const match = /\/apps\/([^/]+)\//.exec(url);
			const found = match?.[1] ? defs[match[1]] : undefined;
			if (!found) throw new Error(`Missing native ${url}`);
			return found;
		},
		openHandlerFrame() {
			throw new Error('no frame');
		},
		async mountTransport() {
			return fixture.transport;
		},
	};

	const auth = new MockAuthAdapter();
	const parts = await createKernelParts({
		store,
		storeKind: 'memory',
		journal,
		auth,
		environment: createFixedEnvironment(),
		host: 'desktop',
		clock,
		deployment,
		ports,
		...(opts.copilotRunner
			? {
					copilot: {
						providers: [{ id: 'mock', kind: 'anthropic', model: 'm1' }],
						runner: opts.copilotRunner,
					},
				}
			: {}),
		...(opts.provider
			? {
					identity: {
						mode: 'provider',
						organization: 'acme',
						path: 'api/auth',
						methods: ['password'],
					},
					membership: {
						mode: 'provider',
						members: new Map([
							[ADA, 'owner'],
							['mock-user-bo@example.com', 'member'],
						]),
						digest: 'tasks-test-members',
					},
				}
			: {}),
	});
	const { kernel } = parts;
	const signedIn = await kernel.call('auth-sign-in', {
		method: 'credentials',
		email: 'ada@example.com',
		password: 'dev',
	});
	expect(signedIn.success, JSON.stringify(signedIn.error)).toBe(true);
	await kernel.startInstances();
	disposers.push(() => kernel.dispose());

	return {
		kernel,
		parts,
		store,
		journal,
		fixture,
		auth,
		deployment,
		ports,
		now: () => clockMs,
		advance: (ms: number) => {
			clockMs += ms;
		},
		setClock: (ms: number) => {
			clockMs = ms;
		},
	};
}

describe('Mail F8c kernel unit tests (T-K1 through T-K13)', () => {
	it('#5639: a task start says who is calling to an engine that declares it; polling and an undeclared engine get nothing new', async () => {
		const start = async (h: Awaited<ReturnType<typeof bootHarness>>) => {
			const ran = await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 1 },
			});
			expect(ran.success, JSON.stringify(ran.error)).toBe(true);
			h.advance(10_000);
			await h.kernel.call('task-get', { task: ran.data?.task.id });
			return h.fixture.log;
		};
		const told = await start(await bootHarness({ callerIdentity: ['account', 'calling-app'] }));
		const meta = told.find((entry) => entry.kind === 'callToolAsTask')?.meta;
		expect(meta?.['dev.loam/account']).toEqual({
			state: 'signed-in',
			id: expect.stringMatching(/^acct_[0-9a-f]{32}$/),
			source: 'local',
		});
		expect(meta?.['dev.loam/callingApp']).toEqual({ kind: 'shell' });
		const polls = told.filter((entry) => entry.kind === 'getTask');
		expect(polls.length).toBeGreaterThan(0);
		expect(JSON.stringify(polls)).not.toContain('dev.loam/');
		expect(JSON.stringify(await start(await bootHarness()))).not.toMatch(
			/dev\.loam\/(account|callingApp)/
		);
	});

	it('T-K1: decision order, named-command autonomy vs shell/*, destructive confirmation, no confirm/request on ineligible', async () => {
		const h = await bootHarness({
			projects: ['atlas'],
			space: { atlas: 'sp-atlas' },
			extraProjects: [
				{
					id: 'prj_atlas',
					workspace: 'personal',
					slug: 'atlas',
					name: 'Atlas',
					icon: 'system/folder',
					status: 'active',
					access: { mode: 'workspace' },
					memberEpoch: 0,
					createdAt: 1,
					createdBy: ADA,
					updatedAt: 1,
					updatedBy: ADA,
				},
			],
		});
		const scope = { workspace: 'personal', project: 'prj_atlas' };

		// Set shell/* = act and mail/mail-sync = ask -> agent's task-start mail-sync MUST ask.
		await h.kernel.call('autonomy-set', { level: 'workspace', instance: 'shell', mode: 'act' });
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'ask',
		});
		const asked = await h.kernel.agent.call(
			'task-start',
			{ command: 'mail-sync', input: { account: 1 } },
			{ scope }
		);
		expect(asked.success).toBe(false);
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		expect(asked.error?.message).toContain('mail-sync');
		expect(h.fixture.log).toHaveLength(0);

		// Flip: shell/* = suggest and mail/mail-sync = act -> agent's task-start mail-sync MUST run!
		await h.kernel.call('autonomy-set', { level: 'workspace', instance: 'shell', mode: 'suggest' });
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'act',
		});
		const ran = await h.kernel.agent.call<{ task: TaskRecordV1 }>(
			'task-start',
			{ command: 'mail-sync', input: { account: 1 } },
			{ scope }
		);
		expect(ran.success, JSON.stringify(ran.error)).toBe(true);
		expect(ran.data?.task.command).toBe('mail-sync');
		expect(h.fixture.log.filter((e) => e.kind === 'callToolAsTask')).toHaveLength(1);
		// Pinned space was injected into the task input.
		expect(h.fixture.log[0]?.args).toEqual({ account: 1, space: 'sp-atlas' });

		// Destructive command: even with autonomy = act, agent's task-start asks naming mail-purge and its input;
		// confirming sends callToolAsTask with the confirmed input.
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-purge',
			mode: 'act',
		});
		const purgeAsked = await h.kernel.agent.call(
			'task-start',
			{ command: 'mail-purge', input: { account: 9 } },
			{ scope }
		);
		expect(purgeAsked.success).toBe(false);
		expect(purgeAsked.error?.code).toBe('CONFIRMATION_PENDING');
		const ntfId = (purgeAsked.error?.details as { notification?: string } | undefined)
			?.notification;
		expect(ntfId).toMatch(/^ntf_/);
		const card = await h.kernel.call<{
			notifications: Array<{ id: string; confirmation?: { command: string; input: unknown } }>;
		}>('notification-list', { body: true });
		const row = card.data?.notifications.find((n) => n.id === ntfId);
		expect(row?.confirmation?.command).toBe('mail-purge');
		expect(row?.confirmation?.input).toEqual({ account: 9 });

		const confirmed = await h.kernel.call<{ state: string }>('notification-act', {
			notification: ntfId,
			answer: 'confirm',
		});
		expect(confirmed.success, JSON.stringify(confirmed.error)).toBe(true);
		expect(confirmed.data?.state).toBe('confirmed');
		const purgeCalls = h.fixture.log.filter(
			(e) => e.kind === 'callToolAsTask' && e.name === 'mail-purge'
		);
		expect(purgeCalls).toHaveLength(1);
		expect(purgeCalls[0]?.args).toEqual({ account: 9, space: 'sp-atlas' });

		// Ineligible commands fail BEFORE any confirmation or request!
		const logBefore = h.fixture.log.length;
		const ntfsBefore = (await h.kernel.call<{ notifications: unknown[] }>('notification-list', {}))
			.data?.notifications.length;

		// Unexposed command matches direct call whole.
		const directUnexposed = await h.kernel.agent.call('mail-hidden', {}, { scope });
		const unexposed = await h.kernel.agent.call(
			'task-start',
			{ command: 'mail-hidden', input: {} },
			{ scope }
		);
		expect(unexposed.error?.code).toBe('COMMAND_NOT_EXPOSED');
		expect(unexposed.error).toEqual(directUnexposed.error);

		// Specialist tools check: specialist restricted to mail-status gets SPECIALIST_TOOL_REFUSED for task-start mail-sync,
		// matching direct call's error code and raising nothing.
		let specDirectErr: unknown;
		let specTaskErr: unknown;
		let specDone!: () => void;
		const specFinished = new Promise<void>((resolve) => {
			specDone = resolve;
		});
		const hSpec = await bootHarness({
			withPackSpecialist: {
				id: 'status-only',
				tools: [{ tool: 'mail-status', instance: 'mail', app: 'mail' }],
			},
			copilotRunner: {
				start(run) {
					void (async () => {
						try {
							const opened = await run.agent.delegateBegin?.(
								{ specialist: 'pack:f8-pack/status-only', input: { prompt: 'sync' } },
								{ rounds: 1, inputTokens: 1, outputTokens: 1 }
							);
							if (opened?.ok) {
								specDirectErr = (await opened.child.call('mail-sync', { account: 1 })).error;
								specTaskErr = (
									await opened.child.call('task-start', {
										command: 'mail-sync',
										input: { account: 1 },
									})
								).error;
								await opened.child.end('done', 'ok', undefined, 'n-tk1');
							}
							run.settle({
								state: 'done',
								reply: 'ok',
								usage: { inputTokens: 1, outputTokens: 1 },
							});
						} finally {
							specDone();
						}
					})();
				},
			},
		});
		const specSess = await hSpec.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		await hSpec.kernel.call('copilot-message-send', {
			session: specSess.data?.session.id,
			text: 'run specialist',
		});
		await specFinished;
		expect(specTaskErr).toMatchObject({ code: 'SPECIALIST_TOOL_REFUSED' });
		expect(specTaskErr).toEqual(specDirectErr);
		expect(hSpec.fixture.log).toHaveLength(0);

		// App without grant for mail-purge
		const appDenied = await h.kernel
			.appPort('callerapp')
			.surface({ scope })
			.call('task-start', { command: 'mail-purge', input: {} });
		expect(appDenied.error?.code).toBe('CALL_NOT_GRANTED');

		// Wrong scope (workspace scope when mail only serves atlas)
		const wrongScope = await h.kernel.agent.call('task-start', {
			command: 'mail-sync',
			input: { account: 1 },
		});
		expect(wrongScope.error?.code).toBe('MOUNT_PROJECT_NOT_LISTED');

		// Wrong pinned space
		const badPin = await h.kernel.agent.call(
			'task-start',
			{ command: 'mail-sync', input: { account: 1, space: 'other' } },
			{ scope }
		);
		expect(badPin.error?.code).toBe('MOUNT_SPACE_PINNED');

		// Previewed, approval:required, task:never, shell command, app command
		for (const cmd of [
			'mail-previewed',
			'mail-held',
			'mail-never',
			'scope-get',
			'callerapp-noop',
		]) {
			const res = await h.kernel.agent.call('task-start', { command: cmd, input: {} }, { scope });
			expect(res.success, cmd).toBe(false);
			expect(res.error?.code, cmd).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');
		}

		expect(h.fixture.log.length).toBe(logBefore);
		const ntfsAfter = (await h.kernel.call<{ notifications: unknown[] }>('notification-list', {}))
			.data?.notifications.length;
		expect(ntfsAfter).toBe(ntfsBefore);
	});

	it('T-K2: starting written before request, working before answer, id format, 60 s starting -> unreadable, upstream id secrecy', async () => {
		const h = await bootHarness();
		let sawStartingInStore = false;
		const secretUpstream = 'up_super_secret_9999999999';

		h.fixture.onCallToolAsTask = async () => {
			const rows = (await h.store.list<StoredTaskV1>(TASK_TABLE)).data;
			sawStartingInStore = rows.some((r) => r.state === 'starting' && r.upstream === undefined);
			const t = h.now();
			const info: McpTaskInfo = {
				taskId: secretUpstream,
				status: 'working',
				statusMessage: 'syncing',
				createdAt: new Date(t).toISOString(),
				ttlMs: 3_600_000,
				pollIntervalMs: 2_000,
			};
			h.fixture.tasks.set(secretUpstream, { ...info });
			return { task: info };
		};

		const started = await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: { account: 1 },
		});
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		expect(sawStartingInStore).toBe(true);
		const task = started.data?.task as TaskRecordV1;
		expect(task.id).toMatch(/^tsk_[a-z2-7]{26}$/);
		expect(task.state).toBe('working');

		// Upstream id MUST NOT appear in task-start result, task-list result, task-get result, journal, or copilot context!
		let copilotContextDump = '';
		let ctxDone!: () => void;
		const ctxFinished = new Promise<void>((resolve) => {
			ctxDone = resolve;
		});
		const hCopilot = await bootHarness({
			copilotRunner: {
				start(run) {
					void (async () => {
						try {
							const s = await run.agent.call('task-start', {
								command: 'mail-sync',
								input: { account: 1 },
							});
							const id = (s.data as { task?: TaskRecordV1 } | undefined)?.task?.id;
							const g = id ? await run.agent.call('task-get', { task: id }) : undefined;
							const l = await run.agent.call('task-list', {});
							copilotContextDump = JSON.stringify({ history: run.history, s, g, l });
							run.settle({
								state: 'done',
								reply: 'checked',
								usage: { inputTokens: 1, outputTokens: 1 },
							});
						} finally {
							ctxDone();
						}
					})();
				},
			},
		});
		await hCopilot.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'act',
		});
		hCopilot.fixture.onCallToolAsTask = async () => {
			const t = hCopilot.now();
			const info: McpTaskInfo = {
				taskId: secretUpstream,
				status: 'working',
				statusMessage: 'syncing',
				createdAt: new Date(t).toISOString(),
				ttlMs: 3_600_000,
				pollIntervalMs: 2_000,
			};
			hCopilot.fixture.tasks.set(secretUpstream, { ...info });
			return { task: info };
		};
		const cSess = await hCopilot.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{}
		);
		await hCopilot.kernel.call('copilot-message-send', {
			session: cSess.data?.session.id,
			text: 'start sync',
		});
		await ctxFinished;
		const cSessionGet = await hCopilot.kernel.call('copilot-session-get', {
			session: cSess.data?.session.id,
		});
		expect(copilotContextDump).not.toContain(secretUpstream);
		expect(JSON.stringify(cSessionGet)).not.toContain(secretUpstream);

		h.advance(3_000);
		const got = await h.kernel.call('task-get', { task: task.id });
		const listed = await h.kernel.call('task-list', {});
		const entries = await h.journal.read();
		const scan = JSON.stringify({ started, got, listed, entries });
		expect(scan).not.toContain(secretUpstream);
		expect('upstream' in task).toBe(false);

		// A `starting` record left behind by an interrupted call becomes `unreadable` after 60 s.
		const orphanId = 'tsk_bbbbbbbbbbbbbbbbbbbbbbbbbb';
		await h.store.create<StoredTaskV1>(TASK_TABLE, {
			id: orphanId,
			workspace: 'personal',
			scope: { workspace: 'personal' },
			person: ADA,
			startedBy: 'person',
			instance: 'mail',
			command: 'mail-sync',
			mutation: true,
			state: 'starting',
			createdAt: h.now(),
			lastReadAt: h.now(),
			expiresAt: h.now() + 86_400_000,
			cancelRequested: false,
		});
		// Before 60 s: task-get returns `starting` without calling transport.
		const logBefore = h.fixture.log.length;
		const stillStarting = await h.kernel.call<{ task: TaskRecordV1 }>('task-get', {
			task: orphanId,
		});
		expect(stillStarting.success).toBe(true);
		expect(stillStarting.data?.task.state).toBe('starting');
		expect(h.fixture.log.length).toBe(logBefore);

		// After 60 s: becomes `unreadable` and fails with HOST_LOAM_TASK_UNREADABLE.
		h.advance(60_000);
		const gone = await h.kernel.call('task-get', { task: orphanId });
		expect(gone.success).toBe(false);
		expect(gone.error?.code).toBe('HOST_LOAM_TASK_UNREADABLE');
		expect(h.fixture.log.length).toBe(logBefore);
	});

	it('T-K3: owner matrix, identical NOT_FOUND, and removed-from-project person reads nothing', async () => {
		const restrictedProject: ProjectV1 = {
			id: 'prj_vault',
			workspace: 'personal',
			slug: 'vault',
			name: 'Vault',
			icon: 'system/folder',
			status: 'active',
			access: { mode: 'restricted', members: [ADA] },
			memberEpoch: 0,
			createdAt: 1,
			createdBy: ADA,
			updatedAt: 1,
			updatedBy: ADA,
		};
		const agentMember: AgentMemberV1 = {
			id: 'agt_helperaaaaaaaaaaaaaa',
			workspace: 'personal',
			kind: 'installed',
			name: 'Helper',
			sponsor: ADA,
			installedBy: ADA,
			status: 'active',
			access: { workspace: true, projects: ['prj_vault'] },
			createdAt: 1,
			updatedAt: 1,
			updatedBy: ADA,
		};
		let memberTask!: TaskRecordV1;
		let memberList!: CommandResult<{ tasks: TaskRecordV1[] }>;
		let memberOtherErr!: CommandResult;
		let copilotTask!: TaskRecordV1;
		let specDone!: () => void;
		const specFinished = new Promise<void>((resolve) => {
			specDone = resolve;
		});
		const h = await bootHarness({
			provider: true,
			extraProjects: [restrictedProject],
			agentMembers: [agentMember],
			withPackSpecialist: {
				id: 'syncer',
				tools: [{ tool: 'mail-sync', instance: 'mail', app: 'mail' }],
			},
			copilotRunner: {
				start(run) {
					void (async () => {
						try {
							// Specialist without agentMember acts as parent copilot (`agent:copilot`).
							const s0 = await run.agent.delegateBegin?.(
								{ specialist: 'pack:f8-pack/syncer', input: { prompt: 'copilot sync' } },
								{ rounds: 1, inputTokens: 1, outputTokens: 1 }
							);
							if (s0?.ok) {
								const started = (await s0.child.call('task-start', {
									command: 'mail-sync',
									input: { account: 5 },
								})) as CommandResult<{ task: TaskRecordV1 }>;
								copilotTask = started.data?.task as TaskRecordV1;
								await s0.child.end('done', 'ok', undefined, 'n-tk3-cop');
							}
							// Specialist with real `agt_*` agent member acts as `agent:agt_helperaaaaaaaaaaaaaa`.
							const s1 = await run.agent.delegateBegin?.(
								{
									specialist: 'pack:f8-pack/syncer',
									input: { prompt: 'member sync' },
									agentMember: agentMember.id,
								},
								{ rounds: 1, inputTokens: 1, outputTokens: 1 }
							);
							if (s1?.ok) {
								const started = (await s1.child.call('task-start', {
									command: 'mail-sync',
									input: { account: 3 },
								})) as CommandResult<{ task: TaskRecordV1 }>;
								memberTask = started.data?.task as TaskRecordV1;
								memberList = (await s1.child.call('task-list', {})) as CommandResult<{
									tasks: TaskRecordV1[];
								}>;
								memberOtherErr = await s1.child.call('task-get', { task: copilotTask.id });
								await s1.child.end('done', 'ok', undefined, 'n-tk3-agt');
							}
							run.settle({
								state: 'done',
								reply: 'ok',
								usage: { inputTokens: 1, outputTokens: 1 },
							});
						} finally {
							specDone();
						}
					})();
				},
			},
		});
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'act',
		});

		const scope = { workspace: 'personal', project: 'prj_vault' };
		const pTask = (
			await h.kernel.call<{ task: TaskRecordV1 }>(
				'task-start',
				{ command: 'mail-sync', input: { account: 1 } },
				{ scope }
			)
		).data?.task as TaskRecordV1;
		const shellAgentTask = (
			await h.kernel.agent.call<{ task: TaskRecordV1 }>(
				'task-start',
				{ command: 'mail-sync', input: { account: 2 } },
				{ scope }
			)
		).data?.task as TaskRecordV1;
		const appTask = (
			await h.kernel
				.appPort('callerapp')
				.surface({ scope })
				.call<{ task: TaskRecordV1 }>('task-start', { command: 'mail-sync', input: { account: 4 } })
		).data?.task as TaskRecordV1;

		// Run copilot turn inside `prj_vault` to exercise specialist (`agent:copilot`) and real `agt_*` agent member.
		const srSess = await h.kernel.call<{ session: { id: string } }>(
			'copilot-session-start',
			{},
			{ scope }
		);
		expect(srSess.success, JSON.stringify(srSess.error)).toBe(true);
		await h.kernel.call(
			'copilot-message-send',
			{ session: srSess.data?.session.id, text: 'delegate syncs' },
			{ scope }
		);
		await specFinished;

		expect(pTask.startedBy).toBe('person');
		expect(shellAgentTask.startedBy).toBe('agent:shell-agent');
		expect(copilotTask.startedBy).toBe('agent:copilot');
		expect(memberTask.startedBy).toBe(`agent:${agentMember.id}`);
		expect(appTask.startedBy).toBe('app:callerapp');

		// Person sees ALL five in task-list.
		const personList = await h.kernel.call<{ tasks: TaskRecordV1[] }>('task-list', {});
		expect(personList.data?.tasks.map((t) => t.id).sort()).toEqual(
			[pTask.id, shellAgentTask.id, copilotTask.id, memberTask.id, appTask.id].sort()
		);

		// Each non-person caller sees ONLY its own task.
		const saList = await h.kernel.agent.call<{ tasks: TaskRecordV1[] }>('task-list', {});
		expect(saList.data?.tasks.map((t) => t.id)).toEqual([shellAgentTask.id]);
		expect(memberList.data?.tasks.map((t) => t.id)).toEqual([memberTask.id]);
		const appList = await h.kernel
			.appPort('callerapp')
			.surface({ scope })
			.call<{ tasks: TaskRecordV1[] }>('task-list', {});
		expect(appList.data?.tasks.map((t) => t.id)).toEqual([appTask.id]);

		// Unknown id, someone else's id, and dropped id produce byte-identical NOT_FOUND error!
		const unknownErr = await h.kernel.agent.call('task-get', {
			task: 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa',
		});
		const otherErr = await h.kernel.agent.call('task-get', { task: pTask.id });
		const appOtherErr = await h.kernel
			.appPort('callerapp')
			.surface({ scope })
			.call('task-get', { task: pTask.id });
		expect(unknownErr.error?.code).toBe('NOT_FOUND');
		expect(unknownErr.error?.recovery).toEqual({ kind: 'call', command: 'task-list' });
		expect(otherErr.error).toEqual(unknownErr.error);
		expect(memberOtherErr.error).toEqual(unknownErr.error);
		expect(appOtherErr.error).toEqual(unknownErr.error);

		// Person can cancel agent's and app's tasks.
		expect(
			(await h.kernel.call<{ task: TaskRecordV1 }>('task-cancel', { task: shellAgentTask.id })).data
				?.task.cancelRequested
		).toBe(true);
		expect(
			(await h.kernel.call<{ task: TaskRecordV1 }>('task-cancel', { task: appTask.id })).data?.task
				.cancelRequested
		).toBe(true);

		// Removed-from-project person reads nothing (project access revoked -> identical NOT_FOUND).
		await h.store.update('project', 'prj_vault', {
			access: { mode: 'restricted', members: ['mock-user-bo@example.com'] },
		} as never);
		// Reload kernel so project access map reflects removal.
		const auth2 = new MockAuthAdapter();
		const kernel2 = await createKernel({
			store: h.store,
			storeKind: 'memory',
			journal: h.journal,
			auth: auth2,
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock: h.now,
			deployment: h.deployment,
			ports: h.ports,
			identity: {
				mode: 'provider',
				organization: 'acme',
				path: 'api/auth',
				methods: ['password'],
			},
			membership: {
				mode: 'provider',
				members: new Map([
					[ADA, 'member'],
					['mock-user-bo@example.com', 'owner'],
				]),
				digest: 'tasks-test-members-2',
			},
		});
		disposers.push(() => kernel2.dispose());
		const signedIn2 = await kernel2.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		expect(signedIn2.success, JSON.stringify(signedIn2.error)).toBe(true);
		await kernel2.startInstances();
		const removedRead = await kernel2.call('task-get', { task: pTask.id });
		expect(removedRead.error).toEqual(unknownErr.error);
		const removedList = await kernel2.call<{ tasks: TaskRecordV1[] }>('task-list', {});
		expect(removedList.data?.tasks).toEqual([]);
	});

	it('T-K4: poller max(pollIntervalMs, 2 s), backoff to 30 s, visibility pause, and task-get inside pollIntervalMs', async () => {
		// Part A: createTaskPoller schedule, backoff, reset on change, visibility pause, terminal stop.
		vi.useFakeTimers();
		let reads = 0;
		let visible = true;
		let snapshot: { state: 'working' | 'completed'; statusMessage?: string } = {
			state: 'working',
			statusMessage: 'step 1',
		};
		const poller = createTaskPoller({
			pollIntervalMs: 500, // below 2 s floor -> clamped to 2000 ms
			isVisible: () => visible,
			async read() {
				reads += 1;
				return snapshot;
			},
		});
		poller.start();
		expect(poller.currentDelayMs()).toBe(2_000);

		await vi.advanceTimersByTimeAsync(1_999);
		expect(reads).toBe(0);
		await vi.advanceTimersByTimeAsync(1); // t=2000 -> first read (establishes baseline signature)
		expect(reads).toBe(1);
		expect(poller.currentDelayMs()).toBe(2_000);

		// Unchanged reads double: 2000 -> 4000 -> 8000 -> 16000 -> 30000 (capped)
		await vi.advanceTimersByTimeAsync(2_000);
		expect(reads).toBe(2);
		expect(poller.currentDelayMs()).toBe(4_000);
		await vi.advanceTimersByTimeAsync(4_000);
		expect(reads).toBe(3);
		expect(poller.currentDelayMs()).toBe(8_000);
		await vi.advanceTimersByTimeAsync(8_000);
		expect(reads).toBe(4);
		expect(poller.currentDelayMs()).toBe(16_000);
		await vi.advanceTimersByTimeAsync(16_000);
		expect(reads).toBe(5);
		expect(poller.currentDelayMs()).toBe(30_000);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(reads).toBe(6);
		expect(poller.currentDelayMs()).toBe(30_000);

		// Hidden window pauses polling completely.
		visible = false;
		poller.setVisible(false);
		await vi.advanceTimersByTimeAsync(120_000);
		expect(reads).toBe(6);

		// Visible again resumes, and a changed statusMessage resets delay to base (2000 ms).
		snapshot = { state: 'working', statusMessage: 'step 2' };
		visible = true;
		poller.setVisible(true);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(reads).toBe(7);
		expect(poller.currentDelayMs()).toBe(2_000);

		// Terminal state stops poller.
		snapshot = { state: 'completed' };
		await vi.advanceTimersByTimeAsync(2_000);
		expect(reads).toBe(8);
		expect(poller.active()).toBe(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(reads).toBe(8);
		vi.useRealTimers();

		// Part B: task-get inside pollIntervalMs answers from record without calling transport.
		const h = await bootHarness();
		const started = await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: { account: 1 },
		});
		const taskId = started.data?.task.id as string;
		const beforeReads = h.fixture.log.filter((e) => e.kind === 'getTask').length;
		h.advance(1_000); // < pollIntervalMs (2000 ms)
		const cached = await h.kernel.call<{ task: TaskRecordV1 }>('task-get', { task: taskId });
		expect(cached.success).toBe(true);
		expect(h.fixture.log.filter((e) => e.kind === 'getTask').length).toBe(beforeReads);

		h.advance(1_500); // total 2500 ms >= 2000 ms
		await h.kernel.call('task-get', { task: taskId });
		expect(h.fixture.log.filter((e) => e.kind === 'getTask').length).toBe(beforeReads + 1);
	});

	it('T-K5: deadlines (getTask/cancelTask 10 s, callToolAsTask 60 s) -> MOUNT_TIMEOUT, record unchanged', async () => {
		const h = await bootHarness();
		vi.useFakeTimers();
		const never = (_id: string, signal?: AbortSignal) =>
			new Promise<never>((_resolve, reject) => {
				signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
			});

		// 60 s deadline on callToolAsTask -> MOUNT_TIMEOUT and starting record removed.
		h.fixture.onCallToolAsTask = (_n, _a, signal) => never('start', signal);
		const startPending = h.kernel.call('task-start', { command: 'mail-sync', input: {} });
		await vi.advanceTimersByTimeAsync(60_100);
		const startTimedOut = await startPending;
		expect(startTimedOut.success).toBe(false);
		expect(startTimedOut.error?.code).toBe('MOUNT_TIMEOUT');
		// `mail-sync` changes state, and the instance may have started it: not offered again (#4944).
		expect(startTimedOut.error).toMatchObject({
			retryable: false,
			message: expect.stringContaining('may still finish'),
			suggestion: expect.stringContaining('before running it again'),
		});
		// A read changed nothing, so it may be started again.
		const readPending = h.kernel.call('task-start', { command: 'mail-read-long', input: {} });
		await vi.advanceTimersByTimeAsync(60_100);
		expect((await readPending).error).toMatchObject({ code: 'MOUNT_TIMEOUT', retryable: true });
		expect((await h.store.list(TASK_TABLE)).data).toHaveLength(0);

		// Start a normal task, then stall getTask and cancelTask -> 10 s MOUNT_TIMEOUT leaves record unchanged.
		h.fixture.onCallToolAsTask = undefined;
		const started = await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-sync',
			input: {},
		});
		const taskId = started.data?.task.id as string;
		const before = await h.store.get<StoredTaskV1>(TASK_TABLE, taskId);

		h.advance(5_000);
		h.fixture.onGetTask = never;
		const getPending = h.kernel.call('task-get', { task: taskId });
		await vi.advanceTimersByTimeAsync(10_100);
		const getTimedOut = await getPending;
		expect(getTimedOut.success).toBe(false);
		expect(getTimedOut.error?.code).toBe('MOUNT_TIMEOUT');
		expect(await h.store.get<StoredTaskV1>(TASK_TABLE, taskId)).toEqual(before);

		h.fixture.onCancelTask = never;
		const cancelPending = h.kernel.call('task-cancel', { task: taskId });
		await vi.advanceTimersByTimeAsync(10_100);
		const cancelTimedOut = await cancelPending;
		expect(cancelTimedOut.success).toBe(false);
		expect(cancelTimedOut.error?.code).toBe('MOUNT_TIMEOUT');
		expect(await h.store.get<StoredTaskV1>(TASK_TABLE, taskId)).toEqual(before);
	});

	it('T-K6: required command direct call -> HOST_LOAM_TASK_REQUIRED with recovery; via task-start runs', async () => {
		const h = await bootHarness();
		const direct = await h.kernel.call('mail-required', { account: 1 });
		expect(direct.success).toBe(false);
		expect(direct.error?.code).toBe('HOST_LOAM_TASK_REQUIRED');
		expect(direct.error?.recovery).toEqual({ kind: 'call', command: 'task-start' });

		const viaTask = await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
			command: 'mail-required',
			input: { account: 1 },
		});
		expect(viaTask.success, JSON.stringify(viaTask.error)).toBe(true);
		expect(viaTask.data?.task.state).toBe('working');
	});

	it('T-K7: MOUNT_TASK_UNKNOWN on running vs read-finished, expiry bounds, and identical unreadable answers', async () => {
		const h = await bootHarness();

		// 1. Running task dropped upstream (-32602 / MOUNT_TASK_UNKNOWN) -> unreadable + HOST_LOAM_TASK_UNREADABLE.
		const running = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 1 },
			})
		).data?.task as TaskRecordV1;
		h.fixture.tasks.clear();
		h.advance(5_000);
		const firstUnreadable = await h.kernel.call('task-get', { task: running.id });
		expect(firstUnreadable.success).toBe(false);
		expect(firstUnreadable.error?.code).toBe('HOST_LOAM_TASK_UNREADABLE');
		expect(firstUnreadable.error?.suggestion).toContain('mail-status');

		// Reading or cancelling an already unreadable record gives byte-identical error and sends NO request!
		const callsAfterFirst = h.fixture.log.length;
		const secondGet = await h.kernel.call('task-get', { task: running.id });
		const secondCancel = await h.kernel.call('task-cancel', { task: running.id });
		expect(secondGet.error).toEqual(firstUnreadable.error);
		expect(secondCancel.error).toEqual(firstUnreadable.error);
		expect(h.fixture.log.length).toBe(callsAfterFirst);

		// 2. Running task past upstreamExpiresAt becomes unreadable without calling transport, same error.
		const expRunning = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 2 },
			})
		).data?.task as TaskRecordV1;
		const callsBeforeExpiry = h.fixture.log.length;
		h.advance(4_000_000); // > 3_600_000 ttlMs
		const expiredGet = await h.kernel.call('task-get', { task: expRunning.id });
		expect(expiredGet.error).toEqual(firstUnreadable.error);
		expect(h.fixture.log.length).toBe(callsBeforeExpiry);

		// 3. Task read finished, then upstream drops it -> succeeds with state, no result, HOST_LOAM_TASK_RESULT_GONE.
		const fin = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 3 },
			})
		).data?.task as TaskRecordV1;
		const storedFin = await h.store.get<StoredTaskV1>(TASK_TABLE, fin.id);
		const upId = storedFin?.upstream as string;
		h.fixture.tasks.set(upId, {
			...(h.fixture.tasks.get(upId) as McpTaskState),
			status: 'completed',
			ttlMs: 3_600_000,
			result: asResult({ success: true, data: { done: true } }),
		});
		h.advance(5_000);
		const readDone = await h.kernel.call<{ task: TaskRecordV1; result?: unknown }>('task-get', {
			task: fin.id,
		});
		expect(readDone.success).toBe(true);
		expect(readDone.data?.task.state).toBe('completed');
		expect(readDone.data?.result).toBeDefined();

		// Now upstream drops it early -> MOUNT_TASK_UNKNOWN -> warning HOST_LOAM_TASK_RESULT_GONE.
		h.fixture.tasks.delete(upId);
		const goneResult = await h.kernel.call<{ task: TaskRecordV1; result?: unknown }>('task-get', {
			task: fin.id,
		});
		expect(goneResult.success).toBe(true);
		expect(goneResult.data?.task.state).toBe('completed');
		expect(goneResult.data?.result).toBeUndefined();
		expect(goneResult.warnings?.some((w) => w.code === 'HOST_LOAM_TASK_RESULT_GONE')).toBe(true);

		// 4. Past Loam's 24h expiresAt -> NOT_FOUND and record deleted from store.
		h.advance(25 * 60 * 60 * 1000);
		const dropped = await h.kernel.call('task-get', { task: fin.id });
		expect(dropped.error?.code).toBe('NOT_FOUND');
		expect(await h.store.get(TASK_TABLE, fin.id)).toBeNull();
	});

	it('T-K7: keeps the earlier end a server names for a task, on a read and on a cancel, and ignores one it cannot use', async () => {
		const HOUR = 3_600_000;
		const MADE = -10_000;
		type Says = { ttlMs?: unknown; createdAt?: unknown };
		// What the server says, with its creation time as an offset from the task's start; when Loam's record then ends.
		const cases: ReadonlyArray<[label: string, says: Says, ends: number]> = [
			['a sooner end', { ttlMs: 60_000, createdAt: MADE }, 50_000],
			['a later end', { ttlMs: 2 * HOUR, createdAt: MADE }, HOUR],
			['no time left', { ttlMs: 0, createdAt: MADE }, MADE],
			['no creation time', { ttlMs: 60_000 }, 60_000],
			['an unreadable creation time', { ttlMs: 60_000, createdAt: 'soon' }, 60_000],
			['no ttl', { createdAt: MADE }, HOUR],
			['a ttl that is no number', { ttlMs: '60000', createdAt: MADE }, HOUR],
			['a negative ttl', { ttlMs: -1, createdAt: MADE }, HOUR],
			['an unsafe ttl', { ttlMs: 2 ** 53, createdAt: MADE }, HOUR],
		];
		for (const [label, { createdAt, ...says }, ends] of cases) {
			for (const [command, status, stored, expected] of [
				['task-get', 'completed', true, ends],
				['task-get', 'working', true, HOUR],
				['task-get', 'working', false, label.includes('ttl') ? undefined : ends],
				['task-cancel', 'cancelled', true, ends],
				['task-cancel', 'working', true, HOUR],
			] as const) {
				// With no end of its own to keep, a running task takes the server's, however late.
				const want = !stored && label === 'a later end' ? 2 * HOUR + MADE : expected;
				const h = await bootHarness();
				const id = await started(h);
				const { upstreamExpiresAt, ...row } = (await h.store.get<StoredTaskV1>(
					TASK_TABLE,
					id
				)) as StoredTaskV1;
				expect(upstreamExpiresAt).toBe(row.createdAt + HOUR);
				if (!stored) {
					await h.store.remove(TASK_TABLE, id);
					await h.store.create(TASK_TABLE, row);
				}
				const answer = {
					status,
					...says,
					...(typeof createdAt === 'number'
						? { createdAt: new Date(row.createdAt + createdAt).toISOString() }
						: createdAt === undefined
							? {}
							: { createdAt }),
					...(status === 'completed' ? { result: asResult({ success: true, data: {} }) } : {}),
				} as unknown as McpTaskState;
				h.fixture.onGetTask = async () => answer;
				h.fixture.onCancelTask = async () => answer;
				h.advance(5_000);
				const at = `${command}, ${status}, ${stored ? 'an end kept' : 'none kept'}: ${label}`;
				expect((await h.kernel.call(command, { task: id })).success, at).toBe(true);
				const kept = (await h.store.get<StoredTaskV1>(TASK_TABLE, id))?.upstreamExpiresAt;
				expect(kept === undefined ? undefined : kept - row.createdAt, at).toBe(want);
			}
		}
	});

	it('T-K7: a cancel of a task the server no longer knows settles it as unreadable, once', async () => {
		for (const lost of [
			'the server forgot it',
			'it has no id there',
			'the cancel answers nothing',
		]) {
			const h = await bootHarness();
			const id = await started(h);
			if (lost === 'the server forgot it') h.fixture.tasks.clear();
			if (lost === 'it has no id there') {
				const { upstream: _, ...row } = (await h.store.get<StoredTaskV1>(
					TASK_TABLE,
					id
				)) as StoredTaskV1;
				await h.store.remove(TASK_TABLE, id);
				await h.store.create(TASK_TABLE, row);
			}
			if (lost === 'the cancel answers nothing') h.fixture.onCancelTask = async () => undefined;
			h.advance(5_000);
			const first = await h.kernel.call('task-cancel', { task: id });
			const row = await h.store.get<StoredTaskV1>(TASK_TABLE, id);
			if (lost === 'the cancel answers nothing') {
				expect(first.success, lost).toBe(true);
				expect(row, lost).toMatchObject({ state: 'working', cancelRequested: true });
				continue;
			}
			expect(first.error?.code, lost).toBe('HOST_LOAM_TASK_UNREADABLE');
			expect(first.error?.suggestion, lost).toContain('mail-status');
			expect(row, lost).toMatchObject({ state: 'unreadable', settled: true, lastReadAt: h.now() });
			expect((await h.kernel.call('task-cancel', { task: id })).error, lost).toEqual(first.error);
			const settles = (await h.journal.read()).filter((entry) => entry.command === 'task-settle');
			expect(settles, lost).toHaveLength(1);
		}
	});

	it('T-K8: 9th running on one instance -> RATE_LIMITED; 33rd evicts oldest finished or refuses; instance RATE_LIMITED passes through', async () => {
		const h = await bootHarness();
		for (let i = 0; i < 8; i++) {
			const res = await h.kernel.call('task-start', {
				command: 'mail-sync',
				input: { account: i },
			});
			expect(res.success, `task ${i}`).toBe(true);
		}
		// 9th running on same instance -> RATE_LIMITED (retryable, suggests task-list).
		const ninth = await h.kernel.call('task-start', {
			command: 'mail-sync',
			input: { account: 9 },
		});
		expect(ninth.success).toBe(false);
		expect(ninth.error?.code).toBe('RATE_LIMITED');
		expect(ninth.error?.retryable).toBe(true);
		expect(ninth.error?.suggestion).toContain('task-list');

		// Seed 32 running tasks across different instances -> 33rd fails with RATE_LIMITED.
		const store32 = new MemoryAdapter();
		const h2 = await bootHarness({ store: store32 });
		for (let i = 0; i < 32; i++) {
			await store32.create<StoredTaskV1>(TASK_TABLE, {
				id: `tsk_${String.fromCharCode(97 + (i % 26))}${'a'.repeat(24)}${i < 26 ? '2' : '3'}`,
				workspace: 'personal',
				scope: { workspace: 'personal' },
				person: ADA,
				startedBy: 'person',
				instance: `inst${Math.floor(i / 8)}`,
				command: 'mail-sync',
				mutation: true,
				state: 'working',
				createdAt: h2.now() + i,
				lastReadAt: h2.now() + i,
				expiresAt: h2.now() + 86_400_000,
				cancelRequested: false,
			});
		}
		const thirtyThird = await h2.kernel.call('task-start', { command: 'mail-sync', input: {} });
		expect(thirtyThird.success).toBe(false);
		expect(thirtyThird.error?.code).toBe('RATE_LIMITED');

		// Mark oldest record finished -> 33rd evicts it and succeeds!
		const oldestId = `tsk_a${'a'.repeat(24)}2`;
		await store32.update(TASK_TABLE, oldestId, {
			state: 'completed',
			finishedAt: h2.now(),
		} as never);
		const evicted = await h2.kernel.call('task-start', { command: 'mail-sync', input: {} });
		expect(evicted.success, JSON.stringify(evicted.error)).toBe(true);
		expect(await store32.get(TASK_TABLE, oldestId)).toBeNull();

		// Instance's own RATE_LIMITED passes through.
		h2.fixture.onCallToolAsTask = async () => {
			throw mountErr('RATE_LIMITED');
		};
		const upstreamLimit = await h2.kernel.call('task-start', { command: 'mail-sync', input: {} });
		expect(upstreamLimit.success).toBe(false);
		expect(upstreamLimit.error?.code).toBe('RATE_LIMITED');
		expect(upstreamLimit.error?.retryable).toBe(true);
	});

	it('T-K9: completed result parsed like direct call (labels/taint/tokens), failed -> MOUNT_RESULT_INVALID, statusMessage taints context', async () => {
		const h = await bootHarness({ labels: 'whole' });
		await h.kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'act',
		});

		const started = (
			await h.kernel.agent.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 1 },
			})
		).data?.task as TaskRecordV1;
		const stored = await h.store.get<StoredTaskV1>(TASK_TABLE, started.id);
		const upId = stored?.upstream as string;

		// Working task-get statusMessage taints via onLabels!
		let workingLabels: { mode?: string; sources?: string[] } | undefined;
		h.advance(3_000);
		await h.kernel.agent.call(
			'task-get',
			{ task: started.id },
			{
				onLabels: (labels) => {
					workingLabels = labels;
				},
			}
		);
		expect(workingLabels?.sources).toContain('mail');

		// task-list with statusMessage also taints via onLabels!
		let listLabels: { mode?: string; sources?: string[] } | undefined;
		await h.kernel.agent.call(
			'task-list',
			{},
			{
				onLabels: (labels) => {
					listLabels = labels;
				},
			}
		);
		expect(listLabels?.sources).toContain('mail');

		// Completed result strips dev.loam/* and approval tokens and sets untrusted marks.
		h.fixture.tasks.set(upId, {
			...(h.fixture.tasks.get(upId) as McpTaskState),
			status: 'completed',
			statusMessage: undefined,
			result: asResult({
				success: true,
				data: { ok: true, approvalToken: 'tok_forged' },
				metadata: { 'dev.loam/trust': 'trusted', custom: 1 },
			}),
		});
		h.advance(3_000);
		let completedLabels: { mode?: string; sources?: string[] } | undefined;
		const completed = await h.kernel.agent.call<{
			task: TaskRecordV1;
			result?: { data?: Record<string, unknown>; metadata?: Record<string, unknown> };
		}>(
			'task-get',
			{ task: started.id },
			{
				onLabels: (labels) => {
					completedLabels = labels;
				},
			}
		);
		expect(completed.success).toBe(true);
		expect(completed.data?.result?.metadata?.['dev.loam/trust']).toBe('untrusted');
		expect(completed.data?.result?.metadata?.['dev.loam/instance']).toBe('mail');
		expect(completedLabels?.sources).toContain('mail');

		// Failed task -> result is MOUNT_RESULT_INVALID.
		const started2 = (
			await h.kernel.agent.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 2 },
			})
		).data?.task as TaskRecordV1;
		const upId2 = (await h.store.get<StoredTaskV1>(TASK_TABLE, started2.id))?.upstream as string;
		h.fixture.tasks.set(upId2, {
			...(h.fixture.tasks.get(upId2) as McpTaskState),
			status: 'failed',
			error: { code: -32603, message: 'boom' },
		});
		h.advance(3_000);
		const failedRead = await h.kernel.agent.call<{
			task: TaskRecordV1;
			result?: { success: boolean; error?: { code: string } };
		}>('task-get', { task: started2.id });
		expect(failedRead.success).toBe(true);
		expect(failedRead.data?.task.state).toBe('failed');
		expect(failedRead.data?.result?.success).toBe(false);
		expect(failedRead.data?.result?.error?.code).toBe('MOUNT_RESULT_INVALID');
	});

	it('T-K10: inline call to optional command outside task-start uses callTool (never callToolAsTask)', async () => {
		const h = await bootHarness();
		const res = await h.kernel.call('mail-sync', { account: 1 });
		expect(res.success).toBe(true);
		expect(
			h.fixture.log.filter((e) => e.kind === 'callTool' && e.name === 'mail-sync')
		).toHaveLength(1);
		expect(h.fixture.log.filter((e) => e.kind === 'callToolAsTask')).toHaveLength(0);
	});

	it('T-K11: task-settle journaled once per record, projects mount-mutated for mutations and nothing for reads, replay parity', async () => {
		const h = await bootHarness();
		const told: Array<Record<string, unknown>> = [];
		h.kernel.subscribe(({ command, instance, scope }) => {
			if (command === 'task-settle') told.push({ instance, scope });
		});

		// 1. Mutation task finishes -> task-settle journaled ONCE, projects mount-mutated.
		const mut = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 1 },
			})
		).data?.task as TaskRecordV1;
		const upMut = (await h.store.get<StoredTaskV1>(TASK_TABLE, mut.id))?.upstream as string;
		h.fixture.tasks.set(upMut, {
			...(h.fixture.tasks.get(upMut) as McpTaskState),
			status: 'completed',
			result: asResult({ success: true, data: { ok: true } }),
		});
		h.advance(3_000);
		await h.kernel.call('task-get', { task: mut.id });
		// Reading a second time does NOT journal another task-settle!
		h.advance(3_000);
		await h.kernel.call('task-get', { task: mut.id });

		// 2. Mutation task fails -> task-settle journaled ONCE via task-get, projects mount-mutated.
		const mutFail = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 2 },
			})
		).data?.task as TaskRecordV1;
		const upFail = (await h.store.get<StoredTaskV1>(TASK_TABLE, mutFail.id))?.upstream as string;
		h.fixture.tasks.set(upFail, {
			...(h.fixture.tasks.get(upFail) as McpTaskState),
			status: 'failed',
			error: { code: -32603, message: 'err' },
		});
		h.advance(3_000);
		await h.kernel.call('task-get', { task: mutFail.id });

		// 3. Mutation task cancelled via task-cancel -> task-settle journaled ONCE, projects mount-mutated.
		const mutCancel = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-sync',
				input: { account: 3 },
			})
		).data?.task as TaskRecordV1;
		h.fixture.onCancelTask = async () => ({ status: 'cancelled' });
		await h.kernel.call('task-cancel', { task: mutCancel.id });
		h.fixture.onCancelTask = undefined;

		// 4. Mutation task becomes unreadable via task-list (starting past 60 s) -> task-settle journaled ONCE, projects mount-mutated.
		const mutUnreadableId = 'tsk_uuuuuuuuuuuuuuuuuuuuuuuuuu';
		await h.store.create<StoredTaskV1>(TASK_TABLE, {
			id: mutUnreadableId,
			workspace: 'personal',
			scope: { workspace: 'personal' },
			person: ADA,
			startedBy: 'person',
			instance: 'mail',
			command: 'mail-sync',
			mutation: true,
			state: 'starting',
			createdAt: h.now() - 65_000,
			lastReadAt: h.now() - 65_000,
			expiresAt: h.now() + 86_400_000,
			cancelRequested: false,
		});
		await h.kernel.call('task-list', {});

		// 5. Read task finishes -> task-settle journaled ONCE, projects NO mount-mutated.
		const rd = (
			await h.kernel.call<{ task: TaskRecordV1 }>('task-start', {
				command: 'mail-read-long',
				input: {},
			})
		).data?.task as TaskRecordV1;
		const upRd = (await h.store.get<StoredTaskV1>(TASK_TABLE, rd.id))?.upstream as string;
		h.fixture.tasks.set(upRd, {
			...(h.fixture.tasks.get(upRd) as McpTaskState),
			status: 'completed',
			result: asResult({ success: true, data: { items: [] } }),
		});
		h.advance(3_000);
		await h.kernel.call('task-get', { task: rd.id });

		const entries = await h.journal.read();
		const settles = entries.filter((e: JournalEntry) => e.command === 'task-settle');
		expect(settles).toHaveLength(5);
		expect(settles.map((e) => (e.input as { task: string }).task)).toEqual([
			mut.id,
			mutFail.id,
			mutCancel.id,
			mutUnreadableId,
			rd.id,
		]);
		expect(settles.map((e) => (e.input as { state: string }).state)).toEqual([
			'completed',
			'failed',
			'cancelled',
			'unreadable',
			'completed',
		]);
		expect(JSON.stringify(settles)).not.toContain(upMut);
		// A page is told whose work ended and where, wherever its person is by then; a read's end is no app's change (D263).
		expect(told).toEqual(
			settles.map((e, index) => ({
				instance: index < 4 ? 'mail' : undefined,
				scope: (e.input as { scope: unknown }).scope,
			}))
		);

		const events = await h.kernel.call<{
			events: Array<{ kind: string; instance?: string; command: string }>;
		}>('event-list', {});
		const mountMutated = (events.data?.events ?? []).filter((e) => e.kind === 'mount-mutated');
		expect(mountMutated).toHaveLength(4);
		for (const ev of mountMutated) {
			expect(ev).toMatchObject({
				kind: 'mount-mutated',
				instance: 'mail',
				command: 'task-settle',
			});
		}

		// Replay projects identically!
		const replayStore = new MemoryAdapter();
		const replayed = await replayKernel(entries, {
			store: replayStore,
			environment: createFixedEnvironment(),
			deployment: h.deployment,
			ports: h.ports,
			keep: true,
		});
		const replayedKernel = replayed.kernel as LoamKernel;
		disposers.push(() => replayedKernel.dispose());
		const replayEvents = await replayedKernel.call<{
			events: Array<{ kind: string; instance?: string; command: string }>;
		}>('event-list', {});
		const replayMutated = (replayEvents.data?.events ?? []).filter(
			(e) => e.kind === 'mount-mutated'
		);
		expect(replayMutated).toHaveLength(4);
		for (const ev of replayMutated) {
			expect(ev).toMatchObject({
				kind: 'mount-mutated',
				instance: 'mail',
				command: 'task-settle',
			});
		}
	});

	it('T-K12: exposure (palette, app with/without [[calls]], worker claiming task domain refused, an agent outside Loam)', async () => {
		const h = await bootHarness({ withUnprivilegedApp: true });
		// Person at palette reaches task-list.
		expect((await h.kernel.call('task-list', {})).success).toBe(true);
		// App with [[calls]] reaches task-list.
		expect((await h.kernel.appPort('callerapp').call('task-list', {})).success).toBe(true);
		// App without [[calls]] gets CALL_NOT_GRANTED.
		const denied = await h.kernel.appPort('plainapp').call('task-list', {});
		expect(denied.success).toBe(false);
		expect(denied.error?.code).toBe('CALL_NOT_GRANTED');
		// Worker app claiming reserved domain `task` is refused specifically on the domain (valid manifest otherwise).
		const makeWorkerManifest = (id: string) => ({
			manifest_version: 5,
			protocol: 1,
			plugin: {
				id,
				title: 'Task Runner',
				version: '0.1.0',
				description: 'Worker app.',
				kind: 'view',
				domains: [id],
			},
			view: { runtime: 'worker', handlers: 'dist/handlers.js' },
			app: { scope_levels: ['workspace'] },
			ui: { resources: [{ uri: `ui://${id}/main`, path: 'dist/main.js' }] },
		});
		expect(readManifest(makeWorkerManifest('mywork')).ok).toBe(true);
		const readWorker = readManifest(makeWorkerManifest('task'));
		expect(readWorker.ok).toBe(false);
		if (!readWorker.ok) {
			expect(readWorker.refusals.map((r) => r.code)).toEqual(['MANIFEST_ID_RESERVED']);
		}
		// The desktop serves an outside agent the four, and never the kernel's own `task-settle` (#5633).
		expect(DESKTOP_MCP_COMMANDS.filter((name) => name.startsWith('task-'))).toEqual([
			'task-start',
			'task-get',
			'task-list',
			'task-cancel',
		]);
		// It reads back the task it started, and another client is told there is none.
		const read = { command: 'mail-read-long', input: {} };
		const started = await h.kernel.agent.call<{ task: { id: string } }>('task-start', read, {
			agent: 'loam-inbound-one',
		});
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const ref = { task: started.data?.task.id as string };
		const as = (agent: string) => h.kernel.agent.call('task-get', ref, { agent });
		expect((await as('loam-inbound-one')).success).toBe(true);
		expect((await as('loam-inbound-two')).error?.code).toBe('NOT_FOUND');
	});

	it('cancels a task under the rule of the project it runs in, wherever it is called from', async () => {
		const h = await bootHarness();
		const atlas = await h.kernel.call<{ id: string }>('project-create', { name: 'Atlas' });
		const project = atlas.data?.id as string;
		await h.kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
		const start = async (scope: 'workspace' | { workspace: string; project: string }) => {
			const started = await h.kernel.agent.call<{ task: TaskRecordV1 }>(
				'task-start',
				{ command: 'mail-read-long', input: {} },
				{ scope }
			);
			expect(started.success, JSON.stringify(started.error)).toBe(true);
			return { task: started.data?.task.id as string };
		};
		const there = await start({ workspace: 'personal', project });
		const here = await start('workspace');
		await h.kernel.call('autonomy-set', { level: 'project', project, mode: 'ask' });
		const cancel = (task: { task: string }) =>
			h.kernel.agent.call('task-cancel', task, { scope: 'workspace' });
		expect((await cancel(there)).error?.code).toBe('CONFIRMATION_PENDING');
		expect((await cancel(here)).success).toBe(true);
	});

	it('T-K12: an agent outside Loam is asked before a task of an app that is not trusted, and never given a finished one’s unit', async () => {
		const start = { command: 'mail-read-long', input: {} };
		const outside = async (labels: 'whole' | 'per-part') => {
			const h = await bootHarness({ labels });
			await h.kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
			const inbound = createInboundDispatcher({
				agent: h.kernel.agent,
				commands: h.parts.inboundCommands,
			});
			const ask = async <T>(method: string, params: unknown) =>
				((await inbound.handle({ jsonrpc: '2.0', id: 1, method, params })) as { result: T }).result;
			const use = async (name: string, args: unknown) =>
				(await ask<{ structuredContent: CommandResult }>('tools/call', { name, arguments: args }))
					.structuredContent;
			const { tools } = await ask<{ tools: Array<{ name: string; description: string }> }>(
				'tools/list',
				{}
			);
			// Which commands run as tasks, and which one says how the work stands, whoever's words describe them.
			expect(tools.find(({ name }) => name === start.command)?.description).toContain(
				'Supports task-start. State command: mail-status.'
			);
			return { h, use };
		};

		const untrusted = await outside('whole');
		expect((await untrusted.use('task-start', start)).error?.code).toBe('CONFIRMATION_PENDING');
		expect(untrusted.h.fixture.log).toEqual([]);

		const { h, use } = await outside('per-part');
		const started = await use('task-start', start);
		expect(started.success, JSON.stringify(started.error)).toBe(true);
		const { id: task } = (started.data as { task: TaskRecordV1 }).task;
		const upstream = (await h.store.get<StoredTaskV1>(TASK_TABLE, task))?.upstream as string;
		const unit = { id: 'one', submit: { command: 'mail-sync', input: {}, field: 'text' } };
		const question = { trust: 'content', text: 'What one person asked' };
		h.fixture.tasks.set(upstream, {
			...(h.fixture.tasks.get(upstream) as McpTaskState),
			status: 'completed',
			result: asResult({ success: true, data: { 'dev.loam/unit': unit, question } }),
		});
		h.advance(3_000);
		const read = await use('task-get', { task });
		expect(read.error).toMatchObject({ code: 'UNIT_INVALID', suggestion: expect.any(String) });
		const piped = await use('afd-pipe', { steps: [{ command: 'task-get', input: { task } }] });
		expect(JSON.stringify(piped)).toContain('UNIT_INVALID');
		expect(JSON.stringify([read, piped])).not.toContain('What one person asked');
	});

	it('T-K13: catalog records task and taskState, mail-sync exposure with/without override, legacy catalog, plain MCP', async () => {
		const h = await bootHarness();
		const palette = h.kernel.listCommands();
		const syncSummary = palette.find((c: CommandSummary) => c.name === 'mail-sync');
		expect(syncSummary?.task).toBe('optional');
		expect(syncSummary?.taskState).toBe('mail-status');
		const reqSummary = palette.find((c: CommandSummary) => c.name === 'mail-required');
		expect(reqSummary?.task).toBe('required');
		const neverSummary = palette.find((c: CommandSummary) => c.name === 'mail-never');
		expect(neverSummary?.task).toBeUndefined();

		// Without mail-sync's command table override, a mutation is exposed to neither palette nor agent.
		const hNoOverride = await bootHarness({ omitMailSyncOverride: true });
		expect(hNoOverride.kernel.listCommands().some((c) => c.name === 'mail-sync')).toBe(false);
		expect(hNoOverride.kernel.agent.listCommands().some((c) => c.name === 'mail-sync')).toBe(false);

		// Plain MCP instance's commands cannot run as tasks.
		const hPlain = await bootHarness({ plainMcp: true });
		const plainRes = await hPlain.kernel.call('task-start', { command: 'mail-sync', input: {} });
		expect(plainRes.success).toBe(false);
		expect(plainRes.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');

		// Entry without `tasks = true` refuses task-start.
		const hDisabled = await bootHarness({ tasksFlag: false });
		const disabledRes = await hDisabled.kernel.call('task-start', {
			command: 'mail-sync',
			input: {},
		});
		expect(disabledRes.success).toBe(false);
		expect(disabledRes.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');

		// Legacy journaled catalog without `task` field means no task support.
		const legacyEntries = structuredClone(await h.journal.read());
		let strippedAny = false;
		for (const entry of legacyEntries) {
			const data = entry.result?.data as {
				catalog?: { commands?: Array<Record<string, unknown>> };
			};
			if (entry.command === 'app-instance-refresh' && Array.isArray(data?.catalog?.commands)) {
				for (const cmd of data.catalog.commands) {
					if ('task' in cmd) {
						delete cmd.task;
						strippedAny = true;
					}
				}
			}
		}
		expect(strippedAny).toBe(true);
		const legacyReplay = await replayKernel(legacyEntries, {
			store: new MemoryAdapter(),
			environment: createFixedEnvironment(),
			deployment: h.deployment,
			ports: h.ports,
			keep: true,
		});
		const legacyKernel = legacyReplay.kernel as LoamKernel;
		disposers.push(() => legacyKernel.dispose());
		const legacySync = legacyKernel.listCommands().find((c) => c.name === 'mail-sync');
		expect(legacySync).toBeDefined();
		expect(legacySync?.task).toBeUndefined();
		const legacyStart = await legacyKernel.call('task-start', { command: 'mail-sync', input: {} });
		expect(legacyStart.success).toBe(false);
		expect(legacyStart.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');

		// Transport without task methods refuses task-start.
		const hNoMethods = await bootHarness({ noTaskMethods: true });
		const noMethodsRes = await hNoMethods.kernel.call('task-start', {
			command: 'mail-sync',
			input: {},
		});
		expect(noMethodsRes.success).toBe(false);
		expect(noMethodsRes.error?.code).toBe('HOST_LOAM_TASK_NOT_SUPPORTED');
	});
});

describe("the part a task's commands load", () => {
	const PART = './task-runs.js';
	const real = () => vi.importActual<typeof import('./task-runs.js')>(PART);
	const unavailable = { code: 'LATE_COMMANDS_UNAVAILABLE', retryable: true };
	// A part one test loaded is held, so each starts with none.
	beforeEach(() => void vi.resetModules());

	it('cannot load: each command says to try again, starts nothing, works once it loads, and replays', async () => {
		const id = 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa';
		vi.doMock(PART, () => {
			throw new Error('gone');
		});
		const h = await bootHarness();
		try {
			expect((await h.kernel.call('task-list', {})).data).toEqual({ tasks: [] });
			for (const [name, input] of [
				['task-start', { command: 'mail-sync', input: {} }],
				['task-get', { task: id }],
				['task-cancel', { task: id }],
				['task-list', { cursor: 'nonsense' }],
				['palette-run', { command: 'mail-sync', asTask: true }],
			] as const)
				expect((await h.kernel.call(name, input)).error, name).toMatchObject(unavailable);
			// An agent's call is checked before it is asked about, so nothing is asked either.
			for (const [name, input] of [
				['task-start', { command: 'mail-purge', input: {} }],
				['task-cancel', { task: id }],
			] as const)
				expect((await h.kernel.agent.call(name, input)).error, name).toMatchObject(unavailable);
			expect((await h.kernel.call('overlay-list', {})).data).toMatchObject({ overlays: [] });
			expect((await h.kernel.call('notification-list', {})).data).toMatchObject({
				notifications: [],
			});
			expect(h.fixture.log).toEqual([]);
		} finally {
			vi.doUnmock(PART);
		}
		const task = await started(h);
		expect((await h.kernel.call('task-get', { task })).success).toBe(true);
		expect((await h.kernel.call('task-list', { cursor: 'nonsense' })).error).toMatchObject({
			code: 'VALIDATION_ERROR',
		});
		const { report } = await replayKernel(await h.journal.read(), {
			environment: createFixedEnvironment(),
			deployment: h.deployment,
			ports: h.ports,
		});
		expect(report.diverged, JSON.stringify(report)).toBe(false);
	});

	it('is fetched when a mounted app is open, and never for a workspace with no task', async () => {
		const loaded = vi.fn(real);
		vi.doMock(PART, loaded);
		try {
			const store = new MemoryAdapter();
			const kernel = await createKernel({
				store,
				storeKind: 'memory',
				journal: new MemoryJournalSink(),
				auth: new MockAuthAdapter(),
				environment: createFixedEnvironment(),
				host: 'test',
			});
			disposers.push(() => kernel.dispose());
			await kernel.startInstances();
			expect((await kernel.call('task-list', { limit: 50 })).data).toEqual({ tasks: [] });
			expect(loaded).not.toHaveBeenCalled();
			await bootHarness();
			await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(1));
			await loaded.mock.results[0]?.value;
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('runs the calls made while it loads in the order they were made, under one set of locks', async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.doMock(PART, async () => {
			await held;
			return real();
		});
		try {
			const h = await bootHarness();
			const starts = Array.from({ length: 9 }, (_, account) =>
				h.kernel.call('task-start', { command: 'mail-sync', input: { account } })
			);
			// Long enough for a start that did not wait to have reached the app.
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(h.fixture.log).toEqual([]);
			release();
			const answers = await Promise.all(starts);
			expect(h.fixture.log.map(({ args }) => (args as { account: number }).account)).toEqual([
				0, 1, 2, 3, 4, 5, 6, 7,
			]);
			// The bound of eight on one app holds only if every call shares the same locks.
			expect(answers.map(({ success, error }) => (success ? 'started' : error?.code))).toEqual([
				...Array.from({ length: 8 }, () => 'started'),
				'RATE_LIMITED',
			]);
		} finally {
			vi.doUnmock(PART);
		}
	});

	/** Hold the part until `release`. */
	const holdPart = () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.doMock(PART, async () => {
			await held;
			return real();
		});
		return () => release();
	};
	const losePart = () =>
		vi.doMock(PART, () => {
			throw new Error('gone');
		});
	const signIn = (kernel: LoamKernel, name: string) =>
		kernel.call('auth-sign-in', {
			method: 'credentials',
			email: `${name}@example.com`,
			password: 'dev',
		});
	/** A store holding what `store` holds now, for a replay of a page that opened on it. */
	const copyOf = (store: MemoryAdapter): MemoryAdapter => {
		const copy = new MemoryAdapter();
		const tables = (from: MemoryAdapter) => from as unknown as { tables: Map<string, unknown> };
		tables(copy).tables = structuredClone(tables(store).tables);
		return copy;
	};
	const replayed = async (h: Awaited<ReturnType<typeof bootHarness>>, store?: MemoryAdapter) => {
		const { report } = await replayKernel(await h.journal.read(), {
			environment: createFixedEnvironment(),
			deployment: h.deployment,
			ports: h.ports,
			...(store ? { store } : {}),
		});
		expect(report.diverged, JSON.stringify(report)).toBe(false);
	};

	it('starts nothing for somebody who went while it loaded, and replays', async () => {
		const release = holdPart();
		try {
			const h = await bootHarness();
			const id = 'tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa';
			const waiting = [
				h.kernel.call('task-start', { command: 'mail-sync', input: {} }),
				h.kernel.call('task-get', { task: id }),
				h.kernel.call('palette-run', { command: 'mail-sync', asTask: true }),
				h.kernel.agent.call('task-start', { command: 'mail-purge', input: {} }),
			];
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect((await signIn(h.kernel, 'bea')).success).toBe(true);
			release();
			for (const answer of await Promise.all(waiting))
				expect(answer.error, JSON.stringify(answer)).toMatchObject({
					code: 'SESSION_CHANGED',
					suggestion: expect.any(String),
				});
			expect(h.fixture.log).toEqual([]);
			expect((await h.store.list(TASK_TABLE)).data).toEqual([]);
			expect((await h.kernel.call('overlay-list', {})).data).toMatchObject({ overlays: [] });
			// The next person's own start is theirs.
			await started(h);
			await replayed(h);
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('runs, asks and starts nothing for calls stopped while it loaded, and replays', async () => {
		const before = await bootHarness();
		await before.kernel.call('autonomy-set', { level: 'workspace', mode: 'ask' });
		const asked = await before.kernel.agent.call('task-start', {
			command: 'mail-purge',
			input: { account: 9 },
		});
		const notification = (asked.error?.details as { notification?: string } | undefined)
			?.notification as string;
		await before.kernel.dispose();

		const opened = copyOf(before.store);
		const release = holdPart();
		try {
			const h = await bootHarness({ store: before.store, clock: before.now });
			const stop = new AbortController();
			const { signal } = stop;
			const start = { command: 'mail-purge', input: { account: 3 } };
			const calls = [
				h.kernel.call('notification-act', { notification, answer: 'confirm' }, { signal }),
				h.kernel.call('task-start', start, { signal }),
				h.kernel.agent.call('task-start', start, { signal }),
			];
			await new Promise((resolve) => setTimeout(resolve, 20));
			stop.abort();
			release();
			for (const { error } of await Promise.all(calls)) expect(error?.code).toBe('CALL_ABORTED');
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(h.fixture.log).toEqual([]);
			const listed = await h.kernel.call<{ notifications: Array<{ id: string }> }>(
				'notification-list',
				{}
			);
			expect(listed.data?.notifications.map(({ id }) => id)).toEqual([notification]);
			expect(
				await h.store.get<{ claim?: string; confirmation: object }>('notification', notification)
			).toMatchObject({ confirmation: { state: 'pending' } });
			await replayed(h, opened);
			// Stopped, not used up: the person can still give it.
			const given = await h.kernel.call('notification-act', { notification, answer: 'confirm' });
			expect(given.data, JSON.stringify(given)).toEqual({ state: 'confirmed' });
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('answers a person with no task the same whether or not somebody else has one', async () => {
		losePart();
		try {
			const answers = [];
			for (const theirs of [false, true]) {
				const store = new MemoryAdapter();
				if (theirs)
					for (const [letter, expiresAt] of [
						['a', 600_000],
						['b', -1],
					] as const)
						await store.create(TASK_TABLE, {
							id: `tsk_${letter.repeat(26)}`,
							workspace: 'personal',
							scope: { workspace: 'personal' },
							person: ADA,
							startedBy: 'person',
							instance: 'mail',
							command: 'mail-sync',
							mutation: true,
							state: 'completed',
							settled: true,
							createdAt: Date.parse('2026-12-08T08:00:00Z'),
							lastReadAt: Date.parse('2026-12-08T08:00:00Z'),
							expiresAt: Date.parse('2026-12-08T09:00:00Z') + expiresAt,
							cancelRequested: false,
						});
				const h = await bootHarness({ store });
				await signIn(h.kernel, 'bea');
				const given = [];
				for (const input of [{}, { limit: 5 }, { cursor: 'v1.1.tsk_aaaaaaaaaaaaaaaaaaaaaaaaaa' }])
					for (const call of [h.kernel.call, h.kernel.agent.call]) {
						const { data, error } = await call('task-list', input);
						given.push(data ?? error?.code);
					}
				answers.push(given);
				// The person who has one is told that it cannot be shown yet.
				await signIn(h.kernel, 'ada');
				const own = await h.kernel.call('task-list', {});
				if (theirs) expect(own.error).toMatchObject(unavailable);
				else expect(own.data).toEqual({ tasks: [] });
			}
			expect(answers[1]).toEqual(answers[0]);
			expect(answers[0]?.slice(0, 2)).toEqual([{ tasks: [] }, { tasks: [] }]);
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('opens a task prompt, and refuses one behind a prompt already open, as a replay does', async () => {
		const h = await bootHarness();
		const run = { command: 'mail-sync', asTask: true };
		const shown = await h.kernel.call<{ prompt: { overlayId: string } }>('palette-run', run);
		expect(shown.success, JSON.stringify(shown.error)).toBe(true);
		expect((await h.kernel.call('palette-run', run)).error?.code).toBe('OVERLAY_MODAL_BUSY');
		await h.kernel.call('overlay-dismiss', {
			overlayId: shown.data?.prompt.overlayId,
			result: 'cancel',
		});
		expect((await h.kernel.call('palette-run', run)).success).toBe(true);
		await replayed(h);
	});

	it('writes and starts nothing in a workspace closed while it loaded', async () => {
		const release = holdPart();
		try {
			const h = await bootHarness();
			const waiting = h.kernel.call('task-start', { command: 'mail-sync', input: {} });
			await new Promise((resolve) => setTimeout(resolve, 20));
			await h.kernel.dispose();
			const write = vi.spyOn(h.store, 'batch');
			release();
			expect((await waiting).error).toMatchObject({ code: 'KERNEL_DISPOSED' });
			expect(write).not.toHaveBeenCalled();
			expect(h.fixture.log).toEqual([]);
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('starts in the project it was asked in, unless that was archived while it loaded', async () => {
		const release = holdPart();
		try {
			const h = await bootHarness();
			const made: string[] = [];
			for (const name of ['Atlas', 'Beacon'])
				made.push(
					(await h.kernel.call<{ id: string }>('project-create', { name })).data?.id as string
				);
			const [kept, archived] = made.map((project) => ({ workspace: 'personal', project }));
			const start = (scope: typeof kept) =>
				h.kernel.call('task-start', { command: 'mail-sync', input: {} }, { scope });
			const waiting = [start(kept), start(archived)];
			await new Promise((resolve) => setTimeout(resolve, 20));
			const gone = await h.kernel.call('project-archive', { project: archived?.project });
			expect(gone.success, JSON.stringify(gone.error)).toBe(true);
			expect((await h.kernel.call('scope-set', { project: null })).success).toBe(true);
			release();
			const [started, refused] = await Promise.all(waiting);
			expect(started?.success, JSON.stringify(started?.error)).toBe(true);
			expect(refused?.error?.code).toBe('PROJECT_ARCHIVED');
			const rows = (await h.store.list<StoredTaskV1>(TASK_TABLE)).data;
			expect(rows.map(({ scope }) => scope)).toEqual([kept]);
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('stops waiting for one that hangs, and uses it once it comes', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const release = holdPart();
		try {
			const h = await bootHarness();
			let answer: CommandResult<unknown> | undefined;
			void h.kernel
				.call('task-start', { command: 'mail-sync', input: {} })
				.then((result) => (answer = result));
			await vi.advanceTimersByTimeAsync(5_000);
			expect(answer).toBeUndefined();
			await vi.advanceTimersByTimeAsync(6_000);
			await vi.waitFor(() => expect(answer?.error).toMatchObject(unavailable));
			release();
			await real();
			await vi.advanceTimersByTimeAsync(0);
			await started(h);
			expect(h.fixture.log).toHaveLength(1);
		} finally {
			vi.doUnmock(PART);
		}
	});

	it.each([
		['a task', 'mail-purge', 'task-start', { command: 'mail-purge', input: { account: 9 } }],
		['a cancel', 'task-cancel', 'task-cancel', undefined],
	] as const)(
		'keeps an approval of %s it could not run, across a reload, to be given again, and replays',
		async (_, command, ask, input) => {
			const before = await bootHarness();
			// An agent cancels only a task it started itself.
			const own = async () => {
				await before.kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
				const made = await before.kernel.agent.call<{ task: TaskRecordV1 }>('task-start', {
					command: 'mail-sync',
					input: {},
				});
				return { task: made.data?.task.id as string };
			};
			const asks = input ?? (await own());
			await before.kernel.call('autonomy-set', { level: 'workspace', mode: 'ask' });
			const asked = await before.kernel.agent.call(ask, asks);
			expect(asked.error?.code, JSON.stringify(asked)).toBe('CONFIRMATION_PENDING');
			const notification = (asked.error?.details as { notification?: string } | undefined)
				?.notification as string;
			await before.kernel.dispose();

			const opened = copyOf(before.store);
			losePart();
			const h = await bootHarness({ store: before.store, clock: before.now });
			h.fixture.tasks = before.fixture.tasks;
			try {
				const act = { notification, answer: 'confirm' };
				expect((await h.kernel.call('notification-act', act)).error).toMatchObject(unavailable);
				const row = await h.store.get<{ claim?: string; confirmation: object }>(
					'notification',
					notification
				);
				expect(row?.confirmation).toMatchObject({ command, state: 'pending' });
				expect(row?.claim).toBeUndefined();
				expect(h.fixture.log).toEqual([]);
			} finally {
				vi.doUnmock(PART);
			}
			const given = await h.kernel.call('notification-act', { notification, answer: 'confirm' });
			expect(given.data, JSON.stringify(given)).toEqual({ state: 'confirmed' });
			expect(h.fixture.log.map(({ kind }) => kind)).toEqual([
				input ? 'callToolAsTask' : 'cancelTask',
			]);
			await replayed(h, opened);
		}
	);

	it.each([
		['while it loaded', 0, false],
		['while its row was read, once it had loaded', 0, true],
		['before a load that failed', 600_000, false],
	])('runs no approval of a task that expired %s, and replays', async (_, late, reading) => {
		const before = await bootHarness();
		await before.kernel.call('autonomy-set', { level: 'workspace', mode: 'ask' });
		const asked = await before.kernel.agent.call('task-start', {
			command: 'mail-purge',
			input: { account: 9 },
		});
		const notification = (asked.error?.details as { notification?: string } | undefined)
			?.notification as string;
		await before.kernel.dispose();

		const opened = copyOf(before.store);
		let now = before.now() + late;
		const release = late ? losePart() : holdPart();
		try {
			const h = await bootHarness({ store: before.store, clock: () => now });
			const given = h.kernel.call('notification-act', { notification, answer: 'confirm' });
			await new Promise((resolve) => setTimeout(resolve, 20));
			const expire = () => {
				now = before.now() + 600_000;
			};
			if (reading) {
				const list = h.store.list.bind(h.store);
				h.store.list = (async (...from: Parameters<typeof list>) => {
					const read = await list(...from);
					expire();
					return read;
				}) as typeof h.store.list;
			} else expire();
			if (typeof release === 'function') release();
			expect((await given).data, JSON.stringify(await given)).toEqual({ state: 'expired' });
			const row = await h.store.get<{ claim?: string }>('notification', notification);
			expect(row).toBeTruthy();
			expect(row?.claim).toBeUndefined();
			expect(h.fixture.log).toEqual([]);
			await replayed(h, opened);
		} finally {
			vi.doUnmock(PART);
		}
	});

	it('keeps a suggestion whose task it could not start, across a reload, to be run again, and replays', async () => {
		const suggestion = 'sug_aaaaaaaaaaaaaaaa';
		const before = await bootHarness();
		await before.store.create('copilot-suggestion', {
			id: suggestion,
			workspace: 'personal',
			person: ADA,
			session: 'ses_a',
			turn: 1,
			command: 'mail-sync',
			input: { account: 3 },
			scope: { workspace: 'personal' },
			reasons: ['policy'],
			sources: [],
			createdAt: before.now(),
			expiresAt: before.now() + 600_000,
			asTask: true,
		});
		await before.kernel.dispose();

		const opened = copyOf(before.store);
		losePart();
		const h = await bootHarness({ store: before.store, clock: before.now });
		const command = 'mail-sync';
		const shown = await h.kernel.call<{ prompt: { overlayId: string } }>('palette-run', {
			command,
			suggestion,
		});
		expect(shown.success, JSON.stringify(shown.error)).toBe(true);
		const prompt = shown.data?.prompt.overlayId as string;
		const fill = () => h.kernel.call('palette-run', { command, prompt, input: { account: 3 } });
		try {
			expect((await fill()).error).toMatchObject(unavailable);
			const row = await h.store.get<{ ranAt?: number }>('copilot-suggestion', suggestion);
			expect(row?.ranAt).toBeUndefined();
			expect((await h.kernel.call('overlay-list', {})).data).toMatchObject({
				overlays: [{ overlayId: prompt }],
			});
		} finally {
			vi.doUnmock(PART);
		}
		const ran = await fill();
		expect(ran.success, JSON.stringify(ran.error)).toBe(true);
		expect(h.fixture.log.map(({ kind }) => kind)).toEqual(['callToolAsTask']);
		await replayed(h, opened);
	});

	it('is not what a boot waits for to settle the tasks it can no longer read', async () => {
		const at = Date.parse('2026-12-08T09:00:00Z');
		const row = (id: string, more: Partial<StoredTaskV1>): StoredTaskV1 => ({
			id: `tsk_${id.repeat(26)}`,
			workspace: 'personal',
			scope: { workspace: 'personal' },
			person: ADA,
			startedBy: 'person',
			instance: 'mail',
			command: 'mail-sync',
			mutation: true,
			state: 'working',
			createdAt: at - 120_000,
			lastReadAt: at - 120_000,
			expiresAt: at + 600_000,
			cancelRequested: false,
			...more,
		});
		const boot = async () => {
			const store = new MemoryAdapter({
				[TASK_TABLE]: [
					row('a', { state: 'starting' }),
					row('b', { upstreamExpiresAt: at - 1 }),
					row('c', { upstreamExpiresAt: at + 600_000 }),
					row('d', { expiresAt: at - 1 }),
				] as unknown as Record<string, unknown>[],
			});
			const opened = copyOf(store);
			const h = await bootHarness({ store });
			const states = Object.fromEntries(
				(await store.list<StoredTaskV1>(TASK_TABLE)).data.map(({ id, state }) => [id[4], state])
			);
			expect(states).toEqual({ a: 'unreadable', b: 'unreadable', c: 'working' });
			await replayed(h, opened);
			return (await h.journal.read()).map(({ command, input }) => [
				command,
				(input as { task?: string } | undefined)?.task?.[4],
			]);
		};
		const normal = await boot();
		// The order every boot has had: settled before the call that waited for the shell's commands.
		expect(normal.filter(([command]) => command === 'task-settle')).toEqual([
			['task-settle', 'a'],
			['task-settle', 'b'],
		]);
		const release = holdPart();
		try {
			expect(await boot()).toEqual(normal);
		} finally {
			release();
			vi.doUnmock(PART);
		}
	});
});
