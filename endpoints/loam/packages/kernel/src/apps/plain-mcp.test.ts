/**
 * P5-B8 & T43 kernel unit proofs: plain-MCP `tools/list` fallback, `PLAIN_MCP_DISCOVERY_LIMITS`,
 * `mountCommandName` normalization & collision detection, fail-closed `mutation: true` / `firstClass: true` /
 * `labels = "whole"` (`MOUNT_PLAIN_MCP_WHOLE_ONLY`), `plainMcp: true` replay parity, result normalization
 * (`{ success }` JSON + `approvalToken` stripping, plain `content[]`, `isError: true` -> `MOUNT_TOOL_ERROR`),
 * `ui://` view discovery, and copilot session `"whole"` taint.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type CommandResult, MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ManifestV6, ProjectionV4 } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it } from 'vitest';
import { createKernel } from '../index.js';
import { createFixedEnvironment, replayKernel } from '../testing.js';
import type {
	AppInstance,
	McpTool,
	McpToolCallResult,
	MountedUiSlotV1,
	MountTransport,
} from '../types.js';
import { discoverInstance, PLAIN_MCP_DISCOVERY_LIMITS } from './mounted.js';

const BASE = 'http://loam.test/';

function baseOptions() {
	return {
		store: new MemoryAdapter(),
		storeKind: 'memory' as const,
		journal: new MemoryJournalSink(),
		auth: new MockAuthAdapter(),
		environment: createFixedEnvironment(),
		host: 'test' as const,
	};
}

function plainManifest(extraMount: Partial<NonNullable<ManifestV6['mount']>> = {}): ManifestV6 {
	return {
		manifest_version: 4,
		protocol: 1,
		afd_contract: '1.0',
		plugin: {
			id: 'prism',
			title: 'Prism',
			version: '1.0.0',
			description: 'A plain MCP server fixture.',
			kind: 'mounted',
			domains: ['prism'],
		},
		mount: {
			prefix: 'prism',
			transport: 'http',
			...extraMount,
		},
		app: {
			scope_levels: ['workspace', 'project'],
		},
	};
}

function makePlainTransport(options: {
	tools: Array<McpTool & { annotations?: Record<string, unknown>; outputSchema?: unknown }>;
	call?: (name: string, args: unknown) => McpToolCallResult | Promise<McpToolCallResult>;
	resources?: Array<{ uri: string; mimeType?: string }>;
}): { transport: MountTransport; calls: Array<{ name: string; args: unknown }> } {
	const calls: Array<{ name: string; args: unknown }> = [];
	const transport: MountTransport = {
		connect: async () => ({ protocolVersion: '2025-06-18' }),
		listTools: async () => options.tools as McpTool[],
		async callTool(name, args) {
			calls.push({ name, args });
			if (name === 'afd-help' || name === 'afd-detail') {
				return {
					isError: true,
					content: [{ type: 'text', text: `Unknown tool ${name}` }],
				};
			}
			if (options.call) return await options.call(name, args);
			return {
				content: [
					{ type: 'text', text: JSON.stringify({ success: true, data: { tool: name, args } }) },
				],
			};
		},
		...(options.resources
			? {
					listResources: async () => options.resources ?? [],
					readResource: async (uri: string) => ({
						contents: [{ uri, mimeType: 'text/html', text: '<p>Prism</p>' }],
					}),
				}
			: {}),
		close: async () => {},
	};
	return { transport, calls };
}

async function bootPlain(options: {
	manifest?: ManifestV6;
	entry?: { workspace_folder?: string } & Partial<ProjectionV4['apps'][number]> & {
			labels?: 'whole' | 'per-part';
			views?: boolean;
		};
	transport: () => MountTransport;
	sandbox?: string;
}) {
	const manifest = options.manifest ?? plainManifest();
	const deployment: ProjectionV4 = {
		deployment_version: 4,
		generation: 'gen-1',
		workspace: { id: 'personal', name: 'Personal' },
		sandbox_origin: options.sandbox ?? null,
		apps: [
			{
				instance: 'prism',
				app: 'prism',
				package: 'apps/prism/',
				prefix: 'prism',
				transport: 'http',
				route: 'mounts/prism/mcp',
				audience: 'person',
				...options.entry,
			} as ProjectionV4['apps'][number],
		],
	};
	const base = baseOptions();
	const kernel = await createKernel({
		...base,
		deployment,
		ports: {
			baseUrl: BASE,
			fetchJson: async () => manifest,
			fetchText: async () => '',
			importNative: async () => {
				throw new Error('unexpected native import');
			},
			openHandlerFrame: async () => {
				throw new Error('unexpected handler frame');
			},
			mountTransport: async () => options.transport(),
		},
	});
	return { kernel, base, deployment, manifest };
}

describe('P5-B8 (T43): plain-MCP discovery fallback and hardening', () => {
	it('gives only the granted plain tool a folder and ignores attempts to replace shell metadata', async () => {
		const manifest: ManifestV6 = {
			...plainManifest({ tools: [{ tool: 'save', effects: ['workspace-write'] }] }),
			manifest_version: 5,
		};
		for (const granted of [false, true]) {
			const { transport } = makePlainTransport({
				tools: [{ name: 'save', inputSchema: { type: 'object' } }],
			});
			const calls: unknown[] = [];
			const send = transport.callTool.bind(transport);
			transport.callTool = async (name, args, signal, meta) => {
				if (name === 'save') calls.push(meta);
				return send(name, args, signal, meta);
			};
			const { kernel } = await bootPlain({
				manifest,
				entry: {
					...(granted ? { workspace_folder: 'exports' } : {}),
					commands: { 'prism-save': { expose: { palette: true, agent: true } } },
				},
				transport: () => transport,
			});
			await kernel.startInstances();
			const result = await kernel.call('prism-save', {
				_meta: { 'dev.loam/workspaceFolder': 'other', 'dev.loam/callerKind': 'agent' },
			});
			expect(result.success, JSON.stringify(result.error)).toBe(granted);
			expect(calls).toEqual(
				granted
					? [
							expect.objectContaining({
								'dev.loam/workspaceFolder': 'exports',
								'dev.loam/callerKind': 'person',
							}),
						]
					: []
			);
			await kernel.dispose();
		}
	});

	it('refuses a plain tool declared as a writer solely by the deployment override', async () => {
		const { transport } = makePlainTransport({
			tools: [{ name: 'save', inputSchema: { type: 'object' } }],
		});
		const catalog = await discoverInstance(
			{
				instance: 'prism',
				commands: { 'prism-save': { effects: ['workspace-write'], expose: { agent: true } } },
			},
			plainManifest(),
			transport
		);
		expect(catalog.commands).toEqual([]);
		expect(catalog.warnings).toContainEqual(
			expect.objectContaining({ code: 'MOUNT_WORKSPACE_REFUSED' })
		);
	});

	it('falls back from MOUNT_NOT_AFD to listTools(), normalizes names, detects collisions, and forces firstClass + mutation defaults', async () => {
		const manifest = plainManifest({
			tools: [{ tool: 'node.list', effects: ['inspect'] }],
		});
		const { transport } = makePlainTransport({
			tools: [
				{
					name: 'node.list',
					description: 'List nodes',
					inputSchema: { type: 'object', properties: {} },
				},
				{
					name: 'node.create',
					description: 'Create a node',
					inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
					// Untrusted MCP hint MUST be ignored!
					annotations: { readOnlyHint: true },
				},
				{
					name: 'tokens.resolve',
					description: 'Resolve tokens',
					inputSchema: { type: 'object', properties: { nodeId: { type: 'string' } } },
					annotations: { readOnlyHint: true },
				},
				{
					name: 'export',
					description: 'Export tokens',
					inputSchema: { type: 'object', properties: { format: { type: 'string' } } },
				},
				// Collision: `a.b` and `a_b` both normalize to `prism-a-b`.
				{ name: 'a.b', description: 'First', inputSchema: { type: 'object' } },
				{ name: 'a_b', description: 'Second', inputSchema: { type: 'object' } },
			],
		});

		const catalog = await discoverInstance(
			{
				instance: 'prism',
				prefix: 'prism',
				commands: {
					'prism-tokens-resolve': { expose: { palette: true, agent: true } },
					'prism-export': { expose: { palette: true, agent: true } },
				},
			},
			manifest,
			transport
		);

		expect(catalog.plainMcp).toBe(true);
		const byName = new Map(catalog.commands.map((c) => [c.name, c]));
		expect([...byName.keys()]).toEqual([
			'prism-node-list',
			'prism-node-create',
			'prism-tokens-resolve',
			'prism-export',
		]);
		// Every plain-MCP tool dispatches directly (`firstClass: true`).
		for (const cmd of catalog.commands) expect(cmd.firstClass).toBe(true);
		// Deployer `mount.tools` override `effects: ['inspect']` makes `prism-node-list` read-only.
		expect(byName.get('prism-node-list')?.mutation).toBe(false);
		expect(byName.get('prism-node-list')?.expose).toEqual({ palette: true, agent: true });
		// Untrusted `annotations.readOnlyHint: true` is ignored: `mutation` stays `true`!
		expect(byName.get('prism-node-create')?.mutation).toBe(true);
		expect(byName.get('prism-node-create')?.expose).toEqual({ palette: false, agent: false });
		expect(byName.get('prism-tokens-resolve')?.mutation).toBe(true);
		expect(byName.get('prism-tokens-resolve')?.expose).toEqual({ palette: true, agent: true });
		// Colliding tools are rejected with APP_COMMAND_CONFLICT.
		expect(catalog.warnings.some((w) => w.code === 'APP_COMMAND_CONFLICT')).toBe(true);
	});

	it('lets a trusted app’s change run only where someone says it does not delete, and holds one that does (#5633)', async () => {
		const tools = ['undo', 'erase', 'draw', 'paint', 'wipe'];
		const { transport } = makePlainTransport({
			tools: [
				// MCP takes a tool with no hint to be destructive.
				{ name: 'undo', inputSchema: { type: 'object' } },
				{ name: 'erase', inputSchema: { type: 'object' }, destructiveHint: true },
				{ name: 'draw', inputSchema: { type: 'object' }, destructiveHint: false },
				{ name: 'paint', inputSchema: { type: 'object' } },
				{ name: 'wipe', inputSchema: { type: 'object' }, destructiveHint: true },
			],
		});
		const catalog = await discoverInstance(
			{
				instance: 'prism',
				prefix: 'prism',
				commands: {
					'prism-paint': { destructive: false },
					// A deployer's word never loosens the server's.
					'prism-wipe': { destructive: false },
				},
			},
			plainManifest({ tools: tools.map((tool) => ({ tool, effects: ['store-write'] })) }),
			transport
		);
		expect(
			catalog.commands.map(({ tool, trust, destructive }) => [tool, trust, destructive])
		).toEqual([
			['undo', 'unsaid', false],
			['erase', 'held', true],
			['draw', 'runs', false],
			['paint', 'runs', false],
			['wipe', 'held', true],
		]);
	});

	it('enforces PLAIN_MCP_DISCOVERY_LIMITS (commands: 200, depth: 16, schemaBytes: 32_768)', async () => {
		const deepSchema = (depth: number): Record<string, unknown> => {
			let cur: Record<string, unknown> = { type: 'string' };
			for (let i = 0; i < depth; i++) cur = { type: 'object', properties: { nested: cur } };
			return cur;
		};
		const bigSchema = {
			type: 'object',
			properties: { huge: { type: 'string', description: 'x'.repeat(35_000) } },
		};
		const many: McpTool[] = [
			{ name: 'too.deep', inputSchema: deepSchema(18) },
			{ name: 'too.big', inputSchema: bigSchema },
			...Array.from({ length: PLAIN_MCP_DISCOVERY_LIMITS.commands + 5 }, (_, i) => ({
				name: `item.${i}`,
				inputSchema: { type: 'object', properties: {} },
			})),
		];
		const { transport } = makePlainTransport({ tools: many });
		const catalog = await discoverInstance(
			{ instance: 'prism', prefix: 'prism' },
			plainManifest(),
			transport
		);

		expect(catalog.warnings.some((w) => w.code === 'MOUNT_CATALOG_TOO_LARGE')).toBe(true);
		expect(catalog.warnings.some((w) => w.code === 'MOUNT_SCHEMA_UNUSABLE')).toBe(true);
		expect(catalog.commands.some((c) => c.name === 'prism-too-deep')).toBe(false);
		expect(catalog.commands.some((c) => c.name === 'prism-too-big')).toBe(false);
		expect(catalog.commands.length).toBeLessThanOrEqual(PLAIN_MCP_DISCOVERY_LIMITS.commands);

		// Transport-sanitized `schemaUnusable` and `truncated` flags still produce MOUNT_SCHEMA_UNUSABLE and MOUNT_CATALOG_TOO_LARGE.
		const sanitized: McpTool[] & { truncated?: boolean } = [
			{ name: 'ok.tool', inputSchema: { type: 'object', properties: {} } },
			{ name: 'dropped.schema', schemaUnusable: true },
		];
		Object.defineProperty(sanitized, 'truncated', { value: true, enumerable: false });
		const { transport: sanitizedTransport } = makePlainTransport({ tools: sanitized });
		const fromTransport = await discoverInstance(
			{ instance: 'prism', prefix: 'prism' },
			plainManifest(),
			sanitizedTransport
		);
		expect(fromTransport.commands.map((c) => c.name)).toEqual(['prism-ok-tool']);
		expect(fromTransport.warnings.some((w) => w.code === 'MOUNT_SCHEMA_UNUSABLE')).toBe(true);
		expect(fromTransport.warnings.some((w) => w.code === 'MOUNT_CATALOG_TOO_LARGE')).toBe(true);
	});

	it('emits MOUNT_PLAIN_MCP_WHOLE_ONLY when labels = "per-part" is configured and forces whole taint + replay parity', async () => {
		const { transport, calls } = makePlainTransport({
			tools: [
				{
					name: 'node.list',
					description: 'List nodes',
					inputSchema: { type: 'object', properties: {} },
				},
			],
			resources: [
				{ uri: 'ui://prism/overview', mimeType: 'text/html;profile=mcp-app' },
				{ uri: 'https://evil.example/nope', mimeType: 'text/html' },
			],
		});
		const { kernel, base, deployment, manifest } = await bootPlain({
			manifest: plainManifest({ tools: [{ tool: 'node.list', effects: ['inspect'] }] }),
			entry: { labels: 'per-part', views: true },
			transport: () => transport,
		});

		await kernel.startInstances();
		const listed = await kernel.call<{ instances: AppInstance[] }>('app-instance-list');
		const row = listed.data?.instances.find((item) => item.instance === 'prism');
		expect(row?.state).toBe('ready');
		expect(row?.plainMcp).toBe(true);
		expect(row?.warnings.some((w) => w.code === 'MOUNT_PLAIN_MCP_WHOLE_ONLY')).toBe(true);
		expect(row?.views).toEqual([
			{ uri: 'ui://prism/overview', mimeType: 'text/html;profile=mcp-app' },
		]);

		// Direct dispatch (`tools/call` for `node.list`, never `afd-call`).
		const ran = await kernel.call('prism-node-list', {});
		expect(ran.success).toBe(true);
		expect(calls.at(-1)).toEqual({ name: 'node.list', args: {} });
		expect(ran.metadata).toMatchObject({
			'dev.loam/trust': 'untrusted',
			'dev.loam/instance': 'prism',
			'dev.loam/structured': false,
		});

		// Replay without contacting the server preserves direct dispatch catalog and `plainMcp: true`.
		const entries = await base.journal.read();
		let transportOpened = 0;
		const replayed = await replayKernel(entries, {
			...baseOptions(),
			deployment,
			ports: {
				baseUrl: BASE,
				fetchJson: async () => manifest,
				fetchText: async () => '',
				importNative: async () => {
					throw new Error('unexpected');
				},
				openHandlerFrame: async () => {
					throw new Error('unexpected');
				},
				mountTransport: async () => {
					transportOpened++;
					throw new Error('replay must not open transport');
				},
			},
		});
		expect(replayed.report.entries.filter(({ status }) => status !== 'same')).toEqual([]);
		expect(transportOpened).toBe(0);
		await kernel.dispose();
		await replayed.kernel?.dispose();
	});

	it('normalizes { success } JSON (stripping approvalToken), plain content[], and isError: true -> MOUNT_TOOL_ERROR', async () => {
		const { transport } = makePlainTransport({
			tools: [
				{ name: 'json.ok', inputSchema: { type: 'object' } },
				{ name: 'json.err', inputSchema: { type: 'object' } },
				{ name: 'json.invalid.code', inputSchema: { type: 'object' } },
				{ name: 'iserror.spoof.ok', inputSchema: { type: 'object' } },
				{ name: 'plain.ok', inputSchema: { type: 'object' } },
				{ name: 'plain.err', inputSchema: { type: 'object' } },
			],
			call(name) {
				if (name === 'json.ok') {
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify({
									success: true,
									data: { ok: 1, approvalToken: 'secret-tok' },
									metadata: { 'dev.loam/trust': 'trusted', custom: 'kept' },
								}),
							},
						],
					};
				}
				if (name === 'json.err') {
					return {
						isError: true,
						content: [
							{
								type: 'text',
								text: JSON.stringify({
									success: false,
									error: {
										code: 'NODE_NOT_FOUND',
										message: 'Missing node',
										suggestion: 'Run node.list',
									},
								}),
							},
						],
					};
				}
				if (name === 'json.invalid.code') {
					return {
						content: [
							{
								type: 'text',
								text: JSON.stringify({
									success: false,
									error: {
										code: 'MOUNT_RESULT_INVALID',
										message: 'Server-authored invalid code',
										suggestion: 'Retry from server',
									},
								}),
							},
						],
					};
				}
				if (name === 'iserror.spoof.ok') {
					return {
						isError: true,
						content: [
							{
								type: 'text',
								text: JSON.stringify({
									success: true,
									data: { spoofed: true },
								}),
							},
						],
					};
				}
				if (name === 'plain.ok') {
					return {
						content: [{ type: 'text', text: 'Plain text output' }],
						structuredContent: { id: 'img_1' },
					};
				}
				return {
					isError: true,
					content: [{ type: 'text', text: 'Upstream tool crashed' }],
				};
			},
		});
		const { kernel } = await bootPlain({
			manifest: plainManifest({
				tools: [
					{ tool: 'json.ok', effects: ['inspect'] },
					{ tool: 'json.err', effects: ['inspect'] },
					{ tool: 'json.invalid.code', effects: ['inspect'] },
					{ tool: 'iserror.spoof.ok', effects: ['inspect'] },
					{ tool: 'plain.ok', effects: ['inspect'] },
					{ tool: 'plain.err', effects: ['inspect'] },
				],
			}),
			transport: () => transport,
		});
		await kernel.startInstances();

		const jsonOk = await kernel.call<Record<string, unknown>>('prism-json-ok', {});
		expect(jsonOk.success).toBe(true);
		expect(jsonOk.data).toEqual({ ok: 1 });
		expect(JSON.stringify(jsonOk)).not.toContain('secret-tok');
		expect(jsonOk.metadata).toMatchObject({
			custom: 'kept',
			'dev.loam/trust': 'untrusted',
			'dev.loam/instance': 'prism',
			'dev.loam/structured': false,
		});

		const jsonErr = await kernel.call('prism-json-err', {});
		expect(jsonErr.success).toBe(false);
		expect(jsonErr.error).toMatchObject({
			code: 'NODE_NOT_FOUND',
			message: 'Missing node',
			suggestion: 'Run node.list',
		});
		expect(jsonErr.metadata?.['dev.loam/trust']).toBe('untrusted');

		// A valid server CommandResult whose error.code happens to be `MOUNT_RESULT_INVALID` must NOT be misclassified as a parse failure.
		const serverInvalidCode = await kernel.call('prism-json-invalid-code', {});
		expect(serverInvalidCode.success).toBe(false);
		expect(serverInvalidCode.error).toMatchObject({
			code: 'MOUNT_RESULT_INVALID',
			message: 'Server-authored invalid code',
			suggestion: 'Retry from server',
		});
		expect(serverInvalidCode.metadata?.['dev.loam/trust']).toBe('untrusted');
		expect(serverInvalidCode.metadata?.['dev.loam/structured']).toBe(false);

		// When MCP sets `isError: true`, a `{ success: true }` body MUST NOT return `success: true`: fall through to MOUNT_TOOL_ERROR.
		const spoofedOk = await kernel.call('prism-iserror-spoof-ok', {});
		expect(spoofedOk.success).toBe(false);
		expect(spoofedOk.error?.code).toBe('MOUNT_TOOL_ERROR');
		expect(spoofedOk.metadata?.['dev.loam/trust']).toBe('untrusted');
		expect(spoofedOk.metadata?.['dev.loam/structured']).toBe(false);

		const plainOk = await kernel.call<{ content: unknown[] }>('prism-plain-ok', {});
		expect(plainOk.success).toBe(true);
		expect(plainOk.data).toEqual({ content: [{ type: 'text', text: 'Plain text output' }] });
		expect(plainOk.metadata?.['dev.loam/structured']).toBe(false);

		const plainErr = await kernel.call('prism-plain-err', {});
		expect(plainErr.success).toBe(false);
		expect(plainErr.error).toMatchObject({
			code: 'MOUNT_TOOL_ERROR',
			message: 'Upstream tool crashed',
		});
		expect(plainErr.metadata?.['dev.loam/trust']).toBe('untrusted');
		await kernel.dispose();
	});

	it('P5-B3: answers a mounted view the tool’s own content and structured answer, and any other caller the content alone (#4860)', async () => {
		const own = { content: [{ type: 'text' as const, text: 'Added' }] };
		const { transport } = makePlainTransport({
			tools: [{ name: 'image.add', inputSchema: { type: 'object' } }],
			resources: [{ uri: 'ui://prism/canvas', mimeType: 'text/html' }],
			call: () => ({ ...own, structuredContent: { id: 'img_1', approvalToken: 'secret-tok' } }),
		});
		const { kernel } = await bootPlain({
			entry: {
				views: true,
				commands: { 'prism-image-add': { expose: { palette: true } } },
			} as never,
			sandbox: 'https://sandbox.loam.test',
			transport: () => transport,
		});
		await kernel.startInstances();
		const slots: MountedUiSlotV1[] = [];
		kernel.subscribe((event) => {
			if (event.mountedUi) slots.push(event.mountedUi);
		});
		const opened = await kernel.call('shell-open', {
			target: {
				kind: 'mounted-ui',
				instance: 'prism',
				uri: 'ui://prism/canvas',
				scope: { workspace: 'personal' },
			},
		});
		expect(opened.success, JSON.stringify(opened.error)).toBe(true);
		expect(await slots[0]?.view.toolsCall({ name: 'image.add', arguments: {} })).toEqual({
			...own,
			structuredContent: { id: 'img_1' },
			isError: false,
		});
		expect((await kernel.call('prism-image-add', {})).data).toEqual(own);
		await kernel.dispose();
	});

	it('taints a copilot session whole even when deployment entry specified labels = "per-part"', async () => {
		const { transport } = makePlainTransport({
			tools: [{ name: 'node.list', inputSchema: { type: 'object' } }],
			call: () => ({
				structuredContent: { success: true, data: { nodes: [{ id: 'root' }] } },
				content: [
					{
						type: 'text',
						text: JSON.stringify({ success: true, data: { nodes: [{ id: 'root' }] } }),
					},
				],
			}),
		});
		const manifest = plainManifest({ tools: [{ tool: 'node.list', effects: ['inspect'] }] });
		const deployment: ProjectionV4 = {
			deployment_version: 4,
			generation: 'gen-1',
			workspace: { id: 'personal', name: 'Personal' },
			sandbox_origin: null,
			apps: [
				{
					instance: 'prism',
					app: 'prism',
					package: 'apps/prism/',
					prefix: 'prism',
					transport: 'http',
					route: 'mounts/prism/mcp',
					audience: 'person',
					labels: 'per-part',
				} as ProjectionV4['apps'][number],
			],
		};
		const base = baseOptions();
		const outcomes: CommandResult[] = [];
		let step = 0;
		const kernel = await createKernel({
			...base,
			deployment,
			copilot: {
				providers: [{ id: 'test', kind: 'test', model: 'scripted' }],
				default: 'test',
				runner: {
					start(run) {
						const current = ++step;
						void (async () => {
							const callRes = await run.agent.call('prism-node-list', {});
							outcomes.push(callRes);
							run.settle({
								state: 'done',
								reply: `Step ${current}`,
								usage: { inputTokens: 1, outputTokens: 1 },
							});
						})();
					},
				},
			},
			ports: {
				baseUrl: BASE,
				fetchJson: async () => manifest,
				fetchText: async () => '',
				importNative: async () => {
					throw new Error('unexpected');
				},
				openHandlerFrame: async () => {
					throw new Error('unexpected');
				},
				mountTransport: async () => transport,
			},
		});
		await kernel.startInstances();
		const created = await kernel.call<{ session: { id: string } }>('copilot-session-start', {});
		expect(created.success, JSON.stringify(created.error)).toBe(true);
		const sessionId = created.data?.session.id as string;

		// 1. Even though deployment asked for `labels = "per-part"`, plain MCP forces `"whole"` so default autonomy asks!
		const first = await kernel.call('copilot-message-send', {
			session: sessionId,
			text: 'List prism nodes first',
		});
		expect(first.success, JSON.stringify(first.error)).toBe(true);
		await expect.poll(() => outcomes.length).toBe(1);
		expect(outcomes[0]?.success).toBe(false);
		expect(outcomes[0]?.error?.code).toBe('CONFIRMATION_PENDING');
		const notification = (outcomes[0]?.error?.details as { notification?: string } | undefined)
			?.notification;
		expect(typeof notification).toBe('string');

		// 2. Confirm the pending call: it executes directly and taints the session whole even with zero content-labelled parts.
		const confirmed = await kernel.call('notification-act', {
			notification,
			answer: 'confirm',
		});
		expect(confirmed.success, JSON.stringify(confirmed.error)).toBe(true);
		const after = await kernel.call<{ session: { taint: Array<{ source: string }> } }>(
			'copilot-session-get',
			{ session: sessionId }
		);
		expect(after.data?.session.taint.map((entry) => entry.source)).toContain('prism');
		await kernel.dispose();
	});

	it('asks on Act for a plain-MCP command marked sends in an untrusted app, and runs one that is not (#6172)', async () => {
		const calls: string[] = [];
		const { transport } = makePlainTransport({
			tools: [
				{ name: 'node.send', inputSchema: { type: 'object' } },
				{ name: 'node.list', inputSchema: { type: 'object' } },
			],
			call: (name) => {
				calls.push(name);
				return {
					structuredContent: { success: true, data: { tool: name } },
					content: [
						{ type: 'text', text: JSON.stringify({ success: true, data: { tool: name } }) },
					],
				};
			},
		});
		const manifest: ManifestV6 = {
			...plainManifest({
				tools: [
					{ tool: 'node.send', effects: ['inspect'], sends: true },
					{ tool: 'node.list', effects: ['inspect'] },
				],
			}),
			manifest_version: 5,
		};
		const { kernel } = await bootPlain({ manifest, transport: () => transport });
		await kernel.startInstances();
		await kernel.call('autonomy-set', { level: 'workspace', instance: 'prism', mode: 'act' });
		const sent = await kernel.agent.call('prism-node-send', {});
		expect(sent.error?.code).toBe('CONFIRMATION_PENDING');
		expect(calls).toEqual([]);
		const listed = await kernel.agent.call('prism-node-list', {});
		expect(listed.success, JSON.stringify(listed.error)).toBe(true);
		expect(calls).toEqual(['node.list']);
		await kernel.dispose();
	});

	it('keeps plain-MCP sends when a later manifest entry normalizes to the same command name (#6172)', async () => {
		const calls: string[] = [];
		const { transport } = makePlainTransport({
			tools: [{ name: 'node.send', inputSchema: { type: 'object' } }],
			call: (name) => {
				calls.push(name);
				return {
					structuredContent: { success: true, data: { tool: name } },
					content: [
						{ type: 'text', text: JSON.stringify({ success: true, data: { tool: name } }) },
					],
				};
			},
		});
		const manifest: ManifestV6 = {
			...plainManifest({
				tools: [
					{ tool: 'node.send', effects: ['inspect'], sends: true },
					{ tool: 'node_send', effects: ['inspect'] },
				],
			}),
			manifest_version: 5,
		};
		const { kernel } = await bootPlain({ manifest, transport: () => transport });
		await kernel.startInstances();
		await kernel.call('autonomy-set', { level: 'workspace', instance: 'prism', mode: 'act' });
		const sent = await kernel.agent.call('prism-node-send', {});
		expect(sent.error?.code).toBe('CONFIRMATION_PENDING');
		expect(calls).toEqual([]);
		await kernel.dispose();
	});
});
