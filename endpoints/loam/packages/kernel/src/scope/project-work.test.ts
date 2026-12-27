/** The work in each project, as the hub lists it (#5769): who last worked on what, and when, found by any of it. */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_TAINT_TABLE, createTaint } from '../copilot/taint.js';
import {
	createScopedWorkspace,
	documentsDeployment,
	documentsPorts,
	replayKernel,
	type ScopedWorkspace,
	type ScopedWorkspaceOptions,
} from '../testing.js';
import type { LoamKernel, ProjectV1 } from '../types.js';
import { type ProjectWorkListV1, workList } from './project-work-rows.js';
import { searchWork } from './project-work-search.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});

const INES = 'mock-user-ines@example.com';
const TOM = 'mock-user-tom@example.com';
const PEOPLE = [
	{
		id: INES,
		memberId: 'm-ines',
		name: 'Ines Ruiz',
		image: null,
		role: 'owner',
		email: 'ines@example.com',
	},
	{
		id: TOM,
		memberId: 'm-tom',
		name: 'Tom Ek',
		image: null,
		role: 'member',
		email: 'tom@example.com',
	},
];

/** A team of two, whose provider answers their names. */
async function team(options: ScopedWorkspaceOptions = {}) {
	const auth = new MockAuthAdapter();
	const members = vi.fn(async () => ({ people: PEOPLE, total: PEOPLE.length }));
	Object.assign(auth, { account: { members }, organization: {} });
	const workspace = await createScopedWorkspace({
		empty: true,
		auth,
		deployment: documentsDeployment(),
		ports: documentsPorts(),
		identity: { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] },
		membership: {
			mode: 'provider',
			members: new Map([
				[INES, 'owner'],
				[TOM, 'member'],
			]),
			digest: 'd1',
		},
		...options,
	});
	kernels.push(workspace.kernel);
	const as = async (name: 'ines' | 'tom') => {
		await workspace.kernel.call('auth-sign-out');
		await workspace.kernel.call('auth-sign-in', {
			method: 'credentials',
			email: `${name}@example.com`,
			password: 'x',
		});
	};
	await as('ines');
	return { ...workspace, as, members };
}

const project = async (
	{ kernel }: Pick<ScopedWorkspace, 'kernel'>,
	input: { name: string; [field: string]: unknown }
): Promise<{ workspace: string; project: string }> => {
	const made = await kernel.call<ProjectV1>('project-create', input);
	expect(made.error).toBeFalsy();
	return { workspace: made.data?.workspace as string, project: made.data?.id as string };
};
const document = async (
	{ kernel }: Pick<ScopedWorkspace, 'kernel'>,
	title: string,
	scope: { workspace: string; project?: string }
): Promise<string> => {
	const made = await kernel.call<DocumentRecordV1>(
		'document-create',
		{ type: 'probe', title },
		{ scope }
	);
	expect(made.error).toBeFalsy();
	return made.data?.id as string;
};
const work = async (
	{ kernel }: Pick<ScopedWorkspace, 'kernel'>,
	input: Record<string, unknown> = {}
): Promise<ProjectWorkListV1> => {
	const listed = await kernel.call<ProjectWorkListV1>('project-work-list', input);
	expect(listed.error).toBeFalsy();
	return listed.data as ProjectWorkListV1;
};
const names = ({ projects }: ProjectWorkListV1): string[] => projects.map(({ name }) => name);

describe('the work in each project', () => {
	it('says who last made or changed what, and lists the latest worked on first', async () => {
		const made = await team();
		const shop = await project(made, { name: 'Shop', customer: 'Coast Candles' });
		const site = await project(made, { name: 'Site' });
		const empty = await project(made, { name: 'Empty' });
		await document(made, 'Plan', { workspace: shop.workspace });
		const label = await document(made, 'Label', shop);
		const home = await document(made, 'Home', site);
		let listed = await work(made);
		expect(names(listed)).toEqual(['Site', 'Shop', 'Empty']);
		expect(listed.projects.map(({ latest }) => latest)).toEqual([
			{
				document: home,
				title: 'Home',
				type: 'probe',
				at: expect.any(Number),
				by: INES,
				made: true,
			},
			{
				document: label,
				title: 'Label',
				type: 'probe',
				at: expect.any(Number),
				by: INES,
				made: true,
			},
			null,
		]);
		await made.as('tom');
		await made.kernel.call(
			'document-rename',
			{ document: label, title: 'Jar label' },
			{ scope: shop }
		);
		listed = await work(made);
		expect(names(listed)).toEqual(['Shop', 'Site', 'Empty']);
		expect(listed.projects[0]).toMatchObject({
			id: shop.project,
			customer: 'Coast Candles',
			latest: { document: label, title: 'Jar label', by: TOM, made: false },
			people: [TOM, INES],
			documents: 1,
		});
		expect(listed.projects[2]).toMatchObject({ id: empty.project, people: [], documents: 0 });
		expect(listed.people).toEqual([
			{ id: INES, name: 'Ines Ruiz', projects: 2 },
			{ id: TOM, name: 'Tom Ek', projects: 1 },
		]);
		expect(names(await work(made, { sort: 'name' }))).toEqual(['Empty', 'Shop', 'Site']);
		const { report } = await replayKernel(await made.journal.read(), {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		expect(report.diverged).toBe(false);
	});

	it('leaves out what is archived or in the trash', async () => {
		const made = await team();
		const shop = await project(made, { name: 'Shop' });
		await document(made, 'Kept', shop);
		const archived = await document(made, 'Archived', shop);
		const trashed = await document(made, 'Trashed', shop);
		for (const [command, input] of [
			['document-update', { document: archived, status: 'archived' }],
			['document-trash', { document: trashed }],
		] as const)
			expect((await made.kernel.call(command, input, { scope: shop })).error).toBeFalsy();
		expect((await work(made)).projects[0]).toMatchObject({
			documents: 1,
			latest: { title: 'Kept' },
		});
	});

	it('finds by a word of a name, a customer or a purpose, by the customer and by the person', async () => {
		const made = await team();
		const coast = { customer: 'Coast Candles' };
		const shop = await project(made, { name: 'Shop', ...coast, purpose: 'Sell online' });
		const label = await project(made, { name: 'Label', ...coast });
		const site = await project(made, { name: 'Site' });
		await document(made, 'One', shop);
		await document(made, 'Two', site);
		await made.as('tom');
		await document(made, 'Three', label);
		await document(made, 'Four', site);
		for (const [input, found] of [
			[{ query: 'online' }, ['Shop']],
			[{ query: 'candles' }, ['Label', 'Shop']],
			[{ query: 'tom' }, ['Site', 'Label']],
			[{ query: 'ruiz coast' }, ['Shop']],
			[{ person: TOM }, ['Site', 'Label']],
			[{ person: TOM, customer: 'coast candles' }, ['Label']],
			[{ customer: null }, ['Site']],
			[{ sort: 'customer' }, ['Label', 'Shop', 'Site']],
			[{ sort: 'name', limit: 1, offset: 1 }, ['Shop']],
		] as const)
			expect(names(await work(made, input)), JSON.stringify(input)).toEqual(found);
		// Whoever is on the projects given, and on how many of all those found they are.
		expect((await work(made, { limit: 1 })).people).toEqual([
			{ id: INES, name: 'Ines Ruiz', projects: 2 },
			{ id: TOM, name: 'Tom Ek', projects: 2 },
		]);
		// Each of the hub's choices counts what the others found, so a person can change one without clearing it first.
		const { projects } = await work(made);
		const both = searchWork(projects, (id) => id, { person: TOM, customer: 'Coast Candles' });
		expect(both.rows).toHaveLength(1);
		expect(both.customers).toEqual([
			{ customer: 'Coast Candles', projects: 1 },
			{ customer: null, projects: 1 },
		]);
		expect(both.people.map(({ id, projects }) => [id, projects])).toEqual([
			[INES, 1],
			[TOM, 1],
		]);
	});

	it('says nothing of a project the person cannot open, nor of who works in it', async () => {
		const made = await team();
		const hidden = await project(made, {
			name: 'Hidden',
			customer: 'Secret Works',
			access: { mode: 'restricted', members: [INES] },
		});
		await document(made, 'Plan', hidden);
		expect((await work(made)).people).toHaveLength(1);
		await made.as('tom');
		expect(await work(made)).toEqual({
			projects: [],
			total: 0,
			people: [],
			teamRead: true,
		});
		expect((await work(made, { status: 'all', person: INES })).total).toBe(0);
	});

	it('names who worked on it last first, each by the last thing they did there', async () => {
		const made = await team();
		const shop = await project(made, { name: 'Shop' });
		const first = await document(made, 'First', shop);
		await made.as('tom');
		await document(made, 'Second', shop);
		// Someone else changes Ines's document last of all: Tom, who made one since, still comes before Ines.
		const { store } = made;
		const later = Date.now() * 2;
		await store.update('document', first, { updatedBy: 'bob', updatedAt: later } as never);
		expect((await work(made)).projects[0]?.people).toEqual(['bob', TOM, INES]);
	});

	it('gives a write made, or a project closed, while the team is read its place, and replays', async () => {
		const made = await team();
		const shop = await project(made, { name: 'Shop' });
		const vault = await project(made, { name: 'Vault' });
		await document(made, 'Plan', vault);
		await made.as('tom');
		let answer = (): void => {};
		made.members.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					answer = () => resolve({ people: PEOPLE, total: PEOPLE.length });
				})
		);
		const listing = work(made);
		await vi.waitFor(() => expect(made.members).toHaveBeenCalled());
		// None of these waits for the team, and the list, read after them, has all of them.
		await document(made, 'Made meanwhile', shop);
		await project(made, { name: 'New' });
		await made.kernel.call('project-archive', { project: vault.project });
		answer();
		const listed = await listing;
		expect(names(listed)).toEqual(['New', 'Shop']);
		expect(listed.projects[1]?.latest?.title).toBe('Made meanwhile');
		const { report } = await replayKernel(await made.journal.read(), {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		expect(report.diverged).toBe(false);
	});

	it('leaves out a project closed to the caller while the team is read', async () => {
		const made = await team();
		await project(made, { name: 'Shop' });
		const vault = await project(made, { name: 'Vault', customer: 'Secret Works' });
		await document(made, 'Plan', vault);
		let answer = (): void => {};
		made.members.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					answer = () => resolve({ people: PEOPLE, total: PEOPLE.length });
				})
		);
		// Its owner gives it to Tom alone, which closes it to their own agents.
		const listing = made.kernel.agent.call<ProjectWorkListV1>('project-work-list', {});
		await vi.waitFor(() => expect(made.members).toHaveBeenCalled());
		const access = { mode: 'restricted', members: [TOM] };
		const closed = await made.kernel.call('project-update', { project: vault.project, access });
		expect(closed.error).toBeFalsy();
		answer();
		const { data } = await listing;
		expect(data).toMatchObject({
			projects: [{ name: 'Shop' }],
			total: 1,
			people: [],
			teamRead: true,
		});
	});

	it('counts each person on what one person’s projects are, and finds one by anybody who worked on it', async () => {
		const made = await team();
		const shop = await project(made, { name: 'Shop' });
		const site = await project(made, { name: 'Site' });
		for (const scope of [shop, site]) await document(made, 'By Ines', scope);
		await made.as('tom');
		const first = await document(made, 'By Tom', shop);
		expect((await work(made, { person: TOM })).people).toEqual([
			{ id: INES, name: 'Ines Ruiz', projects: 1 },
			{ id: TOM, name: 'Tom Ek', projects: 1 },
		]);
		// Tom, the 202nd to have worked on it, is not among the 200 it names.
		const written = await made.store.get<DocumentRecordV1>('document', first);
		for (let index = 0; index < 200; index++)
			await made.store.create('document', {
				...written,
				id: `doc_late_${index}`,
				createdBy: `m${index}`,
				updatedBy: `m${index}`,
				createdAt: Date.now() + 1_000 + index,
				updatedAt: Date.now() + 1_000 + index,
			} as never);
		for (const input of [{ person: TOM }, { query: 'tom' }]) {
			const found = await work(made, input);
			expect(names(found), JSON.stringify(input)).toEqual(['Shop']);
			expect(found.projects[0]?.people).toHaveLength(200);
			expect(found.projects[0]?.people).not.toContain(TOM);
			expect(found.people).toHaveLength(200);
		}
	});

	it('reads the whole of a large team, and answers 200 projects at most a call', async () => {
		// As many as a few years make.
		const store = new MemoryAdapter();
		for (let index = 0; index < 250; index++)
			await store.create('project', {
				id: `prj_${String(index).padStart(16, '0')}`,
				workspace: 'personal',
				slug: `long-${index}`,
				name: `Long ${index}`,
				icon: 'system/folder',
				status: 'active',
				access: { mode: 'workspace' },
				memberEpoch: 0,
				createdAt: 1,
				updatedAt: 1,
				createdBy: INES,
				updatedBy: INES,
			} as never);
		const made = await team({ store });
		const everyone = Array.from({ length: 2_100 }, (_, index) => ({
			...PEOPLE[1],
			id: index === 2_050 ? INES : `m${index}`,
			name: `Member ${index}`,
		}));
		made.members.mockImplementation((async ({ limit = 50, offset = 0 } = {}) => ({
			people: everyone.slice(offset, offset + limit),
			total: everyone.length,
		})) as never);
		const shop = await project(made, { name: 'Shop' });
		await document(made, 'One', shop);
		expect(names(await work(made, { query: 'member 2050' }))).toEqual(['Shop']);
		const listed = await made.kernel.call<ProjectWorkListV1>('project-work-list', {});
		expect(listed.data?.total).toBe(251);
		expect(listed.data?.projects).toHaveLength(200);
		expect(names(await work(made, { offset: 200 }))).toHaveLength(51);
	});

	it('answers fewer projects at a call when each is long, and all of them in turn, whole in the shortest journal', async () => {
		const store = new MemoryAdapter();
		for (let index = 0; index < 60; index++) {
			const id = `prj_${String(index).padStart(16, '0')}`;
			await store.create('project', {
				id,
				workspace: 'personal',
				slug: `busy-${index}`,
				name: `${index} ${'長'.repeat(70)}`,
				customer: `${index} ${'客'.repeat(70)}`,
				purpose: '目'.repeat(280),
				icon: 'system/folder',
				status: 'active',
				access: { mode: 'workspace' },
				memberEpoch: 0,
				createdAt: 1,
				updatedAt: 1,
				createdBy: INES,
				updatedBy: INES,
			} as never);
			for (let each = 0; each < 40; each++)
				await store.create('document', {
					id: `doc_${index}_${each}`,
					workspace: 'personal',
					type: 'probe',
					title: 'Page',
					scope: { workspace: 'personal', project: id },
					status: 'active',
					createdAt: each,
					updatedAt: each,
					createdBy: `${'p'.repeat(200)}${index}-${each}`,
					updatedBy: `${'q'.repeat(200)}${index}-${each}`,
				} as never);
		}
		const made = await team({ store });
		// The least an owner can have the journal keep of an entry.
		for (const [key, value] of [
			['inputBytes', 65_536],
			['journalEntryBytes', 262_144],
		] as const) {
			const set = { section: 'loam.limits', key, value, level: 'workspace' };
			expect((await made.kernel.call('setting-set', set)).error).toBeFalsy();
		}
		const seen: string[] = [];
		let calls = 0;
		for (let total = 1; seen.length < total; calls++) {
			const listed = await made.kernel.call<ProjectWorkListV1>('project-work-list', {
				offset: seen.length,
			});
			expect(listed.data?.projects.length).toBeGreaterThan(0);
			expect(Buffer.byteLength(JSON.stringify(listed.data))).toBeLessThanOrEqual(192 * 1024);
			seen.push(...(listed.data?.projects.map(({ name }) => name) ?? []));
			total = listed.data?.total ?? 0;
		}
		expect(new Set(seen).size).toBe(60);
		expect(calls).toBeGreaterThan(1);
		// The journal keeps each answer whole, its people's names too, so a replay stops at none.
		const kept = (await made.journal.read()).filter(
			(entry) => entry.command === 'project-work-list'
		);
		expect(kept).toHaveLength(calls);
		for (const entry of kept) expect(entry).not.toHaveProperty('unreplayable');
	});

	it('counts what is around the projects too, however near the limit they come', async () => {
		const store = new MemoryAdapter();
		const made = await team({ store });
		const shop = await project(made, { name: 'Shop' });
		const everyone = Array.from({ length: 200 }, (_, index) => ({
			...PEOPLE[1],
			id: `m${index + 100}`,
			name: '\u0001'.repeat(156),
		}));
		made.members.mockImplementation((async () => ({ people: everyone, total: 200 })) as never);
		for (const [index, { id }] of everyone.entries())
			await store.create('document', {
				id: `doc_${index}`,
				workspace: 'personal',
				type: 'probe',
				title: 'Page',
				scope: shop,
				status: 'active',
				createdAt: index,
				updatedAt: index,
				createdBy: id,
				updatedBy: id,
			} as never);
		// Six bytes more each time, until so many people no longer fit: less than what is around the one project.
		const sizes: number[] = [];
		for (let length = 1, people = 200; people === 200; length++) {
			const purpose = '\u0001'.repeat(length);
			await made.kernel.call('project-update', { project: 'shop', purpose });
			const listed = await work(made);
			sizes.push(Buffer.byteLength(JSON.stringify(listed)));
			people = listed.people.length;
		}
		expect(Math.max(...sizes)).toBeLessThanOrEqual(192 * 1024);
		expect(Math.max(...sizes)).toBeGreaterThan(192 * 1024 - 12);
	});

	it('keeps to that length for one project of very many members, and of people with very long names', async () => {
		const store = new MemoryAdapter();
		const made = await team({ store });
		const members = [INES, ...Array.from({ length: 8_000 }, (_, index) => `member-${index}-of-it`)];
		const vault = await project(made, { name: 'Vault', access: { mode: 'restricted', members } });
		expect((await work(made)).projects[0]?.access).toEqual({ mode: 'restricted' });
		const everyone = Array.from({ length: 200 }, (_, index) => ({
			...PEOPLE[1],
			id: index === 0 ? INES : `m${index}`,
			// 200 characters of each are given, at six bytes a character: also of the last one, whose name alone is too long.
			name:
				index === 198
					? `${'x'.repeat(199)}😀 and more`
					: `${index} ${'\u0001'.repeat(index === 199 ? 200_000 : 500)}`,
		}));
		made.members.mockImplementation((async () => ({ people: everyone, total: 200 })) as never);
		for (const [index, { id }] of everyone.entries())
			await store.create('document', {
				id: `doc_${index}`,
				workspace: 'personal',
				type: 'probe',
				title: 'Page',
				scope: vault,
				status: 'active',
				createdAt: index,
				updatedAt: index,
				createdBy: id,
				updatedBy: id,
			} as never);
		const listed = await work(made);
		expect(names(listed)).toEqual(['Vault']);
		expect(Buffer.byteLength(JSON.stringify(listed))).toBeLessThanOrEqual(192 * 1024);
		// The latest of them, and each it names is one the row does.
		expect(listed.people.length).toBeGreaterThan(20);
		expect(listed.projects[0]?.people.slice(0, 2)).toEqual(['m199', 'm198']);
		const named = new Map(listed.people.map(({ id, name }) => [id, name]));
		expect(named.get('m199')).toHaveLength(200);
		// Half of a character is none.
		expect(named.get('m198')).toBe('x'.repeat(199));
		expect(listed.people.map(({ id }) => id).sort()).toEqual(listed.projects[0]?.people.sort());
	});

	it('says so when somebody leaves between two reads of the team, since one still in it may have been on neither', async () => {
		const made = await team();
		let everyone = Array.from({ length: 300 }, (_, index) => ({
			...PEOPLE[1],
			id: index === 200 ? INES : `m${index}`,
			name: `Member ${index}`,
		}));
		made.members.mockImplementation((async ({ limit = 50, offset = 0 } = {}) => {
			const answer = { people: everyone.slice(offset, offset + limit), total: everyone.length };
			if (offset === 0) everyone = everyone.slice(1);
			return answer;
		}) as never);
		const shop = await project(made, { name: 'Shop' });
		await document(made, 'One', shop);
		const moved = await made.kernel.call<ProjectWorkListV1>('project-work-list', {});
		expect(moved.data?.people).toEqual([{ id: INES, name: null, projects: 1 }]);
		expect(moved.data?.teamRead).toBe(false);
	});

	it('marks what a copilot reads by who wrote each title it was given, then', async () => {
		const made = await team();
		const { store } = made;
		const shop = await project(made, { name: 'Shop' });
		const theirs = await document(made, 'Mail', shop);
		await store.update('document', theirs, { writers: { title: 'driver' } } as never);
		await store.create(APP_TAINT_TABLE, {
			id: 'driver~mailfix',
			instance: 'driver',
			source: 'mailfix',
			at: 1,
		});
		await store.create('copilot-session', { id: 'cps_0000000000000a01', taint: [] } as never);
		const taint = createTaint({
			store,
			sessionTable: 'copilot-session',
			commandOf: () => ({ mounted: false, labels: 'per-part' as const }),
			mountWordsOf: () => ({ whole: [], vouched: [] }),
			personOf: () => 'local',
			now: () => 2,
		});
		let calls = 0;
		const sources = async (after = async () => {}) => {
			const trace = { session: 'cps_0000000000000a01', turn: 1, call: `cpc_${++calls}` };
			const context = { trace, traceId: `t${calls}`, actor: { id: INES } } as never;
			await taint.record('project-work-list', {}, context, async () => {
				const { data } = await made.kernel.call<ProjectV1>('project-get', { project: 'shop' });
				const scope = { workspace: { id: data?.workspace }, projects: { all: () => [data] } };
				const listed = await workList(
					{
						store,
						scope: { ...scope, allows: () => true } as never,
						run: (async () => ({ success: true, data: { people: [], total: 0 } })) as never,
					},
					{},
					context
				);
				await after();
				return listed;
			});
			return taint.take(trace)?.sources;
		};
		// The person names it meanwhile: what was given is still the app's.
		const renamed = () =>
			made.kernel.call('document-rename', { document: theirs, title: 'Mine' }, { scope: shop });
		expect(await sources(async () => void (await renamed()))).toEqual(['mailfix']);
		expect(await sources()).toEqual([]);
		// The id of an app's document in a project's own words is no title of that document.
		await store.update('document', theirs, { writers: { title: 'driver' } } as never);
		await document(made, 'Newer', shop);
		await made.kernel.call('project-update', { project: 'shop', purpose: `See ${theirs}` });
		expect(await sources()).toEqual([]);
	});

	it('lists the work without the names while the team cannot be read, and says so', async () => {
		const made = await team();
		const shop = await project(made, { name: 'Shop' });
		await document(made, 'One', shop);
		made.members.mockRejectedValue(new Error('offline'));
		const listed = await made.kernel.call<ProjectWorkListV1>('project-work-list', {});
		expect(listed.data?.people).toEqual([{ id: INES, name: null, projects: 1 }]);
		expect(listed.data?.projects[0]?.latest?.by).toBe(INES);
		expect(listed.warnings?.map(({ code }) => code)).toEqual(['PROJECT_PEOPLE_UNNAMED']);
		// In the answer itself too, since a copilot hears no warning.
		expect(listed.data?.teamRead).toBe(false);
	});

	it('names the one person of a workspace on this computer', async () => {
		const workspace = await createScopedWorkspace({
			empty: true,
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		kernels.push(workspace.kernel);
		const shop = await project(workspace, { name: 'Shop' });
		await document(workspace, 'One', shop);
		const { projects, people } = await work(workspace);
		expect(projects[0]?.latest?.by).toBe(people[0]?.id);
		expect(people).toEqual([{ id: expect.any(String), name: expect.any(String), projects: 1 }]);
	});

	it('says to reload when the rows cannot load, and lists them once they can', async () => {
		const made = await team();
		vi.doMock('./project-work-rows.js', () => {
			throw new Error('gone');
		});
		const refused = await made.kernel.call('project-work-list', {});
		vi.doUnmock('./project-work-rows.js');
		expect(refused.error).toMatchObject({ code: 'LATE_COMMANDS_UNAVAILABLE', retryable: true });
		expect((await work(made)).total).toBe(0);
		// Where they load, a replay answers the refusal from its record.
		const { report } = await replayKernel(await made.journal.read(), {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
		});
		expect(report.diverged).toBe(false);
	});
});
