/**
 * A project's folders (#6078; documents specification, 8.1): one thing with its parts, so those made before stay on its page;
 * the documents in one, and in none, by `document-list`; and how each person keeps the panel, `loam.documents`.
 */

import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectReviewV1 } from '../scope/project-review-rows.js';
import { createScopedWorkspace, replayKernel, type ScopedWorkspaceOptions } from '../testing.js';
import { documentsDeployment, documentsPorts } from '../testing-documents.js';
import type { LoamKernel, ProjectV1 } from '../types.js';
import { documentsViewId } from './documents-view.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});
const probe = () => ({ deployment: documentsDeployment(), ports: documentsPorts() });

/** A project with a folder, `Fonts`, and a document in it, in none and in the trash. */
async function shop(options: ScopedWorkspaceOptions = {}) {
	const workspace = await createScopedWorkspace({ empty: true, ...probe(), ...options });
	const { kernel } = workspace;
	kernels.push(kernel);
	await kernel.call('project-create', { name: 'Shop' });
	await kernel.call('project-create', { name: 'Other' });
	await kernel.call('scope-set', { project: 'shop' });
	const change = async (...parts: object[]) =>
		kernel.call<ProjectV1>('project-update', { project: 'shop', parts });
	const fonts = (await change({ title: 'Fonts', onPage: false })).data?.parts?.[0]?.id as string;
	const make = async (title: string, part?: string, type = 'probe') =>
		(
			await kernel.call<DocumentRecordV1>('document-create', {
				type,
				title,
				...(part && { part }),
			})
		).data?.id as string;
	const titles = async (input: object) =>
		(
			await kernel.call<{ documents: DocumentRecordV1[] }>('document-list', {
				sort: 'title',
				...input,
			})
		).data?.documents.map(({ title }) => title);
	return { ...workspace, change, fonts, make, titles };
}

describe('a folder of a project', () => {
	it('is named, filled, renamed and removed, and removing it removes nothing that is in it', async () => {
		const { kernel, journal, change, fonts, make, titles } = await shop();
		const sans = await make('Sans', fonts);
		await make('Brief');
		expect(await titles({ part: fonts })).toEqual(['Sans']);
		expect(await titles({ part: null })).toEqual(['Brief']);
		expect((await change({ id: fonts, title: 'Typefaces' })).data?.parts?.[0]?.title).toBe(
			'Typefaces'
		);
		const removed = await change({ id: fonts, remove: true });
		expect(removed.data?.parts).toEqual([]);
		expect(await titles({ part: null })).toEqual(['Brief', 'Sans']);
		// Undone, it holds what it held.
		await kernel.call('project-update', removed.undoArgs);
		expect(await titles({ part: fonts })).toEqual(['Sans']);
		await kernel.call('document-update', { document: sans, part: null });
		expect(await titles({ part: fonts })).toEqual([]);
		const { report } = await replayKernel(await journal.read(), probe());
		expect(report.diverged).toBe(false);
	});

	it('is on the project’s page once somebody says so, and one made before there were folders is there', async () => {
		const { kernel, store, change, fonts, make } = await shop();
		const page = async () =>
			(await kernel.call<ProjectReviewV1>('project-review-get', { project: 'shop' }))
				.data as ProjectReviewV1;
		await make('Sans', fonts);
		const off = await page();
		expect(off.parts).toEqual([]);
		// It is in none of the page's parts, and the page can say where it is.
		expect(off.documents).toEqual([
			expect.objectContaining({ title: 'Sans', part: null, folder: 'Fonts' }),
		]);
		const on = await change({ id: fonts, onPage: true });
		// Kept as a part always was.
		expect(on.data?.parts).toEqual([{ id: fonts, title: 'Fonts', ready: false }]);
		expect((await page()).parts).toEqual([expect.objectContaining({ id: fonts, documents: 1 })]);
		expect((await page()).documents[0]).not.toHaveProperty('folder');
		await kernel.call('project-update', on.undoArgs);
		expect((await page()).parts).toEqual([]);
		expect(on.undoArgs).toEqual({
			project: expect.any(String),
			parts: [{ id: fonts, onPage: false }],
		});

		const held = (await store.get<ProjectV1>('project', on.data?.id as string)) as ProjectV1;
		expect(held.parts?.[0]).toHaveProperty('onPage', false);
	});

	it('goes back where it was among the others, on the page or off it, when its removal is undone', async () => {
		const { kernel, change, fonts } = await shop();
		const { data } = await change({ title: 'Photos', onPage: false }, { title: 'Film' });
		const [, photos, film] = (data?.parts ?? []).map(({ id }) => id);
		for (const id of [fonts, photos, film]) {
			const removed = await change({ id, remove: true });
			expect(removed.data?.parts).toHaveLength(2);
			const back = await kernel.call<ProjectV1>('project-update', removed.undoArgs);
			expect(back.data?.parts).toEqual([
				{ id: fonts, title: 'Fonts', ready: false, onPage: false },
				{ id: photos, title: 'Photos', ready: false, onPage: false },
				{ id: film, title: 'Film', ready: false },
			]);
		}
		// Its undo says nothing of the page for one that is on it, as one written before there were folders.
		expect((await change({ id: film, remove: true })).undoArgs).toEqual({
			project: expect.any(String),
			parts: [{ id: film, title: 'Film', ready: false, after: photos, remove: false }],
		});
	});

	it('leaves the parts a project had on its page, whatever else of them changes', async () => {
		const { change, fonts } = await shop();
		await change({ id: fonts, onPage: true });
		const changed = await change(
			{ id: fonts, title: 'Type', ready: true },
			{ title: 'Photos', onPage: false }
		);
		expect(changed.data?.parts).toEqual([
			{ id: fonts, title: 'Type', ready: true },
			{ id: expect.any(String), title: 'Photos', ready: false, onPage: false },
		]);
	});

	it('is one of 100 at most, of which the page shows 24', async () => {
		const { change } = await shop();
		const some = (length: number, more = {}) =>
			Array.from({ length }, (_, at) => ({ title: `F${at}`, ...more }));
		expect((await change(...some(24, { onPage: true }))).success).toBe(true);
		const full = await change({ title: 'One more', onPage: true });
		expect(full.error?.message).toBe("A project's page shows at most 24 parts");
		for (let made = 25; made < 100; made += 25)
			expect((await change(...some(25, { onPage: false }))).success).toBe(true);
		expect((await change({ title: 'One more', onPage: false })).error).toMatchObject({
			code: 'VALIDATION_ERROR',
			message: 'A project has at most 100 folders',
		});
	});

	it('is refused by `document-list` where the project has none such, and a document moved in from a folder elsewhere is in none', async () => {
		const { kernel, fonts, make, titles } = await shop();
		const sans = await make('Sans', fonts);
		await kernel.call('document-move', { document: sans, project: 'other' });
		await kernel.call('scope-set', { project: 'other' });
		expect(await titles({ part: null })).toEqual(['Sans']);
		const { error } = await kernel.call('document-list', { part: fonts });
		expect(error).toMatchObject({
			code: 'PROJECT_PART_NOT_FOUND',
			message: 'The project has no such folder',
		});
	});

	it('says nothing of the folders of a project another window has closed to them (#6170)', async () => {
		const store = new MemoryAdapter();
		const mine = await createScopedWorkspace({ ...probe(), store });
		const theirs = await createScopedWorkspace({ ...probe(), store, empty: true });
		kernels.push(mine.kernel, theirs.kernel);
		const signIn = (kernel: LoamKernel, name: string) =>
			kernel.call('auth-sign-in', {
				method: 'credentials',
				email: `${name}@example.com`,
				password: 'x',
			});
		await signIn(mine.kernel, 'alice');
		await signIn(theirs.kernel, 'bob');
		const { data } = await mine.kernel.call<ProjectV1>('project-update', {
			project: 'atlas',
			parts: [{ title: 'Fonts', onPage: false }],
		});
		const fonts = data?.parts?.at(-1)?.id as string;
		const asked = async (part: string) =>
			(await mine.kernel.call('document-list', { project: 'atlas', part })).error;
		expect(await asked(fonts)).toBeUndefined();
		expect((await asked('none-such'))?.code).toBe('PROJECT_PART_NOT_FOUND');

		const closed = await theirs.kernel.call('project-update', {
			project: 'atlas',
			access: { mode: 'restricted', members: ['mock-user-bob@example.com'] },
		});
		expect(closed.error).toBeUndefined();
		// A folder it had and one it never had are refused alike.
		expect((await asked(fonts))?.code).toBe('PROJECT_NOT_FOUND');
		expect(await asked('none-such')).toEqual(await asked(fonts));
		// So is a document an agent would make in either.
		const made = async (part: string) =>
			(
				await mine.kernel.agent.call(
					'document-create',
					{ type: 'probe', title: 'Sans', project: 'atlas', part },
					{ agent: 'sketcher' }
				)
			).error;
		expect((await made('none-such'))?.code).toBe('PROJECT_NOT_FOUND');
		expect(await made('none-such')).toEqual(await made(fonts));
		const rename = await mine.kernel.call('project-update', {
			project: 'atlas',
			parts: [{ id: fonts, title: 'Typefaces' }],
		});
		expect(rename.error?.code).toBe('PROJECT_NOT_FOUND');
		expect(await store.get('project', mine.scopes.atlas.project as string)).toEqual(closed.data);
	});

	it('keeps another window’s edits and refuses folder changes after it archives the project (#6207)', async () => {
		const store = new MemoryAdapter();
		const mine = await createScopedWorkspace({ ...probe(), store });
		const theirs = await createScopedWorkspace({ ...probe(), store, empty: true });
		kernels.push(mine.kernel, theirs.kernel);
		const project = 'atlas';
		const changed = await theirs.kernel.call('project-update', {
			project,
			purpose: 'Shared',
			parts: [{ title: 'Fonts', onPage: false }],
		});
		expect(changed.success).toBe(true);
		const renamed = await mine.kernel.call<ProjectV1>('project-update', { project, name: 'Maps' });
		expect(renamed.data).toMatchObject({ purpose: 'Shared', parts: [{ title: 'Fonts' }] });
		expect((await theirs.kernel.call('project-archive', { project })).success).toBe(true);
		const edited = await mine.kernel.call('project-update', { project, parts: [{ title: 'New' }] });
		expect(edited.error?.code).toBe('PROJECT_ARCHIVED');
	});
});

describe('the order and the open folders of the documents panel', () => {
	it('sorts by type, by the title a person reads, then by name', async () => {
		const { make, titles } = await shop();
		// A `Memo` or a `Probe note`, made in an order that is neither by name nor by type.
		await make('delta', undefined, 'probe-memo');
		await make('Alpha');
		await make('Beta', undefined, 'probe-memo');
		await make('charlie');
		expect(await titles({ sort: 'title' })).toEqual(['Alpha', 'Beta', 'charlie', 'delta']);
		expect(await titles({ sort: 'type' })).toEqual(['Beta', 'delta', 'Alpha', 'charlie']);
		expect(await titles({ sort: 'recent' })).toEqual(['charlie', 'Beta', 'Alpha', 'delta']);
	});

	it('are the person’s own, kept, and changed only as they may be', async () => {
		const { kernel, fonts, journal } = await shop();
		const view = async () =>
			(await kernel.call<{ state: object }>('view-state-get', { id: 'loam.documents' })).data
				?.state;
		expect(await view()).toEqual({ sort: 'title', open: [] });
		const set = (state: object, id = 'loam.documents') =>
			kernel.call('view-state-set', { id, state });
		const sorted = await set({ sort: 'type' });
		expect((await set({ open: [fonts, fonts] })).success).toBe(true);
		expect(await view()).toEqual({ sort: 'type', open: [fonts] });
		expect(sorted.success).toBe(true);
		for (const wrong of [{ sort: 'size' }, { open: 'all' }, { open: [1] }, { other: true }])
			expect((await set(wrong)).error?.code, JSON.stringify(wrong)).toBe('VALIDATION_ERROR');
		// Nobody reads or changes another person's.
		const other = documentsViewId('somebody');
		expect((await kernel.call('view-state-get', { id: other })).success).toBe(false);
		expect((await set({ sort: 'title' }, other)).success).toBe(false);
		const { report } = await replayKernel(await journal.read(), probe());
		expect(report.diverged).toBe(false);
	});
});
