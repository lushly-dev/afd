import { success } from '@lushly-dev/afd-core';
import type { LayoutStateV0 } from '@lushly-dev/loam-kernel';
import { inProcessWorker } from '@lushly-dev/loam-kernel/testing';
import {
	type AppCallContextV1,
	defineApp,
	type ManifestV1,
	type ManifestV5,
} from '@lushly-dev/loam-sdk';
import type { WorkerCallContextV1, WorkerHandlersV1 } from '@lushly-dev/loam-sdk/remote';
import { describe, expect, it } from 'vitest';
import { createAppTestKernel } from './index.js';

const noInput = { type: 'object', properties: {}, additionalProperties: false };

/** Hello's shape from the specification's sketch; step 4 runs the real app's scenario. */
const manifest = {
	manifest_version: 1,
	protocol: 1,
	plugin: {
		id: 'greeter',
		title: 'Greeter',
		version: '0.1.0',
		description: 'Remembers the names it greets.',
		kind: 'native',
		domains: ['greeter'],
	},
	native: { entry: 'dist/native.js' },
	grants: [
		{ name: 'store', reason: 'Keeps the names greeted.' },
		{ name: 'clock', reason: 'Stamps each greeting.' },
	],
	commands: [
		{
			name: 'greeter-greet',
			title: 'Greet someone',
			description: 'Greet someone and remember the name.',
			effects: ['store-write'],
			input_schema: {
				type: 'object',
				properties: { name: { type: 'string' } },
				required: ['name'],
				additionalProperties: false,
			},
		},
		{
			name: 'greeter-list',
			title: 'List greetings',
			description: 'List the names greeted.',
			effects: ['inspect'],
			input_schema: noInput,
		},
	],
	ui: { surfaces: { sidebar: { shape: 'list', command: 'greeter-list' } } },
} as unknown as ManifestV1;

const definition = defineApp({
	sdk: 1,
	handlers: {
		'greeter-greet': (async (input: { name: string }, context: AppCallContextV1) => {
			await context.store?.put(input.name, { at: context.now?.() });
			return success({ greeting: `Hello, ${input.name}!` });
		}) as never,
		'greeter-list': (async (_input: unknown, context: AppCallContextV1) => {
			const names = (await context.store?.list()) ?? [];
			return success({ items: names.map(({ key }) => ({ id: key, title: key })) });
		}) as never,
	},
});

describe('createAppTestKernel', () => {
	it("keeps D156's default with agents: 'ask', so an agent's change waits for the person (phase 5's 6.1)", async () => {
		const { kernel } = await createAppTestKernel({ manifest, definition, agents: 'ask' });
		const asked = await kernel.agent.call('greeter-greet', { name: 'Lin' });
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		expect((await kernel.call<{ items: unknown[] }>('greeter-list')).data?.items).toHaveLength(0);
		await kernel.dispose();
	});

	it('runs a scenario through both interfaces and replays it with zero differences', async () => {
		const { kernel, journal, replay } = await createAppTestKernel({ manifest, definition });
		const greeted = await kernel.call<{ greeting: string }>('greeter-greet', { name: 'Ada' });
		expect(greeted.data?.greeting).toBe('Hello, Ada!');
		await kernel.agent.call('greeter-greet', { name: 'Lin' });
		const listed = await kernel.call<{ items: unknown[] }>('greeter-list');
		expect(listed.data?.items).toHaveLength(2);
		expect((await journal.read()).at(-1)?.context).toEqual({
			app: 'greeter',
			instance: 'greeter',
			scope: { workspace: 'personal' },
		});
		const { report } = await replay();
		expect(report.diverged).toBe(false);
		// Stage B's own `workspace-deployment-apply`, the kit's row letting agents act (phase 5's 6.1), and the three calls.
		expect(report.same).toBe(5);
		await kernel.dispose();
	});

	it('P2-E4: runs in a project with `scope`, keeping its store apart from the workspace, and replays it', async () => {
		const { kernel, port, journal, replay } = await createAppTestKernel({
			manifest: { ...manifest, app: { scope_levels: ['workspace', 'project'] } } as ManifestV1,
			definition,
			scope: { project: 'atlas' },
		});
		await kernel.call('greeter-greet', { name: 'Ada' });
		const scoped = (await journal.read()).at(-1)?.context?.scope as { project?: string };
		expect(scoped.project).toMatch(/^prj_[0-9a-z]{10}$/);
		// The port follows the active scope, and a call at workspace level sees nothing of Atlas.
		expect((await port.call<{ items: unknown[] }>('greeter-list')).data?.items).toHaveLength(1);
		const workspace = await kernel.call<{ items: unknown[] }>(
			'greeter-list',
			{},
			{
				scope: 'workspace',
			}
		);
		expect(workspace.data?.items).toHaveLength(0);
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});

	it('P2-E4: narrows a workspace-only app to the workspace, with a project active', async () => {
		const { kernel, journal } = await createAppTestKernel({
			manifest,
			definition,
			scope: { project: 'atlas' },
		});
		await kernel.call('greeter-greet', { name: 'Ada' });
		expect((await journal.read()).at(-1)?.context?.scope).toEqual({ workspace: 'personal' });
		await kernel.dispose();
	});

	it('drives the layout through the view-state commands', async () => {
		const { kernel } = await createAppTestKernel({ manifest, definition });
		await kernel.call('app-open', { instance: 'greeter' });
		await kernel.call('view-state-set', { id: 'loam.layout', state: { sidebar: { width: 222 } } });
		const layout = await kernel.call<LayoutStateV0>('layout-get');
		expect(layout.data?.sidebar.width).toBe(222);
		await kernel.dispose();
	});

	it('runs a view app with no iframe', async () => {
		const view = {
			...manifest,
			plugin: { ...manifest.plugin, kind: 'view' },
			native: undefined,
			view: { handlers: 'handlers.html' },
		} as unknown as ManifestV1;
		const { kernel, replay } = await createAppTestKernel({ manifest: view, definition });
		expect((await kernel.call('greeter-greet', { name: 'Ada' })).success).toBe(true);
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});

	it('keeps only the grants it is given, so a test can run without one', async () => {
		const seen: { keys?: string[] } = {};
		const { kernel, port } = await createAppTestKernel({
			manifest,
			grants: ['store'],
			definition: defineApp({
				sdk: 1,
				handlers: {
					'greeter-greet': (async (_input: unknown, context: object) => {
						seen.keys = Object.keys(context);
						return success({});
					}) as never,
					'greeter-list': (async () => success({})) as never,
				},
			}),
		});
		await kernel.call('greeter-greet', { name: 'Ada' });
		expect(seen.keys).toContain('store');
		expect(seen.keys).not.toContain('now');
		expect(port.instance).toBe('greeter');
		await kernel.dispose();
	});

	it('imports a definition it is given as a function, with or without a default', async () => {
		const first = await createAppTestKernel({
			manifest,
			definition: async () => ({ default: definition }),
		});
		const second = await createAppTestKernel({ manifest, definition: async () => definition });
		await Promise.all([first.kernel.dispose(), second.kernel.dispose()]);
	});

	it('fails a definition whose import defines a global element', async () => {
		await expect(
			createAppTestKernel({
				manifest,
				definition: async () => {
					customElements.define('greeter-main', class extends HTMLElement {});
					return definition;
				},
			})
		).rejects.toMatchObject({
			code: 'APP_GLOBAL_ELEMENT',
			message: expect.stringContaining('greeter-main'),
		});
	});

	it('fails a definition already imported, since it watches from its own import', async () => {
		customElements.define('greeter-other', class extends HTMLElement {});
		await expect(createAppTestKernel({ manifest, definition })).rejects.toMatchObject({
			code: 'APP_GLOBAL_ELEMENT',
		});
		// Reported once: the next app is not blamed for it.
		const { kernel } = await createAppTestKernel({ manifest, definition });
		await kernel.dispose();
	});

	it('fails with the refusal of a manifest the kernel refuses', async () => {
		await expect(
			createAppTestKernel({
				manifest: { ...manifest, ui: { surfaces: { tray: {} } } } as never,
				definition,
			})
		).rejects.toMatchObject({ code: 'MANIFEST_UNKNOWN_SURFACE' });
	});

	it('refuses a mounted manifest, which has no handler', async () => {
		await expect(
			createAppTestKernel({
				manifest: { ...manifest, plugin: { ...manifest.plugin, kind: 'mounted' } } as never,
				definition,
			})
		).rejects.toMatchObject({ code: 'MOUNT_TRANSPORT_UNAVAILABLE' });
	});

	it('P8-G1: runs a v5 worker app with workerHandlers in process and replays with zero differences', async () => {
		const workerManifest = {
			...manifest,
			manifest_version: 5,
			plugin: { ...manifest.plugin, kind: 'view' },
			native: undefined,
			view: { runtime: 'worker', handlers: 'dist/handlers.js' },
			ui: {
				resources: [{ uri: 'ui://greeter/main', path: 'dist/view.js', title: 'Greeter' }],
				surfaces: { main: { resource: 'ui://greeter/main' } },
			},
		} as unknown as ManifestV5;
		const workerHandlers: WorkerHandlersV1 = {
			greet: async (input: { name: string }, ctx: WorkerCallContextV1) => {
				await ctx.store?.put(input.name, { at: ctx.now?.() });
				return success({ greeting: `Hello, ${input.name}!` });
			},
			list: async (_input: unknown, ctx: WorkerCallContextV1) => {
				const names = (await ctx.store?.list()) ?? [];
				return success({ items: names.map(({ key }) => ({ id: key, title: key })) });
			},
		};
		const { kernel, replay } = await createAppTestKernel({
			manifest: workerManifest,
			workerHandlers: async () => ({ default: workerHandlers }),
		});
		const greeted = await kernel.call<{ greeting: string }>('greeter-greet', { name: 'Ada' });
		expect(greeted.success).toBe(true);
		expect(greeted.data?.greeting).toBe('Hello, Ada!');
		const listed = await kernel.call<{ items: unknown[] }>('greeter-list');
		expect(listed.data?.items).toHaveLength(1);
		expect((await replay()).report.diverged).toBe(false);
		await kernel.dispose();
	});

	it('P8-G1: enforces admit, clone isolation and AbortSignal on inProcessWorker', async () => {
		const liveConfig: { nested: { label: string } } = { nested: { label: 'original' } };
		let dispatched = 0;
		let releasePending: (() => void) | undefined;
		const admitted: unknown[] = [];
		const worker = inProcessWorker(
			{
				mutate: async (_input: unknown, ctx: WorkerCallContextV1) => {
					(ctx.config.nested as { label: string }).label = 'mutated';
					const preAborted = new AbortController();
					preAborted.abort();
					const aborted = await ctx.client.call('greeter-list', {}, { signal: preAborted.signal });
					const refusedReq = await ctx.client.call('greeter-list', { pad: 'y'.repeat(300) });
					const inFlight = new AbortController();
					const pendingCall = ctx.client.call('greeter-list', {}, { signal: inFlight.signal });
					inFlight.abort();
					const inFlightAborted = await pendingCall;
					return success({
						abortedCode: aborted.error?.code ?? null,
						refusedReqCode: refusedReq.error?.code ?? null,
						refusedReqLimit: (refusedReq.error?.details as { limit?: number } | undefined)?.limit,
						inFlightAbortedCode: inFlightAborted.error?.code ?? null,
					});
				},
				oversized: async () => success({ payload: 'x'.repeat(300) }),
			},
			{
				admit(message) {
					admitted.push(message);
					if (JSON.stringify(message).length > 260) {
						return {
							rpcCode: -32000,
							code: 'MESSAGE_TOO_LARGE',
							message: 'Message exceeds limit',
							suggestion: 'Return less data',
							details: { limit: 260 },
						};
					}
					return undefined;
				},
			}
		);
		const onRequest = async () => {
			dispatched += 1;
			await new Promise<void>((resolve) => {
				releasePending = resolve;
			});
			return { structuredContent: success({}) };
		};
		const res = await worker.call(
			{
				callId: 'c1',
				command: 'mutate',
				input: {},
				context: { traceId: 't1', config: liveConfig, grants: [] },
			},
			undefined,
			onRequest
		);
		releasePending?.();
		expect(res.success).toBe(true);
		expect(res.data).toEqual({
			abortedCode: 'CALL_ABORTED',
			refusedReqCode: 'MESSAGE_TOO_LARGE',
			refusedReqLimit: 260,
			inFlightAbortedCode: 'CALL_ABORTED',
		});
		expect(liveConfig.nested.label).toBe('original');
		expect(dispatched).toBe(1);
		expect(admitted.length).toBeGreaterThanOrEqual(3);

		const refused = await worker.call(
			{
				callId: 'c2',
				command: 'oversized',
				input: {},
				context: { traceId: 't2', config: {}, grants: [] },
			},
			undefined,
			onRequest
		);
		expect(refused).toBeUndefined();
	});

	it('P8-G1: refuses mismatched workerHandlers/definition options', async () => {
		const workerManifest = {
			...manifest,
			manifest_version: 5,
			plugin: { ...manifest.plugin, kind: 'view' },
			native: undefined,
			view: { runtime: 'worker', handlers: 'dist/handlers.js' },
		} as unknown as ManifestV5;
		await expect(
			createAppTestKernel({ manifest: workerManifest, definition } as never)
		).rejects.toMatchObject({ code: 'APP_WORKER_UNAVAILABLE' });
		await expect(
			createAppTestKernel({ manifest, workerHandlers: {} } as never)
		).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
	});
});
