/** A project's parts, what an entry of a change does, and the documents in them (#5769). */

import { readFileSync } from 'node:fs';
import type { JournalEntry } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LoamKernelError } from '../errors.js';
import {
	createScopedWorkspace,
	type KernelReplayReport,
	replayKernel,
	type ScopedWorkspace,
	type ScopedWorkspaceOptions,
} from '../testing.js';
import { documentsDeployment, documentsPorts } from '../testing-documents.js';
import type { LoamKernel, ProjectV1 } from '../types.js';
import {
	changedParts,
	type ProjectPartChangeV1,
	type ProjectPartsChanged,
} from './project-parts.js';
import type { ProjectPartV1 } from './records.js';
import { forApp } from './scope-commands.js';

const kernels: LoamKernel[] = [];
afterEach(async () => {
	await Promise.all(kernels.splice(0).map((kernel) => kernel.dispose()));
});
async function scoped(options: ScopedWorkspaceOptions = {}): Promise<ScopedWorkspace> {
	const workspace = await createScopedWorkspace({ empty: true, ...options });
	kernels.push(workspace.kernel);
	return workspace;
}

const part = (id: string, title = id.toUpperCase(), ready = false): ProjectPartV1 => ({
	id,
	title,
	ready,
});
const ABC = [part('a'), part('b'), part('c')];
const change = (held: ProjectPartV1[], asked: ProjectPartChangeV1[]): ProjectPartsChanged => {
	let made = 0;
	const found = changedParts(held, { parts: asked }, () => `new${++made}`);
	if ('success' in found) throw new Error(found.error?.code);
	return found;
};
const ids = (parts: readonly ProjectPartV1[]): string => parts.map(({ id }) => id).join(' ');

describe('a change to the parts of a project', () => {
	it('changes only what an entry says of a part, and leaves the parts it does not name', () => {
		expect(change(ABC, [{ id: 'b', ready: true }]).parts).toEqual([
			part('a'),
			part('b', 'B', true),
			part('c'),
		]);
		expect(change(ABC, [{ id: 'c', title: '  A   shop ' }]).parts[2]).toEqual(part('c', 'A shop'));
		expect(ABC).toEqual([part('a'), part('b'), part('c')]);
	});

	it('puts a part after another, first or last, and moves no other', () => {
		expect(ids(change(ABC, [{ id: 'c', after: null }]).parts)).toBe('c a b');
		expect(ids(change(ABC, [{ id: 'a', after: 'b' }]).parts)).toBe('b a c');
		expect(
			ids(
				change(ABC, [
					{ id: 'c', after: null },
					{ id: 'b', after: 'c' },
				]).parts
			)
		).toBe('c b a');
		// Named together, in whatever order, they stay where they are.
		expect(ids(change(ABC, [{ id: 'c', ready: true }, { id: 'a' }]).parts)).toBe('a b c');
		expect(ids(change(ABC, [{ id: 'b', after: 'b' }]).parts)).toBe('a b c');
		// Nor does one move that is to go after a part somebody has taken out.
		expect(ids(change(ABC, [{ id: 'a', after: 'z' }]).parts)).toBe('a b c');
	});

	it('puts a new part last, or after the one it says, those after the same one in the order given', () => {
		const title = 'New';
		expect(ids(change(ABC, [{ title }]).parts)).toBe('a b c new1');
		expect(
			ids(
				change(ABC, [
					{ title, after: 'a' },
					{ title, after: 'a' },
				]).parts
			)
		).toBe('a new1 new2 b c');
		expect(
			ids(
				change(ABC, [
					{ title, after: null },
					{ title, after: null },
				]).parts
			)
		).toBe('new1 new2 a b c');
		// One taken out is no place to put another after.
		expect(
			ids(
				change(ABC, [
					{ id: 'a', remove: true },
					{ title, after: 'a' },
				]).parts
			)
		).toBe('b c new1');
		expect(ids(change([], [{ title }, { title }]).parts)).toBe('new1 new2');
	});

	it('undoes any change to exactly what was there', () => {
		const changes: ProjectPartChangeV1[][] = [
			[],
			[
				{ id: 'b', ready: true },
				{ id: 'c', title: 'Shop' },
			],
			[{ id: 'c', after: null }],
			[
				{ id: 'a', after: 'c' },
				{ id: 'b', after: 'a' },
			],
			[
				{ id: 'b', remove: true },
				{ id: 'a', after: 'c', ready: true },
				{ title: 'New', after: 'c' },
			],
			[{ id: 'a', remove: true }],
			[{ id: 'a', remove: true }, { id: 'c', remove: true }, { title: 'New' }],
			[
				{ title: 'New', ready: true, after: null },
				{ id: 'c', after: null },
				{ title: 'Two', after: 'c' },
			],
			ABC.map(({ id }) => ({ id, remove: true })),
		];
		for (const asked of changes) {
			const { parts, undo } = change(ABC, asked);
			const back = change(parts, undo);
			expect(back.parts, JSON.stringify(asked)).toEqual(ABC);
			// And what undoes that does it again, each new part under the id it had.
			expect(change(back.parts, back.undo).parts, JSON.stringify(asked)).toEqual(parts);
		}
	});

	it('undoes only its own change, so another made since stays', () => {
		const undone = (first: ProjectPartChangeV1[], since: ProjectPartChangeV1[]) => {
			const { parts, undo } = change(ABC, first);
			return change(change(parts, since).parts, undo);
		};
		const said = (parts: readonly ProjectPartV1[]) =>
			parts.map(({ id, title, ready }) => `${id}:${title}${ready ? '!' : ''}`).join(' ');
		// The other thing of the same part.
		expect(said(undone([{ id: 'a', ready: true }], [{ id: 'a', title: 'Shop' }]).parts)).toBe(
			'a:Shop b:B c:C'
		);
		expect(said(undone([{ id: 'a', title: 'Shop' }], [{ id: 'a', ready: true }]).parts)).toBe(
			'a:A! b:B c:C'
		);
		// The order somebody gave them since.
		const turned: ProjectPartChangeV1[] = [
			{ id: 'c', after: null },
			{ id: 'b', after: 'c' },
		];
		expect(ids(undone([{ title: 'New' }], turned).parts)).toBe('c b a');
		expect(
			said(
				undone(
					[
						{ id: 'a', ready: true },
						{ id: 'c', ready: true },
					],
					turned
				).parts
			)
		).toBe('c:C b:B a:A');
		expect(ids(undone([{ id: 'b', remove: true }], [{ id: 'c', after: null }]).parts)).toBe(
			'c a b'
		);
		// Where somebody put one since that the change named and did not move.
		expect(
			ids(
				undone(
					[
						{ id: 'a', after: null },
						{ id: 'c', after: 'a' },
					],
					[{ id: 'a', after: 'b' }]
				).parts
			)
		).toBe('b c a');
		// A part somebody took out since: the rest is undone, and it is said that this was not.
		const without: ProjectPartChangeV1[] = [{ id: 'c', remove: true }];
		expect(ids(undone([{ title: 'New' }], without).parts)).toBe('a b');
		const two = undone(
			[
				{ id: 'a', ready: true },
				{ id: 'c', ready: true },
			],
			without
		);
		expect([said(two.parts), two.gone]).toEqual(['a:A b:B', 1]);
	});

	it('leaves out what is about a part taken out meanwhile, and takes out one already gone', () => {
		const both = change(ABC, [
			{ id: 'z', title: 'Z' },
			{ id: 'a', ready: true },
		]);
		expect([both.parts[0], both.gone]).toEqual([part('a', 'A', true), 1]);
		const again = change(ABC, [{ id: 'z', remove: true }]);
		expect([again.parts, again.undo, again.gone]).toEqual([ABC, [], 0]);
	});

	it.each([
		['a title of spaces', [{ title: '  ' }], 'VALIDATION_ERROR'],
		['a title too long', [{ id: 'a', title: 'x'.repeat(81) }], 'VALIDATION_ERROR'],
		['a new part with no title', [{ ready: true }], 'VALIDATION_ERROR'],
		['taking out nothing named', [{ title: 'A', remove: true }], 'VALIDATION_ERROR'],
		['one part twice', [{ id: 'a' }, { id: 'a', ready: true }], 'VALIDATION_ERROR'],
		['a part not there', [{ id: 'z', title: 'Z' }], 'PROJECT_PART_NOT_FOUND'],
		[
			'two parts not there',
			[
				{ id: 'y', ready: true },
				{ id: 'z', after: null },
			],
			'PROJECT_PART_NOT_FOUND',
		],
		['putting one back with no title', [{ id: 'z', remove: false }], 'VALIDATION_ERROR'],
		['more than 24', Array.from({ length: 22 }, () => ({ title: 'T' })), 'VALIDATION_ERROR'],
	])('refuses %s', (_what, asked, code) => {
		expect(() => change(ABC, asked)).toThrow(code);
	});
});

describe('project-update and the parts of a project', () => {
	it('keeps parts, says each once, undoes and replays', async () => {
		const { kernel, store, journal } = await scoped();
		const made = await kernel.call<ProjectV1>('project-create', { name: 'Shop' });
		const project = made.data?.id as string;
		const outlined = await kernel.call<ProjectV1>('project-update', {
			project,
			parts: [{ title: 'Logo' }, { title: 'Home page' }],
		});
		const parts = outlined.data?.parts as ProjectPartV1[];
		expect(parts).toEqual([
			{ id: expect.stringMatching(/^prt_[a-z0-9]{10}$/), title: 'Logo', ready: false },
			{ id: expect.stringMatching(/^prt_[a-z0-9]{10}$/), title: 'Home page', ready: false },
		]);
		expect(parts[0]?.id).not.toBe(parts[1]?.id);
		// The store's own, which is what a reload reads; and another field's change leaves them.
		await kernel.call('project-update', { project, name: 'The shop' });
		expect((await store.get<ProjectV1>('project', project))?.parts).toEqual(parts);
		const ready = await kernel.call<ProjectV1>('project-update', {
			project,
			parts: [{ id: parts[1]?.id, ready: true }],
		});
		expect(ready.undoArgs).toEqual({ project, parts: [{ id: parts[1]?.id, ready: false }] });
		await kernel.call('project-update', ready.undoArgs);
		const gone = await kernel.call('project-update', outlined.undoArgs);
		expect((gone.data as ProjectV1).parts).toEqual([]);
		expect((await store.get<ProjectV1>('project', project))?.parts).toEqual([]);
		const { report } = await replayKernel(await journal.read());
		expect(report.diverged).toBe(false);
	});

	it('says that a part had been taken out, and changes the parts of no archived project', async () => {
		const { kernel } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		const update = (parts: ProjectPartChangeV1[], call: Pick<LoamKernel, 'call'> = kernel) =>
			call.call<ProjectV1>('project-update', { project: 'shop', parts });
		const made = await update([{ title: 'Logo' }, { title: 'Film' }]);
		const [logo, film] = (made.data?.parts ?? []).map(({ id }) => id) as [string, string];
		await update([{ id: film, remove: true }]);
		const late = await update([
			{ id: logo, ready: true },
			{ id: film, ready: true },
		]);
		expect(late.data?.parts).toEqual([{ id: logo, title: 'Logo', ready: true }]);
		expect(late.warnings?.map(({ code }) => code)).toEqual(['PROJECT_PART_NOT_FOUND']);
		// Nor can one go after it.
		const after = await update([{ id: logo, after: film }]);
		expect(after.data?.parts).toEqual(late.data?.parts);
		expect(after.warnings?.map(({ message }) => message)).toEqual([
			expect.stringContaining('could not go after one that is not there'),
		]);
		// With something else to do, the call does that, though none of what it says of the parts is left to do.
		const input = { project: 'shop', name: 'The shop', parts: [{ id: film, ready: true }] };
		expect((await kernel.agent.call('project-update', input)).error?.code).toBe(
			'CONFIRMATION_PENDING'
		);
		const named = await kernel.call<ProjectV1>('project-update', input);
		expect(named.data).toMatchObject({ name: 'The shop', parts: late.data?.parts });
		expect(named.warnings?.map(({ code }) => code)).toEqual(['PROJECT_PART_NOT_FOUND']);
		expect((await kernel.call<ProjectV1>('project-update', named.undoArgs)).data?.name).toBe(
			'Shop'
		);
		await kernel.call('project-archive', { project: 'shop' });
		for (const call of [kernel, kernel.agent])
			expect((await update([{ id: logo, ready: false }], call)).error?.code).toBe(
				'PROJECT_ARCHIVED'
			);
		// Its name is not its work.
		expect((await kernel.call('project-update', { project: 'shop', name: 'S' })).success).toBe(
			true
		);
	});

	it('tells an app nothing of them', async () => {
		const { kernel } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		const { data } = await kernel.call<ProjectV1>('project-update', {
			project: 'shop',
			parts: [{ title: 'Logo' }],
		});
		expect(data?.parts).toHaveLength(1);
		expect(forApp(data as ProjectV1)).not.toHaveProperty('parts');
	});

	it("refuses an agent's bad change before anyone is asked", async () => {
		const { kernel } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		const ask = (parts: ProjectPartChangeV1[]) =>
			kernel.agent.call('project-update', { project: 'shop', parts });
		expect((await ask([{ title: ' ' }])).error?.code).toBe('VALIDATION_ERROR');
		expect((await ask([{ id: 'prt_0000000000', ready: true }])).error?.code).toBe(
			'PROJECT_PART_NOT_FOUND'
		);
		expect((await ask([{ title: 'Logo' }])).error?.code).toBe('CONFIRMATION_PENDING');
	});
});

/** A deployment whose app keeps documents, which a replay of its journal needs too. */
const probe = () => ({ deployment: documentsDeployment(), ports: documentsPorts() });

describe('a document in a part of its project', () => {
	async function shop() {
		const workspace = await scoped(probe());
		const { kernel } = workspace;
		await kernel.call('project-create', { name: 'Shop' });
		await kernel.call('project-create', { name: 'Other' });
		await kernel.call('scope-set', { project: 'shop' });
		const { data } = await kernel.call<ProjectV1>('project-update', {
			project: 'shop',
			parts: [{ title: 'Logo' }, { title: 'Home page' }],
		});
		const [logo, home] = (data?.parts ?? []).map(({ id }) => id) as [string, string];
		const made = await kernel.call<DocumentRecordV1>('document-create', {
			type: 'probe',
			title: 'Mark',
			project: 'shop',
			part: logo,
		});
		return { ...workspace, logo, home, made };
	}

	it('is made in one, put in another or in none, and undone, with who worked on it last unchanged', async () => {
		const { kernel, store, journal, logo, home, made } = await shop();
		const document = made.data?.id as string;
		expect(made.data?.part).toBe(logo);
		const moved = await kernel.call<DocumentRecordV1>('document-update', { document, part: home });
		expect(moved.data).toEqual({ ...made.data, part: home });
		expect(moved.undoArgs).toEqual({ document, part: logo });
		const none = await kernel.call<DocumentRecordV1>('document-update', { document, part: null });
		expect((await store.get<DocumentRecordV1>('document', document))?.part).toBeNull();
		expect((await kernel.call('document-update', none.undoArgs)).success).toBe(true);
		expect((await store.get<DocumentRecordV1>('document', document))?.part).toBe(home);
		// With something else, the change is work on the document.
		const both = await kernel.call<DocumentRecordV1>('document-update', {
			document,
			part: logo,
			tags: ['mark'],
		});
		expect(both.data?.updatedAt).toBeGreaterThan(made.data?.updatedAt as number);
		expect(both.undoArgs).toEqual({ document, part: home, tags: [] });
		const { report } = await replayKernel(await journal.read(), probe());
		expect(report.diverged).toBe(false);
	});

	it('is refused a part its project does not have, a person and an agent alike', async () => {
		const { kernel, journal, logo, made } = await shop();
		const document = made.data?.id as string;
		const code = async (name: string, input: object) =>
			(await kernel.call(name, input)).error?.code;
		const wrong = 'PROJECT_PART_NOT_FOUND';
		expect(await code('document-update', { document, part: 'prt_0000000000' })).toBe(wrong);
		expect(await code('document-create', { type: 'probe', project: 'other', part: logo })).toBe(
			wrong
		);
		expect(await code('document-create', { type: 'probe', project: null, part: logo })).toBe(wrong);
		const agent = await kernel.agent.call('document-update', { document, part: 'prt_0000000000' });
		expect(agent.error?.code).toBe(wrong);
		const create = { type: 'probe', project: 'other', part: logo };
		expect((await kernel.agent.call('document-create', create)).error?.code).toBe(wrong);
		const { report } = await replayKernel(await journal.read(), probe());
		expect(report.diverged).toBe(false);
	});

	it('gives a person and an agent the same refusal, whatever else is wrong with the call', async () => {
		const { kernel, made } = await shop();
		const document = made.data?.id as string;
		const none = 'prt_0000000000';
		for (const [command, input, code] of [
			['document-update', { document, part: none, tags: [''] }, 'PROJECT_PART_NOT_FOUND'],
			[
				'document-create',
				{ type: 'probe', part: none, template: 'nowhere' },
				'DOCUMENT_TEMPLATE_UNKNOWN',
			],
			['document-create', { type: 'probe', part: none, title: ' ' }, 'PROJECT_PART_NOT_FOUND'],
		] as const)
			for (const caller of [kernel, kernel.agent])
				expect((await caller.call(command, input)).error?.code, command).toBe(code);
	});

	it('undoes the rest of a change when the part it was in is no longer there', async () => {
		const { kernel, store, logo, home, made } = await shop();
		const document = made.data?.id as string;
		const held = async () => {
			const { part, tags } = (await store.get<DocumentRecordV1>('document', document)) ?? {};
			return { part, tags };
		};
		// Taken out while the document is in it.
		await kernel.call('project-update', { project: 'shop', parts: [{ id: logo, remove: true }] });
		const change = await kernel.call('document-update', { document, part: home, tags: ['mark'] });
		expect(change.undoArgs).toEqual({ document, part: null, tags: [] });
		expect((await kernel.call('document-update', change.undoArgs)).success).toBe(true);
		expect(await held()).toEqual({ part: null, tags: [] });
		// Or left behind in the project it was moved from.
		await kernel.call('document-update', { document, part: home });
		await kernel.call('document-move', { document, project: 'other' });
		await kernel.call('scope-set', { project: 'other' });
		const { data } = await kernel.call<ProjectV1>('project-update', {
			project: 'other',
			parts: [{ title: 'Film' }],
		});
		const film = data?.parts?.[0]?.id;
		const there = await kernel.call('document-update', { document, part: film, tags: ['reel'] });
		expect((await kernel.call('document-update', there.undoArgs)).success).toBe(true);
		expect(await held()).toEqual({ part: null, tags: [] });
	});

	it.each([
		['put in a part', 'home'],
		['taken out of a part', null],
	] as const)(
		'replays a document %s that goes before the document is written',
		async (_what, to) => {
			const { kernel, store, journal, home, logo, made } = await shop();
			const [part, gone] = to === null ? [null, logo] : [home, home];
			const document = made.data?.id as string;
			let release = (): void => {};
			const writes = store as Required<typeof store>;
			const batch = writes.batchTyped.bind(writes);
			const spy = vi.spyOn(writes, 'batchTyped').mockImplementationOnce(async (rows) => {
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return batch(rows);
			});
			const putting = kernel.call('document-update', { document, part });
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			const taking = kernel.call('project-update', {
				project: 'shop',
				parts: [{ id: gone, remove: true }],
			});
			await new Promise((resolve) => setTimeout(resolve, 20));
			release();
			expect((await putting).success).toBe(true);
			expect((await taking).success).toBe(true);
			const { report } = await replayKernel(await journal.read(), probe());
			expect(report.diverged).toBe(false);
		}
	);

	it('keeps its part through a move and back, and through the part being taken out and put back', async () => {
		const { kernel, store, logo, made } = await shop();
		const document = made.data?.id as string;
		const held = async () => (await store.get<DocumentRecordV1>('document', document))?.part;
		const moved = await kernel.call('document-move', { document, project: 'other' });
		expect(moved.success).toBe(true);
		await kernel.call('scope-set', { project: 'other' });
		expect((await kernel.call('document-move', moved.undoArgs)).success).toBe(true);
		await kernel.call('scope-set', { project: 'shop' });
		expect(await held()).toBe(logo);
		const out = await kernel.call('project-update', {
			project: 'shop',
			parts: [{ id: logo, remove: true }],
		});
		await kernel.call('project-update', out.undoArgs);
		expect(await held()).toBe(logo);
		expect((await kernel.call('document-update', { document, part: logo })).success).toBe(true);
	});
});

describe('a journal from before parts were folders', () => {
	it('replays the same: parts added, renamed, moved, removed and put back, and a document in them', async () => {
		// Written by the kernel of the commit before (#6078), which knew no `onPage`.
		const entries = JSON.parse(
			readFileSync(
				new URL('../../test/fixtures/parts-before-folders.json', import.meta.url),
				'utf8'
			)
		) as JournalEntry[];
		expect(JSON.stringify(entries)).not.toContain('onPage');
		const { kernel, report } = await replayKernel(entries, {
			deployment: documentsDeployment(),
			ports: documentsPorts(),
			keep: true,
		});
		kernels.push(kernel as LoamKernel);
		expect(report.diverged).toBe(false);
		const { data } = await (kernel as LoamKernel).call<ProjectV1>('project-get', {
			project: 'shop',
		});
		expect(data?.parts?.map(({ title, ready }) => [title, ready])).toEqual([
			['The site', true],
			['The logo', true],
		]);
	});

	it('differs only in the words of two refusals, which speak of folders now', async () => {
		const { kernel, journal } = await scoped();
		await kernel.call('project-create', { name: 'Shop' });
		const update = (parts: object[]) => kernel.call('project-update', { project: 'shop', parts });
		await update(Array.from({ length: 24 }, (_, at) => ({ title: `Part ${at}` })));
		/** Each as that kernel said it. */
		const said: Record<string, [message: string, suggestion: string]> = {};
		const none = await update([{ id: 'prt_0000000000', title: 'Gone' }]);
		said[none.error?.message as string] = [
			'The project has no such part',
			"Call project-get for the project's parts, or leave out the id to add one",
		];
		const full = await update([{ title: 'One more' }]);
		said[full.error?.message as string] = [
			'A project has at most 24 parts',
			'Take out parts first, or put two into one',
		];
		const entries = (await journal.read()).map((entry) => {
			const { error } = entry.result ?? {};
			const [message, suggestion] = said[error?.message ?? ''] ?? [];
			return message && error
				? { ...entry, result: { ...entry.result, error: { ...error, message, suggestion } } }
				: entry;
		}) as JournalEntry[];
		const refused = await replayKernel(entries).catch((error: LoamKernelError) => error);
		const { report } = (refused as LoamKernelError).details as { report: KernelReplayReport };
		const differ = report.entries.filter(({ status }) => status !== 'same');
		expect(
			differ.map(({ differences }) => differences?.map(({ path }) => path)),
			JSON.stringify(differ)
		).toEqual([
			['error.message', 'error.suggestion'],
			['error.message', 'error.suggestion'],
		]);
	});
});
