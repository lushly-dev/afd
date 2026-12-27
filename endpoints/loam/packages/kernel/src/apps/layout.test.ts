import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import { type BootProjectionV2, readBoot } from '@lushly-dev/loam-manifest';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel } from '../kernel.js';
import type { LayoutStateV0 } from '../layout.js';
import {
	createFixedEnvironment,
	createFixturePorts,
	createScopedWorkspace,
	createTestKernel,
	PROBE_MANIFEST,
	probeDefinition,
	probeDeployment,
} from '../testing.js';
import type { LoamKernel } from '../types.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const packages = () =>
	createFixturePorts({
		'apps/probe/': { manifest: PROBE_MANIFEST, definition: probeDefinition() },
	});

async function boot() {
	const { kernel, journal } = await createTestKernel({
		deployment: probeDeployment(),
		ports: packages(),
	});
	kernels.push(kernel);
	return { kernel, journal };
}

const layoutOf = async (kernel: LoamKernel) =>
	(await kernel.call<LayoutStateV0>('layout-get')).data as LayoutStateV0;

describe('per-app layout (4.5)', () => {
	it('seeds the first open from the preset, with undeclared parts closed', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const layout = await layoutOf(kernel);
		expect(layout.sidebar).toEqual({ open: true, width: 300 });
		expect(layout.inspector.open).toBe(false);
		expect(layout.panel.open).toBe(false);
	});

	it('keeps each owner apart across a switch', async () => {
		const { kernel } = await boot();
		await kernel.call('layout-set', { sidebar: { width: 400 } });
		await kernel.call('app-open', { instance: 'probe' });
		await kernel.call('layout-set', { sidebar: { width: 220 } });
		expect((await layoutOf(kernel)).sidebar.width).toBe(220);
		await kernel.call('app-close');
		expect((await layoutOf(kernel)).sidebar.width).toBe(400);
		await kernel.call('app-open', { instance: 'probe' });
		expect((await layoutOf(kernel)).sidebar.width).toBe(220);
	});

	it('refuses opening an undeclared part, journaled, and still takes its size', async () => {
		const { kernel, journal } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const refused = await kernel.call('layout-set', { inspector: { open: true } });
		expect(refused.error?.code).toBe('LAYOUT_PART_UNDECLARED');
		expect(refused.error?.message).toContain('inspector');
		expect(refused.error?.suggestion).toContain('ui.surfaces.inspector');
		expect((await journal.read()).at(-1)?.result.error?.code).toBe('LAYOUT_PART_UNDECLARED');
		expect((await layoutOf(kernel)).inspector.open).toBe(false);
		expect((await kernel.call('layout-set', { inspector: { width: 300 } })).success).toBe(true);
		expect((await layoutOf(kernel)).inspector.width).toBe(300);
		// A declared part opens, and the compact drawer and sheet count as opening.
		expect((await kernel.call('layout-set', { panel: { open: true } })).success).toBe(true);
		expect(
			(await kernel.call('layout-set', { compact: { drawer: 'inspector' } })).error?.code
		).toBe('LAYOUT_PART_UNDECLARED');
		expect((await kernel.call('layout-set', { compact: { drawer: 'sidebar' } })).success).toBe(
			true
		);
	});

	it('leaves every part available with no app active', async () => {
		const { kernel } = await boot();
		expect((await kernel.call('layout-set', { inspector: { open: true } })).success).toBe(true);
	});

	it('closes every part of a refused app', async () => {
		const ports = createFixturePorts({ 'apps/probe/': { manifest: { bad: true } } });
		const { kernel } = await createTestKernel({ deployment: probeDeployment(), ports });
		kernels.push(kernel);
		await kernel.call('app-open', { instance: 'probe' });
		const layout = await layoutOf(kernel);
		expect([layout.sidebar.open, layout.inspector.open, layout.panel.open]).toEqual([
			false,
			false,
			false,
		]);
	});

	it('resets to the app first layout', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		await kernel.call('layout-set', { sidebar: { width: 450 } });
		const reset = await kernel.call<LayoutStateV0>('layout-reset');
		expect(reset.data?.sidebar.width).toBe(300);
		await kernel.call('app-close');
		expect((await layoutOf(kernel)).sidebar.width).toBe(260);
	});
});

describe("the agents' pane, the shell's own (#5767)", () => {
	it('is one for the person: open, and as wide, in every app and in none', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		// No app declares it, so none is asked.
		const set = await kernel.call('layout-set', { agents: { open: true, width: 420 } });
		expect(set.success).toBe(true);
		const kept = { open: true, width: 420 };
		expect((await layoutOf(kernel)).agents).toEqual(kept);
		await kernel.call('app-close');
		expect((await layoutOf(kernel)).agents).toEqual(kept);
		for (const section of ['projects', 'documents', 'account']) {
			expect((await kernel.call('section-open', { section })).success, section).toBe(true);
			expect((await layoutOf(kernel)).agents, section).toEqual(kept);
		}
		await kernel.call('layout-set', { agents: { width: 500 } });
		await kernel.call('app-open', { instance: 'probe' });
		expect((await layoutOf(kernel)).agents).toEqual({ open: true, width: 500 });
		const read = await kernel.call<{ state: LayoutStateV0 }>('view-state-get', {
			id: 'loam.layout',
		});
		expect(read.data?.state.agents).toEqual({ open: true, width: 500 });
	});

	it('has a drawer of its own in the compact class, which no app need declare', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		expect((await kernel.call('layout-set', { compact: { drawer: 'agents' } })).success).toBe(true);
		expect((await layoutOf(kernel)).compact.drawer).toBe('agents');
	});

	it('is not the app’s to put back, and an undo puts it back as it was', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const set = await kernel.call('layout-set', { agents: { open: true, width: 420 } });
		await kernel.call('layout-reset');
		expect((await layoutOf(kernel)).agents).toEqual({ open: true, width: 420 });
		const { undoCommand, undoArgs } = set;
		await kernel.call(undoCommand as string, undoArgs);
		expect((await layoutOf(kernel)).agents).toEqual({ open: false, width: 360 });
	});

	it('comes back when a `view-state-set` over an open app is undone, and nothing else moves', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const before = await layoutOf(kernel);
		const set = await kernel.call<{ state: LayoutStateV0; previous: LayoutStateV0 }>(
			'view-state-set',
			{ id: 'loam.layout', state: { agents: { open: true, width: 420 }, sidebar: { width: 222 } } }
		);
		expect(set.data?.previous).toEqual(before);
		expect(set.data?.state).toEqual(await layoutOf(kernel));
		expect(set.data?.state.agents).toEqual({ open: true, width: 420 });
		await kernel.call('layout-set', { panel: { open: true } });
		expect((await kernel.call(set.undoCommand as string, set.undoArgs)).success).toBe(true);
		expect(await layoutOf(kernel)).toEqual({ ...before, panel: { ...before.panel, open: true } });
	});

	it('is left alone by the undo of an app’s own changes', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		await kernel.call('layout-set', { sidebar: { width: 450 } });
		const reset = await kernel.call('layout-reset');
		const narrowed = await kernel.call('view-state-set', {
			id: 'loam.layout',
			state: { sidebar: { width: 222 } },
		});
		await kernel.call('layout-set', { agents: { open: true, width: 500 } });
		for (const [{ undoCommand, undoArgs }, width] of [
			[narrowed, 300],
			[reset, 450],
		] as const) {
			expect((await kernel.call(undoCommand as string, undoArgs)).success).toBe(true);
			expect(await layoutOf(kernel)).toMatchObject({
				sidebar: { width },
				agents: { open: true, width: 500 },
			});
		}
	});

	it('opens while a project’s layout is still being read', async () => {
		const { kernel, store, scopes } = await createScopedWorkspace();
		kernels.push(kernel);
		await kernel.call('app-open', { instance: 'dual' });
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const get = store.get.bind(store);
		const reads: string[] = [];
		store.get = (async (table: string, id: string) => {
			reads.push(id);
			if (id.endsWith(`@${scopes.atlas.project}`)) await held;
			return get(table, id);
		}) as typeof store.get;
		const elsewhere = kernel.call('layout-get', {}, { scope: scopes.atlas });
		await expect.poll(() => reads.join()).toContain(`@${scopes.atlas.project}`);
		await kernel.call('layout-set', { agents: { open: true, width: 420 } });
		release();
		expect((await elsewhere).success).toBe(true);
		expect((await layoutOf(kernel)).agents).toEqual({ open: true, width: 420 });
	});
});

describe('view-state on the layout (4.5)', () => {
	it('reads `loam.layout` from the active owner, and equals layout-get', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const read = await kernel.call<{ id: string; state: LayoutStateV0 }>('view-state-get', {
			id: 'loam.layout',
		});
		expect(read.data?.id).toBe('loam.layout');
		expect(read.data?.state).toEqual(await layoutOf(kernel));
	});

	it('writes `loam.layout` to the active owner, and the guard covers it', async () => {
		const { kernel } = await boot();
		await kernel.call('app-open', { instance: 'probe' });
		const set = await kernel.call<{ id: string }>('view-state-set', {
			id: 'loam.layout',
			state: { sidebar: { width: 222 } },
		});
		expect(set.data?.id).toBe('loam.layout');
		expect(set.undoArgs?.id).toBe('loam.layout.probe');
		expect((await layoutOf(kernel)).sidebar.width).toBe(222);
		const direct = await kernel.call<{ state: LayoutStateV0 }>('view-state-get', {
			id: 'loam.layout.probe',
		});
		expect(direct.data?.state.sidebar.width).toBe(222);
		await kernel.call('app-close');
		expect((await layoutOf(kernel)).sidebar.width).toBe(260);

		for (const id of ['loam.layout.probe']) {
			expect(
				(await kernel.call('view-state-set', { id, state: { sidebar: { width: 9999 } } })).error
					?.code
			).toBe('VALIDATION_ERROR');
			expect(
				(await kernel.call('view-state-set', { id, state: { inspector: { open: true } } })).error
					?.code
			).toBe('LAYOUT_PART_UNDECLARED');
		}
		expect(
			(await kernel.call('view-state-set', { id: 'loam.layout.nope', state: {} })).error?.code
		).toBe('VIEW_STATE_NOT_FOUND');
	});

	it('refuses a write to `loam.apps`, naming app-open', async () => {
		const { kernel, journal } = await boot();
		const refused = await kernel.call('view-state-set', {
			id: 'loam.apps',
			state: { active: 'probe' },
		});
		expect(refused.error?.code).toBe('VIEW_STATE_READ_ONLY');
		expect(refused.error?.suggestion).toContain('app-open');
		expect((await journal.read()).at(-1)?.result.error?.code).toBe('VIEW_STATE_READ_ONLY');
		const read = await kernel.call('view-state-get', { id: 'loam.apps' });
		expect(read.data).toEqual({
			id: 'loam.apps',
			state: { active: null, section: null, path: '' },
		});
		await kernel.call('app-open', { instance: 'probe' });
		expect((await kernel.call('view-state-get', { id: 'loam.apps' })).data).toEqual({
			id: 'loam.apps',
			state: { active: 'probe', section: null, path: '' },
		});
	});
});

describe('persistence', () => {
	async function persisted(store: MemoryAdapter, apps = probeDeployment()) {
		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment: apps,
			ports: packages(),
		});
		kernels.push(kernel);
		return kernel;
	}

	it('reopens the active app and each record under its own id, with the preset only first', async () => {
		const store = new MemoryAdapter();
		const first = await persisted(store);
		await first.call('layout-set', { sidebar: { width: 410 } });
		await first.call('app-open', { instance: 'probe' });
		await first.call('layout-set', { sidebar: { width: 222 } });
		await first.flush();

		const journal = new MemoryJournalSink();
		const second = await createKernel({
			store,
			storeKind: 'memory',
			journal,
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment: probeDeployment(),
			ports: packages(),
		});
		kernels.push(second);
		const list = await second.call<{ active: string }>('app-list');
		expect(list.data?.active).toBe('probe');
		expect((await second.call<LayoutStateV0>('layout-get')).data?.sidebar.width).toBe(222);
		expect((await journal.read()).map((entry) => entry.command)).toEqual([
			'app-list',
			'layout-get',
		]);
		await second.call('app-close');
		expect((await second.call<LayoutStateV0>('layout-get')).data?.sidebar.width).toBe(410);
	});

	it("reopens the agents' pane as it was left, whichever app was open then (#5767)", async () => {
		const store = new MemoryAdapter();
		// Saved before there was a pane.
		await store.update('settings', 'loam.layout', {
			id: 'loam.layout',
			category: 'view-state',
			value: { sidebar: { width: 410 }, panel: { open: true } },
		});
		const first = await persisted(store);
		expect((await layoutOf(first)).agents).toEqual({ open: false, width: 360 });
		await first.call('app-open', { instance: 'probe' });
		await first.call('layout-set', { agents: { open: true, width: 420 } });
		await first.call('layout-set', { sidebar: { width: 222 } });
		await first.flush();
		const second = await persisted(store);
		expect((await layoutOf(second)).agents).toEqual({ open: true, width: 420 });
		await second.call('app-close');
		expect(await layoutOf(second)).toMatchObject({
			sidebar: { width: 410 },
			agents: { open: true, width: 420 },
		});
		// What an app's own record holds of it does not come back.
		await second.call('layout-set', { agents: { open: false } });
		await second.flush();
		const third = await persisted(store);
		await third.call('app-open', { instance: 'probe' });
		expect((await layoutOf(third)).agents.open).toBe(false);
	});

	it("saves the agents' pane in one record, and no app's for it (#5767)", async () => {
		const store = new MemoryAdapter();
		const kernel = await persisted(store);
		await kernel.call('app-open', { instance: 'probe' });
		await kernel.call('layout-set', { agents: { open: true, width: 420 } });
		await kernel.flush();
		const saved = async (id: string) =>
			((await store.get('settings', id)) as { value?: Record<string, unknown> } | null)?.value;
		expect((await saved('loam.layout'))?.agents).toEqual({ open: true, width: 420 });
		// The app's own layout is as nobody changed it, so a later version of the app may still set its first one.
		expect(await saved('loam.layout.probe')).toBeUndefined();
		await kernel.call('layout-set', { sidebar: { width: 222 } });
		await kernel.flush();
		expect(await saved('loam.layout.probe')).toMatchObject({ sidebar: { width: 222 } });
		expect(await saved('loam.layout.probe')).not.toHaveProperty('agents');
	});

	it('closes a part a persisted record holds open, once the manifest no longer declares it', async () => {
		const store = new MemoryAdapter();
		await store.update('settings', 'loam.layout.probe', {
			id: 'loam.layout.probe',
			category: 'view-state',
			value: { inspector: { open: true }, compact: { drawer: 'inspector', sheet: false } },
		});
		const kernel = await persisted(store);
		await kernel.call('app-open', { instance: 'probe' });
		const layout = await layoutOf(kernel);
		expect(layout.inspector.open).toBe(false);
		expect(layout.compact.drawer).toBeNull();
		// A declared part in the same record is left as it was.
		expect((await kernel.call('layout-set', { panel: { open: true } })).success).toBe(true);
	});

	it('forgets an active app the deployment no longer lists', async () => {
		const store = new MemoryAdapter();
		const first = await persisted(store);
		await first.call('app-open', { instance: 'probe' });
		await first.flush();
		const second = await persisted(store, probeDeployment([]));
		expect((await second.call('app-list')).data).toEqual({ active: null, apps: [] });
		expect((await second.call<LayoutStateV0>('layout-get')).data?.sidebar.width).toBe(260);
	});
});

/**
 * #5670: the desktop leaves out a plugin whose manifest it can't read and names it in its projection's `host`. The app
 * that was open comes back with the plugin, unless the person has opened something else since.
 */
describe.each(['deployment', 'boot'] as const)('an open app left out for a while (%s)', (given) => {
	const listed = () => ({ ...probeDeployment(), deployment_version: 4, host: { kind: 'desktop' } });
	const leftOut = () => ({
		...probeDeployment([]),
		deployment_version: 4,
		generation: 'left-out',
		host: { kind: 'desktop', unreadable_plugins: ['probe'] },
	});

	async function start(store: MemoryAdapter, projection: object): Promise<LoamKernel> {
		const deployment = projection as ReturnType<typeof probeDeployment>;
		const kernel = await createKernel({
			store,
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			...(given === 'boot'
				? {
						boot: readBoot(projection) as BootProjectionV2,
						appsLoader: async () => ({ deployment, ports: packages() }),
					}
				: { deployment, ports: packages() }),
		});
		kernels.push(kernel);
		return kernel;
	}
	const activeIn = async (kernel: LoamKernel) =>
		(await kernel.call<{ active: string | null }>('app-list')).data?.active;
	/** One session: what `act` does in it, saved, and the app that was active when it began. */
	async function session(
		store: MemoryAdapter,
		projection: object,
		act: (kernel: LoamKernel) => Promise<unknown> = async () => {}
	) {
		const kernel = await start(store, projection);
		const active = await activeIn(kernel);
		await act(kernel);
		await kernel.flush();
		return active;
	}
	const open = (kernel: LoamKernel) => kernel.call('app-open', { instance: 'probe' });

	it('is not active while it is left out, and is again once it is back', async () => {
		const store = new MemoryAdapter();
		await session(store, listed(), open);
		// Twice, with a change of the shell's own each time, so the record is written while the app is away.
		for (const project of ['Atlas', 'Beacon'])
			expect(
				await session(store, leftOut(), async (kernel) => {
					await kernel.call('project-create', { name: project });
					await kernel.call('scope-set', { project: project.toLowerCase() });
					await kernel.call('scope-set', { project: null });
				})
			).toBeNull();
		expect(await session(store, listed())).toBe('probe');
	});

	it('stays closed when the person went somewhere else meanwhile', async () => {
		const store = new MemoryAdapter();
		await session(store, listed(), open);
		await session(store, leftOut(), (kernel) =>
			kernel.call('section-open', { section: 'projects' })
		);
		expect(await session(store, listed())).toBeNull();
	});
});
