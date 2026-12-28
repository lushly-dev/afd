/**
 * The documents that a connected app makes and changes (D271), in a project that another window closed to the person or
 * archived (#6170): two kernels over one store, each with a journal of its own. This one's copy of the project is out of
 * date, so only the store says how it stands.
 */

import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { DocumentRecordV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it, vi } from 'vitest';
import type { PaletteItem } from '../palette-index.js';
import {
	cards,
	differs,
	hold,
	kept,
	listed,
	type Options,
	OUTSIDE,
	otherSignsIn,
	replaysTheSame,
	type Started,
	Stationer,
	started,
	sync,
	WRITES,
	window2,
} from './fixtures/stationer.js';

type How = 'closed' | 'archived';
const HOWS: How[] = ['closed', 'archived'];
/** Whoever may not see the project hears nothing of these. */
const NAMES = /Stationer|Opening|Postcard|Gift|work/;

/** Atlas with one card and one in the trash, and a window that will change the project. */
async function windows(options: Options = {}) {
	const made = await started(options);
	const { app, atlas, kernel, scope } = made;
	app
		.of(atlas)
		.push(
			{ id: 'c', title: 'Opening', kind: 'post-card' },
			{ id: 'd', title: 'Old', kind: 'post-card' }
		);
	await sync(made);
	const ids = Object.fromEntries((await listed(made)).map(({ id, title }) => [title, id]));
	const document = ids.Opening as string;
	const old = ids.Old as string;
	const binned = await kernel.call('document-trash', { document: old }, { scope });
	expect(binned.error).toBeUndefined();
	app.asked.length = 0;
	// What it lists there stays as it was: only what this window writes is looked at.
	const elsewhere = new Stationer();
	elsewhere.held.set(atlas, structuredClone(app.of(atlas)));
	const second = await window2(
		{ ...made, app: elsewhere },
		{ ...options, journal: new MemoryJournalSink() }
	);
	return {
		...made,
		document,
		/** What each change is asked with. */
		inputs: {
			'document-create': { type: 'cards' },
			'document-rename': { document, title: 'Closing' },
			'document-trash': { document },
			'document-restore': { document: old },
		} as const,
		async change(how: How) {
			if (how === 'closed') await otherSignsIn(second.kernel);
			const { error } =
				how === 'closed'
					? await second.kernel.call('project-update', {
							project: atlas,
							access: { mode: 'restricted', members: ['mock-user-other@example.com'] },
						})
					: await second.kernel.call('project-archive', { project: atlas });
			expect(error).toBeUndefined();
		},
		async end(replays: (made: Started) => Promise<void> = replaysTheSame) {
			await second.kernel.dispose();
			await kernel.dispose();
			await replays(made);
		},
	};
}
type Windows = Awaited<ReturnType<typeof windows>>;
type Change = keyof Windows['inputs'];
const CHANGES: Change[] = [
	'document-create',
	'document-rename',
	'document-trash',
	'document-restore',
];

const WHO = ['a person', 'an agent that asks', 'an agent that acts'] as const;
/** The app is open to agents, and trusted where one acts at once. */
const TO_AGENTS = {
	entry: {
		trusted: true,
		commands: Object.fromEntries(
			WRITES.map((tool) => [`work-${tool}`, { expose: { agent: true, palette: true } }])
		),
	},
};
const run = ({ kernel, inputs, scope }: Windows, name: Change, who: (typeof WHO)[number]) =>
	who === 'a person'
		? kernel.call<DocumentRecordV1>(name, inputs[name], { scope })
		: kernel.agent.call<DocumentRecordV1>(name, inputs[name], { agent: OUTSIDE, scope });

describe('D271, #6170: a project that another window closed or archived', () => {
	it.each(HOWS.flatMap((how) => WHO.map((who) => [how, who] as const)))(
		'asks no app and no person for a change in one that is %s, for %s, and replays the same',
		async (how, who) => {
			const made = await windows(TO_AGENTS);
			const { app, kernel, store } = made;
			if (who === 'an agent that acts')
				expect(
					(await kernel.call('autonomy-set', { level: 'workspace', mode: 'act' })).error
				).toBeUndefined();
			await made.change(how);
			const before = await kept(store);
			for (const name of CHANGES) {
				const { data, error, metadata } = await run(made, name, who);
				expect(error?.code, name).toBe(
					how === 'archived'
						? 'PROJECT_ARCHIVED'
						: name === 'document-create'
							? 'PROJECT_NOT_FOUND'
							: 'DOCUMENT_NOT_FOUND'
				);
				expect(error?.suggestion, name).toBeTruthy();
				if (how === 'closed')
					expect(JSON.stringify([data, error, metadata?.['dev.loam/kept-by']]), name).not.toMatch(
						NAMES
					);
			}
			expect(app.asked).toEqual([]);
			expect(await cards(kernel)).toEqual([]);
			expect(await kept(store)).toEqual(before);
			await made.end();
		}
	);

	/** What the app comes to, while the project changes. */
	const ENDS = {
		'does it': () => {},
		'refuses it': ({ app }: Windows) => {
			app.refusal = { code: 'LOCKED', message: 'Stationer keeps Opening' };
		},
		'never says': ({ app }: Windows) => {
			app.silent = true;
		},
	} as const;
	type End = keyof typeof ENDS;

	it.each(
		HOWS.flatMap((how) =>
			(Object.keys(ENDS) as End[]).flatMap((end) =>
				CHANGES.map((name) => [how, end, name] as const)
			)
		)
	)('in one that is %s while the app %s, `%s` writes nothing', async (how, end, name) => {
		const made = await windows();
		const { app, store } = made;
		const before = await kept(store);
		const release = hold(app);
		ENDS[end](made);
		const call = run(made, name, 'a person');
		// One that refuses has done nothing that could be held back.
		if (end !== 'refuses it') await vi.waitFor(() => expect(app.asked).toHaveLength(1));
		await made.change(how);
		release();
		const { data, error, metadata } = await call;
		expect(data).toBeUndefined();
		if (end !== 'refuses it') {
			if (how === 'closed') {
				expect(error?.code).toBe('PROJECT_NOT_FOUND');
				expect(JSON.stringify([error, metadata?.['dev.loam/kept-by']])).not.toMatch(NAMES);
			} else
				expect(error).toMatchObject(
					end === 'does it'
						? {
								code: 'DOCUMENT_LIST_UNSAVED',
								message: expect.stringMatching(
									/^Stationer did it, and Loam could not note it here: .*archived/
								),
							}
						: { code: 'DOCUMENT_OUTCOME_UNKNOWN' }
				);
		}
		expect(error?.suggestion).toBeTruthy();
		expect(await kept(store)).toEqual(before);
		await made.end();
	});

	it.each([
		['in New', 'new-list'],
		['among the types', 'document-type-list'],
	])('offers nothing of an app %s, to who may no longer see the project', async (_where, name) => {
		const made = await windows();
		const { kernel, scope } = made;
		const offered = async (input = {}) => kernel.call(name, input, { scope });
		expect(JSON.stringify((await offered()).data)).toMatch(NAMES);
		await made.change('closed');
		const { data, error } = await offered();
		expect(error?.code).toBe('PROJECT_NOT_FOUND');
		expect(JSON.stringify([data, error])).not.toMatch(NAMES);
		// Every type there is, of no project.
		if (name === 'document-type-list') expect((await offered({ all: true })).error).toBeUndefined();
		// With its app gone New has other lines, whatever became of the project.
		await made.end(async (it) => expect(await differs(it)).toEqual([]));
	});

	it.each(['template', 'part'])(
		'says that there is no such project before it says that there is no such %s',
		async (what) => {
			const made = await windows();
			const { kernel, scope } = made;
			const make = async () =>
				(await kernel.call('document-create', { type: 'cards', [what]: 'none' }, { scope })).error;
			expect((await make())?.code).toBe(
				what === 'part' ? 'PROJECT_PART_NOT_FOUND' : 'DOCUMENT_TEMPLATE_UNKNOWN'
			);
			await made.change('closed');
			expect((await make())?.code).toBe('PROJECT_NOT_FOUND');
			await made.end();
		}
	);

	it.each(HOWS)(
		'offers to open the app in search as it stands in the project, once that is %s (D272)',
		async (how) => {
			const made = await windows({ entry: { projects: ['atlas'] } });
			const { kernel, scope } = made;
			const rows = async (input: object) => {
				const { data, error } = await kernel.call<{ items: PaletteItem[] }>(
					'palette-search',
					{ query: 'stationer', ...input },
					{ scope }
				);
				expect(error).toBeUndefined();
				return data?.items.filter(({ kind }) => kind === 'app');
			};
			const opens = [{ name: 'work', description: 'Its own page' }];
			for (const input of [{ kind: 'app' }, {}]) expect(await rows(input)).toMatchObject(opens);
			await made.change(how);
			for (const input of [{ kind: 'app' }, {}]) {
				const found = await rows(input);
				// One that is archived may be read, and so may the app's page in it. One that is closed is as none.
				if (how === 'archived') {
					expect(found).toMatchObject(opens);
					expect(found?.[0]).not.toHaveProperty('disabled');
				} else {
					expect(found).toMatchObject([
						{ name: 'work', description: 'Choose a project to open Stationer', disabled: true },
					]);
					expect(JSON.stringify(found)).not.toMatch(/atlas/i);
				}
			}
			// With its app gone there is nothing to open, whatever became of the project.
			await made.end(async (it) => expect(await differs(it)).toEqual([]));
		}
	);

	it('does nothing after a yes that was given once the project was archived', async () => {
		const made = await windows({ entry: { ...TO_AGENTS.entry, trusted: false } });
		const { app, kernel, store } = made;
		const asked = await run(made, 'document-create', 'an agent that asks');
		expect(asked.error?.code).toBe('CONFIRMATION_PENDING');
		const [card] = await cards(kernel);
		const before = await kept(store);
		await made.change('archived');
		await kernel.call('notification-act', { notification: card?.id, answer: 'confirm' });
		expect(app.asked).toEqual([]);
		expect(await kept(store)).toEqual(before);
		await made.end();
	});
});
