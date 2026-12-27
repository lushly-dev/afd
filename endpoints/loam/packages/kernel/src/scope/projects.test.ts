/** Who a project is for, what it is for, and finding it among hundreds (#5769). */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { type AppCallContextV1, success } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createScopedWorkspace,
	replayKernel,
	type ScopedWorkspace,
	type ScopedWorkspaceOptions,
	seedProjects,
} from '../testing.js';
import { createFixturePorts } from '../testing-probe.js';
import type { LoamKernel, ProjectV1 } from '../types.js';
import { scopedDeployment, scopedPackages } from './fixtures.js';
import { folded, searchProjects } from './project-search.js';
import { summaryRows } from './project-summary-rows.js';
import { forApp } from './scope-commands.js';

// The real rows, which one test holds while the project changes.
vi.mock('./project-summary-rows.js', { spy: true });

const OLU = { method: 'credentials', email: 'olu@example.com', password: 'x' };
const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

async function scoped(options: ScopedWorkspaceOptions = {}): Promise<ScopedWorkspace> {
	const workspace = await createScopedWorkspace({ empty: true, ...options });
	kernels.push(workspace.kernel);
	return workspace;
}

interface Listed {
	projects: ProjectV1[];
	total: number;
	customers: Array<{ customer: string | null; projects: number }>;
}
const list = async (kernel: LoamKernel, input: Record<string, unknown> = {}): Promise<Listed> =>
	(await kernel.call<Listed>('project-list', input)).data as Listed;
const slugs = ({ projects }: Listed): string[] => projects.map(({ slug }) => slug);

describe('who a project is for, and what it is for', () => {
	it('keeps them with single spaces, clears each with null, and undoes both', async () => {
		const { kernel, journal } = await scoped();
		const created = await kernel.call<ProjectV1>('project-create', {
			name: 'Shop',
			customer: '  Coast   Candles ',
			purpose: ' Sell candles\n online ',
		});
		expect(created.data).toMatchObject({
			customer: 'Coast Candles',
			purpose: 'Sell candles online',
		});
		const cleared = await kernel.call<ProjectV1>('project-update', {
			project: 'shop',
			customer: null,
		});
		expect(cleared.data?.customer).toBeNull();
		expect(cleared.data?.purpose).toBe('Sell candles online');
		expect(cleared.undoArgs).toEqual({ project: created.data?.id, customer: 'Coast Candles' });
		const back = await kernel.call<ProjectV1>('project-update', cleared.undoArgs);
		expect(back.data?.customer).toBe('Coast Candles');
		// What it had none of is undone to none.
		expect(back.undoArgs).toEqual({ project: created.data?.id, customer: null });
		// A change of something else leaves both.
		const renamed = await kernel.call<ProjectV1>('project-update', {
			project: 'shop',
			name: 'The shop',
		});
		expect(renamed.data).toMatchObject({
			customer: 'Coast Candles',
			purpose: 'Sell candles online',
		});
		expect(renamed.undoArgs).toEqual({ project: created.data?.id, name: 'Shop' });
		const { report } = await replayKernel(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it("leaves a project made with neither, or with null for them, as it was: the team's own", async () => {
		const { kernel } = await scoped();
		for (const fields of [{}, { customer: null, purpose: null }]) {
			const made = await kernel.call<ProjectV1>('project-create', {
				name: `Own ${Object.keys(fields).length}`,
				...fields,
			});
			expect(made.data?.customer ?? null).toBeNull();
			expect(made.data?.purpose ?? null).toBeNull();
		}
	});

	it('refuses an empty one and one too long, for either command', async () => {
		const { kernel } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		for (const [fields, code] of [
			[{ customer: '  ' }, 'PROJECT_CUSTOMER_INVALID'],
			[{ customer: 'x'.repeat(81) }, 'PROJECT_CUSTOMER_INVALID'],
			[{ purpose: '' }, 'PROJECT_PURPOSE_INVALID'],
			[{ purpose: 'x'.repeat(281) }, 'PROJECT_PURPOSE_INVALID'],
		] as const) {
			const made = await kernel.call('project-create', { name: 'Other', ...fields });
			expect(made.error).toMatchObject({ code, suggestion: expect.stringContaining('null') });
			const changed = await kernel.call('project-update', { project: 'shop', ...fields });
			expect(changed.error?.code).toBe(code);
		}
		expect((await list(kernel)).total).toBe(1);
	});

	it('undoes each way of changing the two, alone and together, back to none too', async () => {
		const { kernel, store } = await scoped();
		const made = await kernel.call<ProjectV1>('project-create', { name: 'Shop' });
		const id = made.data?.id as string;
		const texts = async () => {
			// The store's own, which is what a reload reads.
			const held = (await store.get<ProjectV1>('project', id)) as ProjectV1;
			return { customer: held.customer ?? null, purpose: held.purpose ?? null };
		};
		const both = { customer: 'Coast', purpose: 'Sell' };
		for (const [before, change] of [
			[{}, { purpose: 'Sell' }],
			[{}, both],
			[both, { purpose: null }],
			[both, { customer: null, purpose: null }],
			[both, { customer: null, purpose: 'Give away' }],
		] as const) {
			await kernel.call('project-update', {
				project: id,
				customer: null,
				purpose: null,
				...before,
			});
			const held = await texts();
			const changed = await kernel.call('project-update', { project: id, ...change });
			expect(changed.success).toBe(true);
			expect(await texts(), JSON.stringify(change)).not.toEqual(held);
			expect(Object.keys(changed.undoArgs ?? {}).sort()).toEqual(
				['project', ...Object.keys(change)].sort()
			);
			await kernel.call('project-update', changed.undoArgs);
			expect(await texts(), JSON.stringify(change)).toEqual(held);
		}
	});

	it('keeps a customer as typed, and counts two spellings as one, in the commoner', async () => {
		const { kernel } = await scoped();
		for (const [name, customer] of [
			['One', 'ibm'],
			['Two', 'IBM'],
			['Three', 'Ibm'],
		]) {
			const made = await kernel.call<ProjectV1>('project-create', { name, customer });
			expect(made.data?.customer).toBe(customer);
		}
		// Each as common as the others: the latest changed says it.
		expect((await list(kernel)).customers).toEqual([{ customer: 'Ibm', projects: 3 }]);
		const fixed = await kernel.call<ProjectV1>('project-update', {
			project: 'one',
			customer: 'IBM',
		});
		expect(fixed.data?.customer).toBe('IBM');
		await kernel.call('project-update', { project: 'three', name: 'Third' });
		expect((await list(kernel)).customers).toEqual([{ customer: 'IBM', projects: 3 }]);
		expect((await list(kernel, { customer: 'iBm' })).total).toBe(3);
	});

	it("tells apart customers whose letters differ only by another script's marks", async () => {
		const { kernel } = await scoped();
		const names = ['राम', 'रोम', 'カス', 'ガス', '\u0301'];
		for (const [at, customer] of names.entries())
			await kernel.call('project-create', { name: `P${at}`, customer });
		await kernel.call('project-create', { name: 'Own' });
		const { customers } = await list(kernel);
		expect(customers).toHaveLength(names.length + 1);
		for (const customer of [...names, null])
			expect((await list(kernel, { customer })).total, String(customer)).toBe(1);
		expect((await list(kernel, { query: 'राम' })).total).toBe(1);
	});

	it('counts and finds nothing of a project the person cannot open', async () => {
		const workspace = await createScopedWorkspace();
		kernels.push(workspace.kernel);
		const { kernel } = workspace;
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'someone@example.com',
			password: 'x',
		});
		const named = await kernel.call('project-update', {
			project: 'citadel',
			customer: 'Secret Works',
			purpose: 'Something hidden',
		});
		expect(named.success).toBe(true);
		expect((await list(kernel, { query: 'secret' })).total).toBe(1);
		await kernel.call('auth-sign-out');
		await kernel.call('project-create', { name: 'Guess', customer: 'secret works' });
		const found = await list(kernel, { query: 'secret' });
		expect(slugs(found)).toEqual(['guess']);
		expect(found.customers).toEqual([{ customer: 'secret works', projects: 1 }]);
		expect((await list(kernel, { query: 'hidden' })).customers).toEqual([]);
	});

	it('writes one after another, so two at once lose nothing and replay alike', async () => {
		const { kernel, journal } = await scoped();
		const made = await Promise.all([
			kernel.call<ProjectV1>('project-create', { name: 'Shop' }),
			kernel.call<ProjectV1>('project-create', { name: 'Shop' }),
		]);
		expect(made.map(({ success, error }) => (success ? 'made' : error?.code))).toEqual([
			'made',
			'PROJECT_SLUG_UNAVAILABLE',
		]);
		await Promise.all([
			kernel.call('project-update', { project: 'shop', customer: 'Coast' }),
			kernel.call('project-update', { project: 'shop', purpose: 'Sell' }),
			kernel.call('project-archive', { project: 'shop' }),
			kernel.call('project-update', { project: 'shop', name: 'The shop' }),
		]);
		expect((await list(kernel, { status: 'all' })).projects).toEqual([
			expect.objectContaining({
				name: 'The shop',
				customer: 'Coast',
				purpose: 'Sell',
				status: 'archived',
			}),
		]);
		const { report } = await replayKernel(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it('takes no slug that another page on the same store took since this one read them', async () => {
		const { kernel, store, journal } = await scoped();
		const other = await scoped({ store });
		await other.kernel.call('project-create', { name: 'Shop' });
		const taken = await kernel.call('project-create', { name: 'Shop' });
		expect(taken.error?.code).toBe('PROJECT_SLUG_UNAVAILABLE');
		await kernel.call('project-create', { name: 'Label' });
		expect(slugs(await list(kernel))).toEqual(['label']);
		// A replay has no other page, so the refusal is answered from its record, and the rest runs again.
		const { report } = await replayKernel(await journal.read(), { deployment: scopedDeployment() });
		expect(report.diverged).toBe(false);
	});

	it('waits its turn whatever the write, an archive and a restore too, and after one that failed', async () => {
		const { kernel, store } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		const batch = (store as Required<typeof store>).batchTyped.bind(store);
		for (const [command, status] of [
			['project-archive', 'archived'],
			['project-restore', 'active'],
		] as const) {
			// The update has read the project, and its write is held until the other has been asked for.
			let release = (): void => {};
			const held = new Promise<void>((resolve) => {
				release = resolve;
			});
			let reached = (): void => {};
			const writing = new Promise<void>((resolve) => {
				reached = resolve;
			});
			const spy = vi
				.spyOn(store as Required<typeof store>, 'batchTyped')
				.mockImplementationOnce(async (rows) => {
					reached();
					await held;
					return batch(rows);
				});
			const update = kernel.call('project-update', { project: 'shop', purpose: command });
			await writing;
			const other = kernel.call('project-update', { project: 'shop', customer: status });
			const moved = kernel.call(command, { project: 'shop' });
			await new Promise((resolve) => setTimeout(resolve, 20));
			release();
			await Promise.all([update, other, moved]);
			spy.mockRestore();
			expect((await list(kernel, { status: 'all' })).projects).toEqual([
				expect.objectContaining({ purpose: command, customer: status, status }),
			]);
		}
		vi.spyOn(store as Required<typeof store>, 'batchTyped').mockRejectedValueOnce(
			new Error('full')
		);
		const [failed, after] = await Promise.all([
			kernel.call('project-update', { project: 'shop', purpose: 'Lost' }),
			kernel.call('project-update', { project: 'shop', name: 'After' }),
		]);
		expect([failed.success, after.success]).toEqual([false, true]);
	});

	it('writes nothing for a call stopped while it waits its turn, and replays alike', async () => {
		const { kernel, store, journal } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		const batch = (store as Required<typeof store>).batchTyped.bind(store);
		const stop = new AbortController();
		vi.spyOn(store as Required<typeof store>, 'batchTyped').mockImplementationOnce(async (rows) => {
			stop.abort();
			return batch(rows);
		});
		const [, stopped] = await Promise.all([
			kernel.call('project-update', { project: 'shop', purpose: 'Sell' }),
			kernel.call('project-create', { name: 'Unwanted' }, { signal: stop.signal }),
		]);
		expect(stopped.error?.code).toBe('CALL_ABORTED');
		expect(slugs(await list(kernel))).toEqual(['shop']);
		const { report } = await replayKernel(await journal.read());
		expect(report.diverged).toBe(false);
	});

	/** A workspace whose app has read its project and takes its time, so the next project made waits to be journaled. */
	async function slowRead(options: ScopedWorkspaceOptions = {}) {
		let release = (): void => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const packages = scopedPackages();
		const dual = packages['fixtures/dual/'];
		const slow = async (_input: unknown, context: AppCallContextV1) => {
			await context.projects?.active();
			await held;
			return success({});
		};
		const ports = createFixturePorts({
			...packages,
			'fixtures/dual/': {
				...dual,
				definition: {
					...dual.definition,
					handlers: { ...dual.definition.handlers, 'dual-where': slow as never },
				},
			},
		});
		const store = new MemoryAdapter();
		await seedProjects(store);
		const workspace = await createScopedWorkspace({ empty: true, store, ...options, ports });
		kernels.push(workspace.kernel);
		if (options.auth) await workspace.kernel.call('auth-sign-in', OLU);
		const read = workspace.kernel.call(
			'dual-where',
			{},
			{
				scope: { workspace: 'personal', project: 'prj_atlas' },
			}
		);
		await soon();
		return { ...workspace, read, release, ports };
	}
	/** Replay what a workspace over the seeded projects journaled: every entry answers as it did, or this throws. */
	async function replays({
		journal,
		ports,
		identity,
		membership,
	}: Pick<ScopedWorkspace, 'journal'> &
		Pick<ScopedWorkspaceOptions, 'ports' | 'identity' | 'membership'>) {
		const store = new MemoryAdapter();
		await seedProjects(store);
		const { report } = await replayKernel(await journal.read(), {
			store,
			deployment: scopedDeployment(),
			ports: ports ?? createFixturePorts(scopedPackages()),
			...(identity ? { identity } : {}),
			...(membership ? { membership } : {}),
		});
		expect(report.diverged).toBe(false);
	}
	const soon = () => new Promise((resolve) => setTimeout(resolve, 20));
	/** How each call that named Shop ended, in the journal's order. */
	const ofShop = async ({ journal }: Pick<ScopedWorkspace, 'journal'>) =>
		(await journal.read())
			.filter(
				({ command, input }) =>
					command.startsWith('project-') && /shop/i.test(JSON.stringify(input))
			)
			.map(({ result }) => {
				const { success, error } = result as { success: boolean; error?: { code: string } };
				return success ? 'made' : error?.code;
			});

	/** A workspace whose owner may close a project to themselves, and so to every agent of theirs. */
	const OWNED = (): ScopedWorkspaceOptions => ({
		auth: new MockAuthAdapter(),
		identity: { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] },
		membership: {
			mode: 'provider',
			members: new Map([[`mock-user-${OLU.email}`, 'owner']]),
			digest: 'd1',
		},
	});

	it('journals a refused write after the one that caused it, whoever asked, though that one waits for a slow read', async () => {
		for (const asker of ['person', 'agent'] as const) {
			const workspace = await slowRead();
			const { kernel, read, release } = workspace;
			const made = [
				kernel.call('project-create', { name: 'Shop' }),
				asker === 'agent'
					? soon().then(() => kernel.agent.call('project-create', { name: 'Shop' }))
					: kernel.call('project-create', { name: 'Shop' }),
			];
			await soon();
			await soon();
			release();
			await Promise.all([read, ...made]);
			expect(await ofShop(workspace), asker).toEqual(['made', 'PROJECT_SLUG_UNAVAILABLE']);
			await replays(workspace);
		}
	});

	it('journals the refusal of a write to a project just closed to the caller after the write that closed it', async () => {
		const workspace = await slowRead(OWNED());
		const { kernel, read, release } = workspace;
		const calls = [
			kernel.call('project-create', { name: 'Shop' }),
			kernel.call('project-update', {
				project: 'shop',
				access: { mode: 'restricted', members: ['bea'] },
			}),
		];
		await soon();
		calls.push(kernel.agent.call('project-update', { project: 'shop', purpose: 'Sell' }));
		await soon();
		release();
		await Promise.all([read, ...calls]);
		expect(await ofShop(workspace)).toEqual(['made', 'made', 'PROJECT_NOT_FOUND']);
		await replays({ ...OWNED(), ...workspace });
	});

	it('journals a refused write after the one that caused it, though its call is stopped meanwhile', async () => {
		const workspace = await slowRead();
		const { kernel, read, release } = workspace;
		const stop = new AbortController();
		const made = [
			kernel.call('project-create', { name: 'Shop' }),
			kernel.call('project-create', { name: 'Shop' }, { signal: stop.signal }),
		];
		await soon();
		stop.abort();
		await soon();
		release();
		await Promise.all([read, ...made]);
		expect(await ofShop(workspace)).toEqual(['made', 'PROJECT_SLUG_UNAVAILABLE']);
		await replays(workspace);
	});

	it("journals an agent's stopped write after the one that made its project, as a replay's checks need it", async () => {
		const workspace = await slowRead();
		const { kernel, store, read, release } = workspace;
		await kernel.call('autonomy-set', { level: 'workspace', mode: 'act' });
		const made = kernel.call('project-create', { name: 'Shop' });
		await soon();
		// Another update holds the turn, and the agent's is stopped while it waits for it.
		let write = (): void => {};
		const holding = new Promise<void>((resolve) => {
			write = resolve;
		});
		const batch = (store as Required<typeof store>).batchTyped.bind(store);
		vi.spyOn(store as Required<typeof store>, 'batchTyped').mockImplementationOnce(async (rows) => {
			await holding;
			return batch(rows);
		});
		const first = kernel.call('project-update', { project: 'atlas', purpose: 'Maps' });
		await soon();
		const stop = new AbortController();
		const second = kernel.agent.call(
			'project-update',
			{ project: 'shop', purpose: 'Sell' },
			{ signal: stop.signal }
		);
		await soon();
		stop.abort();
		write();
		await soon();
		release();
		await Promise.all([read, made, first, second]);
		expect(await ofShop(workspace)).toEqual(['made', 'CALL_ABORTED']);
		await replays(workspace);
	});

	it('replays what a check or the gate refuses an agent about a project just made', async () => {
		for (const [purpose, code] of [
			['', 'PROJECT_PURPOSE_INVALID'],
			['Sell', 'CONFIRMATION_PENDING'],
		] as const) {
			const workspace = await slowRead();
			const { kernel, read, release } = workspace;
			const made = kernel.call('project-create', { name: 'Shop' });
			await soon();
			const refused = kernel.agent.call('project-update', { project: 'shop', purpose });
			await soon();
			release();
			await Promise.all([read, made, refused]);
			expect((await ofShop(workspace)).sort()).toEqual([code, 'made']);
			await replays(workspace);
		}
	});

	it("replays an agent's write that passed its check and lost its turn, stopped or not", async () => {
		for (const stopped of [false, true]) {
			const store = new MemoryAdapter();
			await seedProjects(store);
			const workspace = await createScopedWorkspace({ empty: true, store, agentsAct: true });
			const { kernel } = workspace;
			kernels.push(kernel);
			const stop = new AbortController();
			const first = kernel.agent.call('project-create', { name: 'Shop' });
			const second = kernel.agent.call('project-create', { name: 'Shop' }, { signal: stop.signal });
			if (stopped) stop.abort();
			await Promise.all([first, second]);
			expect(await ofShop(workspace)).toEqual([
				'made',
				stopped ? 'CALL_ABORTED' : 'PROJECT_SLUG_UNAVAILABLE',
			]);
			await replays(workspace);
		}
	});

	it("replays an agent's read of a project, journaled before the write that made it or after the one that closed it", async () => {
		const workspace = await slowRead(OWNED());
		const { kernel, read, release } = workspace;
		const made = kernel.call('project-create', { name: 'Shop' });
		await soon();
		expect((await kernel.agent.call('project-summary-get', { project: 'shop' })).success).toBe(
			true
		);
		release();
		await Promise.all([read, made]);
		// The next one waits for its summaries while the owner closes the project to themselves.
		let load = (): void => {};
		const loading = new Promise<void>((resolve) => {
			load = resolve;
		});
		vi.mocked(summaryRows).mockImplementationOnce(async () => {
			await loading;
			return [];
		});
		const late = kernel.agent.call('project-summary-get', { project: 'shop' });
		await soon();
		await kernel.call('project-update', {
			project: 'shop',
			access: { mode: 'restricted', members: ['bea'] },
		});
		load();
		expect((await late).success).toBe(true);
		await replays({ ...OWNED(), ...workspace });
	});

	it("replays what a person was asked of an agent's write that a later write would refuse", async () => {
		for (const later of [
			'takes its slug',
			'closes its project',
			'closes the project it is made in',
		] as const) {
			const closes = later !== 'takes its slug';
			const store = new MemoryAdapter();
			await seedProjects(store);
			const options = closes ? OWNED() : {};
			const { kernel, journal } = await createScopedWorkspace({ empty: true, store, ...options });
			kernels.push(kernel);
			let project: string | undefined;
			if (closes) {
				await kernel.call('auth-sign-in', OLU);
				const shop = await kernel.call<ProjectV1>('project-create', { name: 'Shop' });
				if (later === 'closes the project it is made in') project = shop.data?.id;
			}
			// The question is still being stored when the person writes.
			let stored = (): void => {};
			const holding = new Promise<void>((resolve) => {
				stored = resolve;
			});
			const batch = (store as Required<typeof store>).batchTyped.bind(store);
			const raised = vi.fn();
			vi.spyOn(store as Required<typeof store>, 'batchTyped').mockImplementation(async (rows) => {
				if (rows.some(({ table }) => /notification/.test(table))) {
					raised();
					await holding;
				}
				return batch(rows);
			});
			const asked = closes
				? kernel.agent.call(
						'project-update',
						{ project: 'shop', purpose: 'Sell' },
						project ? { scope: { workspace: 'personal', project } } : {}
					)
				: kernel.agent.call('project-create', { name: 'Shop' });
			await vi.waitFor(() => expect(raised, later).toHaveBeenCalled());
			await (closes
				? kernel.call('project-update', {
						project: 'shop',
						access: { mode: 'restricted', members: ['bea'] },
					})
				: kernel.call('project-create', { name: 'Shop' }));
			stored();
			await asked;
			expect((await ofShop({ journal })).slice(-2), later).toEqual([
				'made',
				'CONFIRMATION_PENDING',
			]);
			await replays({ journal, ...(closes ? OWNED() : {}) });
		}
	});

	it('replays the times of a question about a notice whose project closed meanwhile', async () => {
		for (const command of ['notification-read', 'notification-archive']) {
			const store = new MemoryAdapter();
			await seedProjects(store);
			const { kernel, journal } = await createScopedWorkspace({ empty: true, store, ...OWNED() });
			kernels.push(kernel);
			await kernel.call('auth-sign-in', OLU);
			const shop = await kernel.call<ProjectV1>('project-create', { name: 'Shop' });
			const pushed = await kernel.call<{ notification: { id: string } }>(
				'notification-push',
				{ title: 'Ready' },
				{ scope: { workspace: 'personal', project: shop.data?.id as string } }
			);
			// The question is still being stored when the owner closes the project.
			let stored = (): void => {};
			const holding = new Promise<void>((resolve) => {
				stored = resolve;
			});
			const batch = (store as Required<typeof store>).batchTyped.bind(store);
			const raised = vi.fn();
			vi.spyOn(store as Required<typeof store>, 'batchTyped').mockImplementation(async (rows) => {
				if (rows.some(({ table }) => /notification/.test(table))) {
					raised();
					await holding;
				}
				return batch(rows);
			});
			const asked = kernel.agent.call(command, { notification: pushed.data?.notification.id });
			await vi.waitFor(() => expect(raised).toHaveBeenCalled());
			await kernel.call('project-update', {
				project: 'shop',
				access: { mode: 'restricted', members: ['bea'] },
			});
			stored();
			expect((await asked).error?.code, command).toBe('CONFIRMATION_PENDING');
			await replays({ journal, ...OWNED() });
		}
	});

	it("replays an agent's write in a project that closes at any moment of its call", async () => {
		const codes: Array<string | undefined> = [];
		// Past the moment its question is raised, some 40 turns in.
		for (let moment = 0; moment < 72; moment += 3) {
			const workspace = await slowRead(OWNED());
			const { kernel, read, release } = workspace;
			const asked = kernel.agent.call(
				'project-update',
				{ project: 'atlas', purpose: 'Sell' },
				{ scope: { workspace: 'personal', project: 'prj_atlas' } }
			);
			for (let turn = 0; turn < moment; turn++) await Promise.resolve();
			// Its entry waits for the slow read, so the agent's could be journaled before it.
			const closed = kernel.call('project-update', {
				project: 'atlas',
				access: { mode: 'restricted', members: ['bea'] },
			});
			await soon();
			release();
			const [answer] = await Promise.all([asked, closed, read]);
			codes.push(answer.error?.code);
			await replays({ ...OWNED(), ...workspace });
		}
		expect(new Set(codes)).toEqual(new Set(['PROJECT_NOT_FOUND', 'CONFIRMATION_PENDING']));
	});

	it("holds up no read behind an agent's refused write, and keeps a stopped one that was refused in place", async () => {
		const workspace = await slowRead(OWNED());
		const { kernel, read, release } = workspace;
		const refused = kernel.agent.call('project-update', { project: 'none', purpose: 'Sell' });
		expect((await kernel.call('project-get', { project: 'atlas' })).success).toBe(true);
		expect((await refused).error?.code).toBe('PROJECT_NOT_FOUND');
		// Its owner closes Atlas behind the slow read, and an agent that asks for it is told so, and stopped.
		const closed = kernel.call('project-update', {
			project: 'atlas',
			access: { mode: 'restricted', members: ['bea'] },
		});
		await soon();
		const stop = new AbortController();
		const asked = kernel.agent.call('project-get', { project: 'atlas' }, { signal: stop.signal });
		await soon();
		stop.abort();
		await soon();
		release();
		await Promise.all([read, closed]);
		expect((await asked).error?.code).toBe('PROJECT_NOT_FOUND');
		await replays({ ...OWNED(), ...workspace });
	});

	it('takes a text given as undefined as one not given, in memory as in the store', async () => {
		const { kernel, store } = await scoped();
		const { data } = await kernel.call<ProjectV1>('project-create', {
			name: 'Shop',
			customer: 'Coast',
		});
		const changed = await kernel.call<ProjectV1>('project-update', {
			project: 'shop',
			purpose: 'Sell',
			customer: undefined,
			access: undefined,
		});
		expect(changed.data).toMatchObject({ customer: 'Coast', access: { mode: 'workspace' } });
		expect(changed.undoArgs).toEqual({ project: data?.id, purpose: null });
		expect((await list(kernel)).projects[0]?.customer).toBe('Coast');
		expect(await store.get('project', data?.id as string)).toMatchObject({ customer: 'Coast' });
	});

	it('says to reload when what changes a project cannot load, and works once it can', async () => {
		const { kernel, journal } = await scoped();
		vi.doMock('./project-writes.js', () => {
			throw new Error('gone');
		});
		const refused = await kernel.call('project-create', { name: 'Shop' });
		vi.doUnmock('./project-writes.js');
		expect(refused.error).toMatchObject({
			code: 'LATE_COMMANDS_UNAVAILABLE',
			retryable: true,
			suggestion: expect.stringContaining('Reload'),
		});
		expect((await kernel.call('project-create', { name: 'Shop' })).success).toBe(true);
		// Where it loads, a replay answers the refusal from its record, and makes the project once.
		const { report } = await replayKernel(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it('holds up no other write while what makes a project is still loading', async () => {
		const { kernel } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		let release = (): void => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.doMock('./project-writes.js', async (original) => {
			await held;
			return original();
		});
		const waiting = kernel.call('project-create', { name: 'Later' });
		const archived = await kernel.call('project-archive', { project: 'shop' });
		vi.doUnmock('./project-writes.js');
		expect(archived.success).toBe(true);
		release();
		expect((await waiting).success).toBe(true);
	});

	it('is not shown to an app', () => {
		const project = {
			id: 'prj_1',
			slug: 'shop',
			name: 'Shop',
			customer: 'Coast Candles',
			purpose: 'Sell candles',
		} as ProjectV1;
		expect(forApp(project)).toEqual({ id: 'prj_1', slug: 'shop', name: 'Shop' });
	});
});

describe('finding a project', () => {
	async function many(): Promise<LoamKernel> {
		const { kernel } = await scoped();
		for (const input of [
			{ name: 'Winter shop', customer: 'Coast Candles', purpose: 'Sell candles online' },
			{ name: 'Annual report', customer: 'Alder Bank' },
			{ name: 'Our own site', purpose: 'Show what we do' },
			{ name: 'Labels', customer: 'Coast Candles', purpose: 'A label for each jar' },
		]) {
			const made = await kernel.call('project-create', input);
			expect(made.success).toBe(true);
		}
		return kernel;
	}

	it('finds the projects that hold every word, wherever each is, without case or accents', async () => {
		const kernel = await many();
		expect(slugs(await list(kernel, { query: 'coast LABEL' }))).toEqual(['labels']);
		expect(slugs(await list(kernel, { query: 'çandles' }))).toEqual(['winter-shop', 'labels']);
		expect(slugs(await list(kernel, { query: 'our-own' }))).toEqual(['our-own-site']);
		expect(await list(kernel, { query: 'nothing here' })).toEqual({
			projects: [],
			total: 0,
			customers: [],
		});
		expect((await list(kernel, { query: '  ' })).total).toBe(4);
	});

	it("filters by customer, or to the team's own, and counts every customer the words found", async () => {
		const kernel = await many();
		const everyone = [
			{ customer: 'Alder Bank', projects: 1 },
			{ customer: 'Coast Candles', projects: 2 },
			{ customer: null, projects: 1 },
		];
		const all = await list(kernel);
		expect(all.customers).toEqual(everyone);
		const theirs = await list(kernel, { customer: 'coast candles' });
		expect(slugs(theirs)).toEqual(['winter-shop', 'labels']);
		expect(theirs).toMatchObject({ total: 2, customers: everyone });
		expect(slugs(await list(kernel, { customer: null }))).toEqual(['our-own-site']);
		expect((await list(kernel, { query: 'label' })).customers).toEqual([
			{ customer: 'Coast Candles', projects: 1 },
		]);
	});

	it('sorts by when each was made, changed, its name, or its customer, then cuts a page', async () => {
		const kernel = await many();
		await kernel.call('project-update', { project: 'annual-report', name: 'Annual report 2' });
		expect(slugs(await list(kernel))).toEqual([
			'winter-shop',
			'annual-report',
			'our-own-site',
			'labels',
		]);
		expect(slugs(await list(kernel, { sort: 'updated' }))[0]).toBe('annual-report');
		expect(slugs(await list(kernel, { sort: 'name' }))).toEqual([
			'annual-report',
			'labels',
			'our-own-site',
			'winter-shop',
		]);
		expect(slugs(await list(kernel, { sort: 'customer' }))).toEqual([
			'annual-report',
			'labels',
			'winter-shop',
			'our-own-site',
		]);
		const page = await list(kernel, { sort: 'customer', offset: 1, limit: 2 });
		expect(slugs(page)).toEqual(['labels', 'winter-shop']);
		expect(page.total).toBe(4);
	});

	it('shows the latest changed of two spellings as common, and keeps one customer together', () => {
		const rows = [
			['IBM', 'Alpha', 4],
			['ibm', 'Zeta', 3],
			['ibm', 'Beta', 2],
			['IBM', 'Gamma', 1],
		].map(([customer, name, at]) => ({
			id: `prj_${at}`,
			slug: `s${at}`,
			name: name as string,
			customer: customer as string,
			createdAt: at as number,
			updatedAt: at as number,
		}));
		const found = searchProjects(rows, { sort: 'customer' });
		expect(found.customers).toEqual([{ customer: 'IBM', projects: 4 }]);
		expect(found.rows.map(({ name }) => name)).toEqual(['Alpha', 'Beta', 'Gamma', 'Zeta']);
	});

	/** Rows for the search alone, each a customer and a name, made and changed in turn. */
	const rowsOf = (...of: Array<[customer: string, name: string]>) =>
		of.map(([customer, name], at) => ({
			id: `prj_${at}`,
			slug: `s${at}`,
			name,
			customer,
			createdAt: at,
			updatedAt: at,
		}));

	it('finds a Greek word by its first letters, whichever way its sigma is written', () => {
		const rows = rowsOf(['ΚΟΣΜΟΣ', 'Site']);
		for (const query of ['ΚΟΣ', 'κος', 'κόσμος', 'κοσμοσ'])
			expect(searchProjects(rows, { query }).rows, query).toHaveLength(1);
	});

	it('keeps together the projects of each of two customers whose names are one number', () => {
		const rows = rowsOf(
			['Acme 1', 'Alpha'],
			['Acme 01', 'Beta'],
			['ACME 1', 'Gamma'],
			['Acme 10', 'Delta'],
			['Acme 2', 'Epsilon']
		);
		expect(searchProjects(rows, { sort: 'customer' }).rows.map(({ name }) => name)).toEqual([
			'Beta',
			'Alpha',
			'Gamma',
			'Epsilon',
			'Delta',
		]);
	});

	it('looks through a thousand projects quickly', () => {
		const rows = Array.from({ length: 1000 }, (_, at) => ({
			id: `prj_${at}`,
			slug: `project-${at}`,
			name: `Project ${at}`,
			customer: `Customer ${at % 40}`,
			createdAt: at,
			updatedAt: at,
		}));
		const started = performance.now();
		const { rows: found, customers } = searchProjects(rows, { query: 'customer 7', sort: 'name' });
		expect(performance.now() - started).toBeLessThan(500);
		expect(found.every(({ customer, name }) => `${name} ${customer}`.includes('7'))).toBe(true);
		expect(customers[0]).toEqual({ customer: 'Customer 0', projects: expect.any(Number) });
		expect(folded('  Ünder   Ground ')).toBe('under ground');
	});
});
