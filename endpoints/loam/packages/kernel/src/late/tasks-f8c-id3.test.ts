/**
 * @fileoverview Regression test for Mail F8c finding ID 3: a specialist's `task-get`, `task-list`,
 * and `task-cancel` are restricted to records whose `command` is in the specialist's `allowedSet`
 * and still pin-live (`isPinnedToolLive`). A pack specialist pinned only to `acme-search` cannot
 * see, read, or cancel the parent agent's `mail-sync` task.
 */

import { createHash } from 'node:crypto';
import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV5, PackManifestV1, ProjectionV5 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import { createFixedEnvironment } from '../testing.js';
import type {
	KernelPorts,
	McpTaskInfo,
	McpTaskState,
	McpToolCallResult,
	MountTransport,
} from '../types.js';
import type { TaskRecordV1 } from './tasks.js';

const asResult = (body: unknown): McpToolCallResult => ({
	structuredContent: body,
	content: [{ type: 'text', text: JSON.stringify(body) }],
});

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (disposers.length > 0) await disposers.pop()?.();
});

function makeMountedTransport(
	tools: Array<{ name: string; mutation: boolean; task?: 'optional' | 'required' }>,
	now: () => number
) {
	let seq = 0;
	const tasks = new Map<string, McpTaskState>();
	const cancelled: string[] = [];
	const transport: MountTransport = {
		async connect() {
			return { protocolVersion: '2026-07-28' };
		},
		async listTools() {
			return [];
		},
		async callTool(name, args) {
			if (name === 'afd-help') {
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
				const asked = (args as { command: string[] }).command;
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
							...(found.task ? { task: found.task } : {}),
							inputSchema: { type: 'object', properties: {} },
							found: true,
							callable: true,
						};
					}),
				});
			}
			return asResult({ success: true, data: {} });
		},
		async callToolAsTask(name) {
			const id = `up_${name}_${++seq}`;
			const info: McpTaskInfo = {
				taskId: id,
				status: 'working',
				createdAt: new Date(now()).toISOString(),
				ttlMs: 3_600_000,
				pollIntervalMs: 2_000,
			};
			tasks.set(id, { ...info });
			return { task: info };
		},
		async getTask(id) {
			const found = tasks.get(id);
			if (!found) throw Object.assign(new Error('unknown'), { code: 'MOUNT_TASK_UNKNOWN' });
			return structuredClone(found);
		},
		async cancelTask(id) {
			cancelled.push(id);
			const found = tasks.get(id);
			if (found) tasks.set(id, { ...found, status: 'cancelled' });
			return { status: 'cancelled' };
		},
		async close() {},
	};
	return { transport, tasks, cancelled };
}

describe('F8c ID 3: specialist task-* access restricted to live allowed tools', () => {
	it('forbids a acme-search pack specialist from listing, reading, or cancelling the parent agent mail-sync task', async () => {
		const clockMs = Date.parse('2026-12-08T09:00:00Z');
		const mail = makeMountedTransport(
			[{ name: 'mail-sync', mutation: true, task: 'optional' }],
			() => clockMs
		);
		const notes = makeMountedTransport(
			[{ name: 'acme-search', mutation: false, task: 'optional' }],
			() => clockMs
		);

		const mailManifest = {
			manifest_version: 2,
			protocol: 1,
			plugin: {
				id: 'mail',
				title: 'Mail',
				version: '0.1.0',
				description: 'Mail mount.',
				kind: 'mounted',
				domains: ['mail'],
			},
			mount: { prefix: 'mail', transport: 'http' },
		} as unknown as ManifestV5;

		const notesManifest = {
			manifest_version: 2,
			protocol: 1,
			plugin: {
				id: 'acme',
				title: 'Acme',
				version: '0.1.0',
				description: 'Acme mount.',
				kind: 'mounted',
				domains: ['acme'],
			},
			mount: { prefix: 'acme', transport: 'http' },
		} as unknown as ManifestV5;

		const packManifest: PackManifestV1 = {
			pack_version: 1,
			id: 'acme-pack',
			title: 'Acme Pack',
			version: '1.0.0',
			description: 'Pack with a specialist pinned only to acme-search.',
			bundleSha256: 'b'.repeat(64),
			skills: [],
			commands: [],
			specialists: [
				{
					id: 'searcher',
					title: 'Acme Searcher',
					description: 'Searches notes only.',
					instructions: 'Use acme-search.',
					tools: [{ tool: 'acme-search', instance: 'acme', app: 'acme' }],
					budget: { calls: 10, rounds: 4 },
				},
			],
			candidateConnectors: [],
		};
		const packJson = `${JSON.stringify(packManifest, null, '\t')}\n`;
		const packSha = createHash('sha256').update(packJson).digest('hex');

		const deployment: ProjectionV5 = {
			deployment_version: 5,
			generation: 'id3-test',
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
					approvals: 'none',
					tasks: true,
					expose: { agent: true, palette: true },
					commands: { 'mail-sync': { expose: { agent: true, palette: true } } },
				} as never,
				{
					instance: 'acme',
					app: 'acme',
					package: 'apps/notes/',
					order: 2,
					prefix: 'acme',
					audience: 'person',
					transport: 'http',
					route: 'mounts/notes/mcp',
					labels: 'per-part',
					approvals: 'none',
					tasks: true,
					expose: { agent: true, palette: true },
					commands: { 'acme-search': { expose: { agent: true, palette: true } } },
				} as never,
			],
			packs: [
				{
					id: 'acme-pack',
					title: 'Acme Pack',
					version: '1.0.0',
					bundleSha256: 'b'.repeat(64),
					manifestSha256: packSha,
					enabled: true,
					scopeLevels: ['workspace', 'project'],
					package: 'packs/acme-pack/',
				},
			],
		};

		const manifests: Record<string, ManifestV5> = { mail: mailManifest, notes: notesManifest };
		const ports: KernelPorts = {
			baseUrl: 'http://loam.test/',
			async fetchJson(url) {
				const m = /\/apps\/([^/]+)\/app-manifest\.json$/.exec(url);
				return structuredClone(manifests[m?.[1] ?? ''] as ManifestV5);
			},
			async fetchText(url) {
				if (url.endsWith('/packs/acme-pack/pack-manifest.json')) return packJson;
				throw new Error(`no text for ${url}`);
			},
			async fetchBytes(url) {
				if (url.endsWith('/packs/acme-pack/pack-manifest.json')) {
					return new TextEncoder().encode(packJson);
				}
				throw new Error(`no bytes for ${url}`);
			},
			async importNative() {
				throw new Error('no native');
			},
			openHandlerFrame() {
				throw new Error('no frame');
			},
			async mountTransport(entry) {
				return entry.instance === 'mail' ? mail.transport : notes.transport;
			},
		};

		let mStartRes!: CommandResult;
		let nStartRes!: CommandResult;
		let delegateRes!: unknown;
		let specialistTools: string[] = [];
		let specialistList!: CommandResult;
		let specialistGetMail!: CommandResult;
		let specialistCancelMail!: CommandResult;
		let specialistGetAcme!: CommandResult;
		let specialistStartMail!: CommandResult;
		let mailTaskId = '';
		let notesTaskId = '';
		let done!: () => void;
		const finished = new Promise<void>((resolve) => {
			done = resolve;
		});

		const kernel = await createKernel({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'desktop',
			clock: () => clockMs,
			deployment,
			ports,
			copilot: {
				providers: [{ id: 'mock', kind: 'anthropic', model: 'm1' }],
				runner: {
					start(run) {
						void (async () => {
							try {
								const mStart = (await run.agent.call('task-start', {
									command: 'mail-sync',
									input: {},
								})) as CommandResult<{ task: TaskRecordV1 }>;
								mStartRes = mStart;
								mailTaskId = mStart.data?.task.id ?? '';
								const nStart = (await run.agent.call('task-start', {
									command: 'acme-search',
									input: {},
								})) as CommandResult<{ task: TaskRecordV1 }>;
								nStartRes = nStart;
								notesTaskId = nStart.data?.task.id ?? '';

								const opened = await run.agent.delegateBegin?.(
									{ specialist: 'pack:acme-pack/searcher', input: { prompt: 'check tasks' } },
									{ rounds: 1, inputTokens: 10, outputTokens: 10 }
								);
								delegateRes = opened;
								if (opened?.ok) {
									specialistTools = opened.child.tools.map(({ name }) => name).sort();
									specialistStartMail = await opened.child.call('task-start', {
										command: 'mail-sync',
										input: {},
									});
									specialistList = await opened.child.call('task-list', {});
									specialistGetMail = await opened.child.call('task-get', { task: mailTaskId });
									specialistCancelMail = await opened.child.call('task-cancel', {
										task: mailTaskId,
									});
									specialistGetAcme = await opened.child.call('task-get', { task: notesTaskId });
									await opened.child.end('done', 'checked', undefined, 'nonce-id3');
								}
								run.settle({
									state: 'done',
									reply: 'ok',
									usage: { inputTokens: 1, outputTokens: 1 },
								});
							} finally {
								done();
							}
						})();
					},
				},
			},
		});
		disposers.push(() => kernel.dispose());

		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'ada@example.com',
			password: 'dev',
		});
		await kernel.startInstances();
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'mail',
			command: 'mail-sync',
			mode: 'act',
		});
		await kernel.call('autonomy-set', {
			level: 'workspace',
			instance: 'shell',
			command: 'task-cancel',
			mode: 'act',
		});

		const session = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		expect(session.success, JSON.stringify(session.error)).toBe(true);
		const sent = await kernel.call('copilot-message-send', {
			session: session.data?.session.id,
			text: 'delegate',
		});
		expect(sent.success, JSON.stringify(sent.error)).toBe(true);
		await finished;

		expect(mStartRes.success, JSON.stringify(mStartRes.error)).toBe(true);
		expect(nStartRes.success, JSON.stringify(nStartRes.error)).toBe(true);
		expect((delegateRes as { ok?: boolean } | undefined)?.ok, JSON.stringify(delegateRes)).toBe(
			true
		);
		expect(mailTaskId).toMatch(/^tsk_/);
		expect(notesTaskId).toMatch(/^tsk_/);

		// Its one command runs as a task, so it is given the three it needs to start, follow and stop one (#5634).
		expect(specialistTools).toEqual(['acme-search', 'task-cancel', 'task-get', 'task-start']);

		// Specialist cannot start mail-sync.
		expect(specialistStartMail.success).toBe(false);
		expect(specialistStartMail.error?.code).toBe('SPECIALIST_TOOL_REFUSED');

		// Specialist task-list MUST see acme-search task and MUST NOT see mail-sync task!
		expect(specialistList.success).toBe(true);
		const listedIds = ((specialistList.data as { tasks?: TaskRecordV1[] })?.tasks ?? []).map(
			(t) => t.id
		);
		expect(listedIds).toContain(notesTaskId);
		expect(listedIds).not.toContain(mailTaskId);

		// Specialist task-get and task-cancel on mail-sync task MUST return NOT_FOUND and NEVER cancel upstream!
		expect(specialistGetMail.success).toBe(false);
		expect(specialistGetMail.error?.code).toBe('NOT_FOUND');
		expect(specialistCancelMail.success).toBe(false);
		expect(specialistCancelMail.error?.code).toBe('NOT_FOUND');
		expect(mail.cancelled).toHaveLength(0);

		// Specialist CAN still read its allowed acme-search task.
		expect(specialistGetAcme.success).toBe(true);
	});
});
