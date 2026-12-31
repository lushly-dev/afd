/**
 * Making, renaming, removing and restoring a document that a connected app keeps, by Loam's own commands (D271), against
 * `fixtures/stationer.ts`.
 */

import { MockAuthAdapter } from '@lushly-dev/afd-auth';
import { MemoryJournalSink } from '@lushly-dev/afd-core';
import type { ConnectedDocumentType, ManifestV6 } from '@lushly-dev/loam-manifest';
import type { DocumentRecordV1, DocumentTypeV1, NewItemV1 } from '@lushly-dev/loam-sdk';
import { MemoryAdapter } from '@lushly-dev/local-db';
import { describe, expect, it, vi } from 'vitest';
import { writeCommandOf } from '../apps/connected-offer.js';
import type { AppsRuntime } from '../apps-runtime.js';
import { createKernelParts, type KernelPartsOptions } from '../kernel.js';
import { DOCUMENT_KIT } from '../late/command-kit.js';
import type { PaletteItem } from '../palette-index.js';
import { createFixedEnvironment, createFixturePorts } from '../testing.js';
import type { LoamKernel } from '../types.js';
import { ASKED_MS } from './connected-create.js';
import { connectedMake } from './connected-make.js';
import {
	boot,
	type Card,
	countPages,
	deployment,
	differs,
	hold,
	kept,
	listed,
	make,
	manifest,
	type Options,
	OUTSIDE,
	otherSignsIn,
	PACKAGE,
	replaysTheSame,
	START,
	type Started,
	Stationer,
	started,
	sync,
	typeWith,
	window2,
} from './fixtures/stationer.js';

/** A type whose app is not told by a key that it was asked before. */
const KEYLESS = typeWith({ create: { command: 'card-make', kind: 'kind' } });

/** Fail each write that `says` something, until the returned call. */
function failing(store: MemoryAdapter, says: string): () => void {
	const real = store.batchTyped.bind(store);
	store.batchTyped = async (operations) => {
		if (JSON.stringify(operations).includes(says)) throw new Error('The store failed');
		return real(operations);
	};
	return () => {
		store.batchTyped = real;
	};
}

describe('D271: a document that a connected app makes', () => {
	it('is made in its project by the command its type names, and is the one a list then shows', async () => {
		const made = await started();
		const { app, atlas, kernel } = made;
		const card = await make(made, { template: 'gift-card' });
		expect(card.error).toBeUndefined();
		expect(app.asked).toEqual([
			['card-make', { title: 'Gift card', kind: 'gift-card', request: expect.any(String) }],
		]);
		expect(app.of(atlas)).toHaveLength(1);
		expect(card.data).toMatchObject({
			type: 'cards',
			title: 'Gift card',
			instance: 'work',
			status: 'active',
			scope: { workspace: 'personal', project: atlas },
			source: { id: 'card 1', kind: 'gift-card', goneAt: null },
		});
		expect(card.undoCommand).toBe('document-trash');
		await sync(made);
		expect((await listed(made)).map(({ id }) => id)).toEqual([card.data?.id]);
		expect((await kernel.call('document-open', { document: card.data?.id })).success).toBe(true);
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it('is offered by its kinds in New, and cannot be chosen while its app is not connected', async () => {
		const made = await started();
		const { app, kernel, scope, store } = made;
		const shown = async (from: LoamKernel) =>
			(await from.call<{ items: NewItemV1[] }>('new-list', {}, { scope })).data?.items.filter(
				(item) => 'type' in item && item.type === 'cards'
			);
		const rows = [
			{ kind: 'document', template: 'post-card', title: 'Postcard', icon: 'system/image' },
			{ kind: 'document', template: 'gift-card', title: 'Gift card', icon: 'system/document' },
		];
		expect(await shown(kernel)).toMatchObject(rows);
		expect((await shown(kernel))?.[0]).not.toHaveProperty('unavailable');
		const types = async (from: LoamKernel) =>
			(
				await from.call<{ types: DocumentTypeV1[] }>('document-type-list', {}, { scope })
			).data?.types.find(({ id }) => id === 'cards');
		expect(await types(kernel)).toMatchObject({
			templates: [{ id: 'post-card', title: 'Postcard' }, { id: 'gift-card' }],
			can: ['create', 'rename', 'trash'],
		});
		// At the workspace, where it keeps none.
		const at = await kernel.call<{ items: NewItemV1[] }>('new-list', {}, { scope: 'workspace' });
		expect(at.data?.items.filter((item) => 'type' in item && item.type === 'cards')).toEqual([]);
		await kernel.dispose();
		app.up = false;
		const later = await boot(app, { store });
		await later.kernel.startInstances();
		expect(await shown(later.kernel)).toMatchObject(
			rows.map((row) => ({ ...row, unavailable: 'Stationer is not connected' }))
		);
		// What its app does stays known, for a page that says why it cannot be done now.
		expect((await types(later.kernel))?.can).toEqual(['create', 'rename', 'trash']);
		const refused = await make({ ...made, kernel: later.kernel });
		expect(refused.error).toMatchObject({
			code: 'MOUNT_UNREACHABLE',
			message: 'Stationer is not connected',
		});
		await later.kernel.call('workspace-app-set', { instance: 'work', enabled: false });
		expect(await shown(later.kernel)).toEqual([]);
		await later.kernel.dispose();
	});

	it('cannot be chosen once its app stopped answering, until it answers again', async () => {
		const made = await started();
		const { app, kernel, scope } = made;
		const shown = async () =>
			(await kernel.call<{ items: NewItemV1[] }>('new-list', {}, { scope })).data?.items
				.filter((item) => 'type' in item && item.type === 'cards')
				.map((item) => 'unavailable' in item && item.unavailable);
		await sync(made);
		expect(await shown()).toEqual([false, false]);
		// Loam holds it ready, and finds out as it asks for its list.
		app.up = false;
		await sync(made);
		expect(await shown()).toEqual(['Stationer is not connected', 'Stationer is not connected']);
		app.up = true;
		await sync(made);
		expect(await shown()).toEqual([false, false]);
		await kernel.dispose();
	});

	it('is not offered where its type names no command, or one that does not pass', async () => {
		const none = await started({ type: typeWith({ create: undefined, rename: undefined }) });
		const items = async ({ kernel, scope }: Started) =>
			(await kernel.call<{ items: NewItemV1[] }>('new-list', {}, { scope })).data?.items.filter(
				(item) => 'type' in item && item.type === 'cards'
			);
		expect(await items(none)).toEqual([]);
		expect((await make(none)).error).toMatchObject({
			code: 'DOCUMENT_HELD_BY_APP',
			message: 'Stationer does not let Loam make documents',
			suggestion: 'Make it in Stationer, and it shows here',
		});
		await none.kernel.dispose();
		const app = new Stationer();
		app.is['card-make'] = { destructive: true };
		const deleting = await started({}, app);
		expect(await items(deleting)).toEqual([]);
		expect((await make(deleting)).error?.code).toBe('DOCUMENT_COMMAND_UNAVAILABLE');
		expect(app.asked).toEqual([]);
		// Said once the page has looked at the project's connected apps, as it does when a project opens.
		await sync(deleting);
		const { data } = await deleting.kernel.call<{ notices: Array<{ message: string }> }>(
			'app-get',
			{ instance: 'work' },
			{ scope: deleting.scope }
		);
		expect(JSON.stringify(data?.notices)).toContain('`card-make`');
		await deleting.kernel.dispose();
	});

	it('is not made where the app refuses, whose words are cut and shown as its own', async () => {
		const made = await started();
		const { app, kernel } = made;
		app.refusal = {
			code: 'DOCUMENT_OUTCOME_UNKNOWN',
			message: `No card stock is left${'!'.repeat(5000)}`,
			suggestion: 'Order more',
		};
		const refused = await make(made);
		expect(refused.error).toMatchObject({
			code: 'DOCUMENT_REFUSED_BY_APP',
			suggestion: 'Order more',
		});
		expect(refused.error?.message).toMatch(/^No card stock is left/);
		expect(refused.error?.message.length).toBeLessThan(1000);
		expect(await listed(made)).toEqual([]);
		// Nothing was made, so the next press is a new one.
		app.refusal = undefined;
		expect((await make(made)).success).toBe(true);
		const [first, second] = app.asked.map(([, input]) => input.request);
		expect(second).not.toBe(first);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it.each([
		['with no id', {}],
		['with an id that is no text', { id: { a: 1 } }],
		['with nothing', null],
	])('is not known to be made by an answer %s', async (_what, says) => {
		const made = await started();
		made.app.says = says;
		expect((await make(made)).error).toMatchObject({
			code: 'DOCUMENT_OUTCOME_UNKNOWN',
			message: 'Stationer did not say whether it made Postcard',
			suggestion: 'Look in Atlas before you make another',
		});
		await made.kernel.dispose();
	});

	it('can retry a second press that waited for a pre-numbering answer', async () => {
		const made = await started({ type: KEYLESS });
		const { app, store, kernel, atlas } = made;
		app.silent = true;
		await make(made);
		// Before numbering, unanswered choices used the plain key and stored no title.
		const table = 'connected-asked';
		const [row] = (await store.list<{ id: string; title?: string }>(table, {})).data;
		if (!row) throw new Error('Expected an unanswered choice');
		delete row.title;
		await store.batchTyped([
			{ op: 'remove', table, id: row.id },
			{ op: 'put', table, id: row.id, data: row },
		]);
		const press = () => make(made, { recent: true });
		const { lists } = app;
		let release = () => {};
		app.listGate = new Promise((resolve) => {
			release = resolve;
		});
		const first = press();
		await vi.waitFor(() => expect(app.lists).toBeGreaterThan(lists));
		const second = press();
		await new Promise((resolve) => setImmediate(resolve));
		app.listGate = undefined;
		release();
		expect((await first).data?.source?.id).toBe('card 1');
		expect((await second).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		app.silent = false;
		expect((await press()).data?.source?.id).toBe('card 2');
		expect(app.of(atlas)).toHaveLength(2);
		await kernel.dispose();
	});

	it('reserves a template number until the unanswered creation expires', async () => {
		let now = START;
		const clock = { now: () => now };
		const made = await started({ clock });
		const second = await window2(made, { clock });
		const input = { recent: true, template: 'post-card' };
		const press = () => make({ ...second, scope: made.scope }, input);
		try {
			await otherSignsIn(second.kernel);
			expect((await make(made, input)).data?.title).toBe('Postcard');
			const answer = hold(made.app);
			const first = make(made, input);
			await vi.waitFor(() => expect(made.app.made).toBe(2));
			made.app.gate = undefined;
			const next = await press();
			made.app.silent = true;
			answer();
			expect((await first).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
			made.app.silent = false;
			expect(made.app.of(made.atlas)[1]?.title).toBe('Postcard 2');
			expect(next.data?.title).toBe('Postcard 3');
			now += ASKED_MS;
			expect((await press()).data?.title).toBe('Postcard 2');
		} finally {
			await second.kernel.dispose();
			await made.kernel.dispose();
		}
	});

	it('keeps an explicit title separate from an unanswered numbered choice in New', async () => {
		const made = await started();
		const press = () => make(made, { recent: true });
		await press();
		made.app.silent = true;
		expect((await press()).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		made.app.silent = false;
		const explicit = await make(made, { title: 'Postcard' });
		expect(explicit.data).toMatchObject({ title: 'Postcard', source: { id: 'card 3' } });
		expect((await press()).data).toMatchObject({ title: 'Postcard 2', source: { id: 'card 2' } });
		await made.kernel.dispose();
	});

	it.each([undefined, KEYLESS])(
		'keeps the numbered title after sync reveals a lost answer (%#)',
		async (type) => {
			const made = await started(type ? { type } : {});
			const press = () => make(made, { recent: true, template: 'post-card' });
			await press();
			await make(made, { title: 'Postcard 3' });
			made.app.silent = true;
			expect((await press()).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
			made.app.silent = false;
			await sync(made);
			const found = await press();
			expect(found.data).toMatchObject({ title: 'Postcard 2', source: { id: 'card 3' } });
			expect(made.app.of(made.atlas)).toHaveLength(3);
			await made.kernel.dispose();
		}
	);

	it('is made once where the answer was lost and New is pressed again, by an app that takes a key', async () => {
		const made = await started();
		const { app, atlas, kernel } = made;
		app.silent = true;
		expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		app.silent = false;
		const again = await make(made);
		expect(again.data?.source?.id).toBe('card 1');
		expect(app.of(atlas)).toHaveLength(1);
		const [first, second] = app.asked.map(([, input]) => input.request);
		expect(second).toBe(first);
		// It is known now, so the next is another.
		expect((await make(made)).data?.source?.id).toBe('card 2');
		expect(await listed(made)).toHaveLength(2);
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it('is found by the list where the answer was lost and the app takes no key', async () => {
		const type = typeWith({ create: { command: 'card-make', kind: 'kind' } });
		const made = await started({ type });
		const { app, atlas, kernel } = made;
		// One of the same kind that was there before is not the one.
		app.of(atlas).push({ id: 'old', title: 'Postcard', kind: 'post-card' });
		await sync(made);
		app.silent = true;
		expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		app.silent = false;
		const found = await make(made);
		expect(found.data?.source?.id).toBe('card 1');
		expect(found.warnings).toMatchObject([
			{ code: 'DOCUMENT_FOUND', message: 'Stationer had made Postcard' },
		]);
		expect(app.asked).toHaveLength(1);
		expect((await make(made)).data?.source?.id).toBe('card 2');
		expect(await listed(made)).toHaveLength(3);
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it.each(
		[
			['that takes a key', typeWith()],
			['that takes none', typeWith({ create: { command: 'card-make', kind: 'kind' } })],
		].flatMap(([what, type]) =>
			['Postcard ', 'Tab\tparty', ' \u200bSummer\n'].map((title) => [title, what, type] as const)
		)
	)('is made once where it was asked for as %j, by an app %s', async (title, _what, type) => {
		const made = await started({ type: type as object });
		const { app, atlas, kernel } = made;
		app.silent = true;
		expect((await make(made, { title })).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		app.silent = false;
		const again = await make(made, { title });
		expect(again.error).toBeUndefined();
		expect(app.of(atlas)).toHaveLength(1);
		// What the app was sent, and what Loam shows at once, is what a list then shows.
		const called = again.data?.title;
		expect(called).toBe(called?.trim());
		expect(app.of(atlas)[0]?.title).toBe(called);
		await sync(made);
		expect((await listed(made)).map((record) => record.title)).toEqual([called]);
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it.each(['\u200b', ' \t', '\u2800'])(
		'is not made with a title of nothing to see, %j',
		async (title) => {
			const made = await started();
			expect((await make(made, { title })).error).toMatchObject({
				code: 'VALIDATION_ERROR',
				message: 'A document title is 1 to 200 characters',
			});
			expect(made.app.asked).toEqual([]);
			await made.kernel.dispose();
		}
	);

	it('is found after a list that Loam asked for in between, and by a window opened since', async () => {
		const type = typeWith({ create: { command: 'card-make', kind: 'kind' } });
		const made = await started({ type });
		made.app.silent = true;
		await make(made);
		await made.kernel.dispose();
		made.app.silent = false;
		const second = await window2(made, { type });
		await sync({ ...made, kernel: second.kernel });
		const found = await make({ ...made, kernel: second.kernel });
		expect(found.data?.source?.id).toBe('card 1');
		expect(made.app.asked).toHaveLength(1);
		expect(await listed({ ...made, kernel: second.kernel })).toHaveLength(1);
		await second.kernel.dispose();
	});

	/** Both ways an app may be asked twice: it takes a key, or Loam looks in its list. */
	const WAYS = [
		['an app that takes a key', typeWith()],
		['any other', typeWith({ create: { command: 'card-make', kind: 'kind' } })],
	] as const;

	it.each(
		(['the app', 'Loam itself'] as const).flatMap((by) =>
			WAYS.map(([whose, type]) => [by, whose, type] as const)
		)
	)(
		'is made once where %s refuses the press after the lost answer, by %s',
		async (by, _whose, type) => {
			const made = await started({ type });
			const { app, atlas, kernel } = made;
			app.silent = true;
			expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
			app.silent = false;
			// Its list is behind, and does not show the card yet.
			app.behind = true;
			if (by === 'the app') app.refusal = { code: 'BUSY', message: 'Come back later' };
			else app.limit = true;
			expect((await make(made)).error?.code).toBe(
				by === 'the app' ? 'DOCUMENT_REFUSED_BY_APP' : 'RATE_LIMITED'
			);
			app.refusal = undefined;
			app.limit = false;
			app.behind = false;
			expect((await make(made)).data?.source?.id).toBe('card 1');
			expect(app.of(atlas)).toHaveLength(1);
			const sent = app.asked.map(([, input]) => input.request);
			expect(new Set(sent).size).toBe(1);
			await kernel.dispose();
			expect(await differs(made)).toEqual([]);
		}
	);

	it.each(WAYS)(
		'is found in the list of the moment it was asked for, by %s',
		async (_whose, type) => {
			// The clock stands still, so a time tells none of these apart.
			const made = await started({ type });
			const { app, atlas, kernel } = made;
			app.of(atlas).push({ id: 'old', title: 'Postcard', kind: 'post-card' });
			await sync(made);
			app.silent = true;
			await make(made);
			app.silent = false;
			await sync(made);
			const found = await make(made);
			expect(found.data?.source?.id).toBe('card 1');
			expect(found.warnings).toMatchObject([{ code: 'DOCUMENT_FOUND' }]);
			expect(app.of(atlas)).toHaveLength(2);
			// That one is known now, so the next is another.
			expect((await make(made)).data?.source?.id).toBe('card 2');
			await kernel.dispose();
			expect(await differs(made)).toEqual([]);
		}
	);

	it.each(
		WAYS.flatMap(([whose, type]) =>
			(['document-rename', 'document-trash'] as const).map((name) => [name, whose, type] as const)
		)
	)(
		'is another once the lost one was listed and a person ran %s on it, by %s',
		async (name, _whose, type) => {
			const made = await started({ type });
			const { app, atlas, kernel, scope } = made;
			app.silent = true;
			await make(made);
			app.silent = false;
			await sync(made);
			const document = (await listed(made))[0]?.id;
			const input = { document, ...(name === 'document-rename' ? { title: 'Mine' } : {}) };
			expect((await kernel.call(name, input, { scope })).error).toBeUndefined();
			const next = await make(made);
			expect(next.data).toMatchObject({ title: 'Postcard', source: { id: 'card 2' } });
			expect(next.warnings ?? []).toEqual([]);
			// What is in the app's bin stays in the trash here.
			const first = (await kernel.call<DocumentRecordV1>('document-get', { document })).data;
			expect(first).toMatchObject(
				name === 'document-rename'
					? { title: 'Mine', status: 'active' }
					: { status: 'trashed', source: { removed: 'trash' } }
			);
			expect(app.of(atlas).map(({ id }) => id)).toEqual(
				name === 'document-rename' ? ['card 1', 'card 2'] : ['card 2']
			);
			await kernel.dispose();
			await replaysTheSame(made);
		}
	);

	it('is not looked for in a list that the deployment closes to the page', async () => {
		const made = await started({
			type: typeWith({ create: { command: 'card-make', kind: 'kind' } }),
			entry: { commands: { 'work-card-list': { expose: { palette: false } } } },
		});
		const { app, kernel } = made;
		app.silent = true;
		expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		app.silent = false;
		const { lists } = app;
		// Loam cannot tell then, so it says so, and has no second one made.
		expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		expect(app.lists).toBe(lists);
		expect(app.asked).toHaveLength(1);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('is another where the app had lost the first again, as its list says', async () => {
		const made = await started();
		const { app, atlas, kernel } = made;
		app.silent = true;
		await make(made);
		app.silent = false;
		await sync(made);
		// Binned in the app itself, which still knows the key it was made with.
		app.bin.set('card 1', app.of(atlas).splice(0, 1)[0] as Card);
		await sync(made);
		expect((await make(made)).data?.source?.id).toBe('card 2');
		expect((await listed(made)).filter(({ source }) => source?.goneAt === null)).toHaveLength(1);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('has its title in one place, so a rename leaves no old one behind', async () => {
		const made = await started();
		const { kernel, store, scope } = made;
		const { data } = await make(made, { title: 'Original' });
		const source = { id: 'card 1', kind: 'post-card', updatedAt: null, goneAt: null };
		expect(data?.source).toEqual(source);
		const renamed = await kernel.call<DocumentRecordV1>(
			'document-rename',
			{ document: data?.id, title: 'Renamed' },
			{ scope }
		);
		expect(renamed.data).toMatchObject({ title: 'Renamed', source });
		expect(JSON.stringify((await store.list('document', {})).data)).not.toContain('Original');
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it('is said to be made where Loam finds it in the list and cannot note it', async () => {
		const made = await started({ type: KEYLESS });
		const { app, atlas, kernel, store } = made;
		app.silent = true;
		await make(made);
		app.silent = false;
		const stop = failing(store, '"op":"create","table":"document"');
		expect((await make(made)).error).toMatchObject({
			code: 'DOCUMENT_LIST_UNSAVED',
			message: 'Stationer did it, and Loam could not note it here',
		});
		stop();
		expect((await make(made)).data?.source?.id).toBe('card 1');
		expect(app.of(atlas)).toHaveLength(1);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it.each([
		['the list was read, by an app that takes no key', KEYLESS, 'DOCUMENT_OUTCOME_UNKNOWN'],
		['it was made, by one that takes a key', typeWith(), 'DOCUMENT_LIST_UNSAVED'],
	] as const)(
		'is never said to be asked of nobody where the store fails once %s',
		async (_when, type, code) => {
			const made = await started({ type });
			const { app, atlas, kernel, store } = made;
			app.silent = true;
			await make(made);
			app.silent = false;
			const get = store.get.bind(store);
			store.get = async (table: string, id: string) => {
				if (table === 'document') throw new Error('The store failed');
				return get(table, id) as never;
			};
			const { error } = await make(made);
			expect(error?.code).toBe(code);
			expect(error?.message).not.toContain('asked nobody');
			store.get = get;
			expect((await make(made)).data?.source?.id).toBe('card 1');
			expect(app.of(atlas)).toHaveLength(1);
			await kernel.dispose();
			expect(await differs(made)).toEqual([]);
		}
	);

	it('keeps the time of the press that was lost where the store fails before a later one is asked', async () => {
		let now = START;
		const made = await started({ clock: { now: () => now } });
		const { app, kernel, store } = made;
		app.deaf = true;
		await make(made);
		app.deaf = false;
		now += ASKED_MS - 1000;
		const batch = store.batchTyped.bind(store);
		const get = store.get.bind(store);
		store.batchTyped = async (operations) => {
			const done = await batch(operations);
			store.batchTyped = batch;
			// Its note is written, and what is read next of the app fails once.
			store.get = async (table: string, id: string) => {
				if (table !== 'workspace-app') return get(table, id) as never;
				store.get = get;
				throw new Error('The store failed');
			};
			return done;
		};
		expect((await make(made)).error?.message).toContain('asked nobody');
		expect(app.asked).toEqual([]);
		const noted = () => store.list<{ last: number }>('connected-asked', {});
		expect((await noted()).data.map(({ last }) => last)).toEqual([START]);
		now += 2000;
		expect((await make(made)).data?.source?.id).toBe('card 1');
		expect((await noted()).data).toEqual([]);
		await kernel.dispose();
	});

	it('is another one of its kind, or ten minutes later', async () => {
		let now = START;
		const type = typeWith({ create: { command: 'card-make', kind: 'kind' } });
		const made = await started({ type, clock: { now: () => now } });
		const { app } = made;
		app.silent = true;
		await make(made);
		app.silent = false;
		expect((await make(made, { template: 'gift-card' })).data?.source?.id).toBe('card 2');
		now += ASKED_MS + 1;
		expect((await make(made)).data?.source?.id).toBe('card 3');
		await made.kernel.dispose();
	});

	it('is never one that somebody else made there under another name', async () => {
		const type = typeWith({ create: { command: 'card-make', kind: 'kind' } });
		const made = await started({ type });
		const { app, atlas, kernel } = made;
		app.deaf = true;
		expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
		app.deaf = false;
		app.of(atlas).push({ id: 'theirs', title: 'Summer party', kind: 'post-card' });
		const mine = await make(made);
		expect(mine.data).toMatchObject({ title: 'Postcard', source: { id: 'card 1' } });
		expect(mine.warnings ?? []).toEqual([]);
		await sync(made);
		expect(await listed(made)).toMatchObject([
			{ title: 'Postcard', createdBy: 'local' },
			{ title: 'Summer party', createdBy: 'app:work' },
		]);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it.each(WAYS)(
		'is one for ten minutes from the last press that was never answered, by %s',
		async (_whose, type) => {
			let now = START;
			const made = await started({ type, clock: { now: () => now } });
			const { app, atlas, kernel } = made;
			// The first never arrived, and the second did.
			app.deaf = true;
			expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
			app.deaf = false;
			app.silent = true;
			now = START + ASKED_MS - 30_000;
			expect((await make(made)).error?.code).toBe('DOCUMENT_OUTCOME_UNKNOWN');
			app.silent = false;
			// Another kind, made once the first press is ten minutes old, takes only what is over from the store.
			now = START + ASKED_MS + 5_000;
			expect((await make(made, { template: 'gift-card' })).data?.source?.id).toBe('card 2');
			now = START + ASKED_MS + 10_000;
			await sync(made);
			const found = await make(made);
			expect(found.data?.source?.id).toBe('card 1');
			expect(found.warnings).toMatchObject([{ code: 'DOCUMENT_FOUND' }]);
			expect(app.of(atlas)).toHaveLength(2);
			await kernel.dispose();
		}
	);

	it('is no longer kept for a press that was refused since', async () => {
		let now = START;
		const made = await started({ clock: { now: () => now } });
		const { app, kernel } = made;
		app.silent = true;
		await make(made);
		app.silent = false;
		app.refusal = { code: 'BUSY', message: 'Come back later' };
		now = START + ASKED_MS - 30_000;
		expect((await make(made)).error?.code).toBe('DOCUMENT_REFUSED_BY_APP');
		app.refusal = undefined;
		now = START + ASKED_MS + 10_000;
		expect((await make(made)).data?.source?.id).toBe('card 2');
		await kernel.dispose();
	});

	it('is made twice by two presses, and each once', async () => {
		const made = await started();
		const both = await Promise.all([make(made), make(made)]);
		expect(both.map(({ data }) => data?.source?.id).sort()).toEqual(['card 1', 'card 2']);
		expect(await listed(made)).toHaveLength(2);
		await made.kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('is not marked as gone by a list that was asked for before it', async () => {
		const made = await started();
		const { app, atlas, kernel } = made;
		app.of(atlas).push({ id: 'old', title: 'Old', kind: 'post-card' });
		await sync(made);
		// The list is read before the card is there, and comes after it.
		let release = () => {};
		app.listGate = new Promise((resolve) => {
			release = resolve;
		});
		const { lists } = app;
		const asked = sync(made);
		await vi.waitFor(() => expect(app.lists).toBe(lists + 1));
		app.listGate = undefined;
		const card = await make(made);
		expect(card.data?.source).toMatchObject({ id: 'card 1', goneAt: null });
		release();
		await asked;
		expect((await listed(made)).map(({ source }) => source?.goneAt)).toEqual([null, null]);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});
});

/** Hold the first write of a note that an app is asked, until the returned call. */
const holdNote = (store: MemoryAdapter) => holdWrite(store, '"connected-asked"');

/** Holds back the first write whose operations say `of`. */
function holdWrite(store: MemoryAdapter, of: string) {
	const real = store.batchTyped.bind(store);
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let waits = 0;
	const spy = vi.spyOn(store, 'batchTyped').mockImplementation(async (operations) => {
		if (JSON.stringify(operations).includes(of) && waits++ === 0) await held;
		return real(operations);
	});
	return {
		waits: () => waits > 0,
		release: () => {
			spy.mockRestore();
			release();
		},
	};
}

describe('D271: whoever asked is looked at again after every wait', () => {
	/** Each wait of a change: what is held back, the call that waits there, and what lets it go on. */
	const WAITS = {
		'Loam notes that it will ask': async (made: Started) => {
			const { waits, release } = holdNote(made.store);
			const call = make(made);
			await vi.waitFor(() => expect(waits()).toBe(true));
			return { call, release };
		},
		'Loam reads whether it was asked for before': async (made: Started) => {
			const { app, store } = made;
			app.silent = true;
			await make(made);
			app.silent = false;
			let release = () => {};
			const until = new Promise<void>((resolve) => {
				release = resolve;
			});
			let waits = false;
			const get = store.get.bind(store);
			store.get = async (table: string, id: string) => {
				if (table === 'connected-asked' && !waits) {
					waits = true;
					await until;
				}
				return get(table, id) as never;
			};
			const call = make(made);
			await vi.waitFor(() => expect(waits).toBe(true));
			return { call, release };
		},
		'the app is asked whether it made it': async (made: Started) => {
			const { app } = made;
			app.silent = true;
			await make(made);
			app.silent = false;
			let release = () => {};
			app.listGate = new Promise((resolve) => {
				release = resolve;
			});
			const { lists } = app;
			const call = make(made);
			await vi.waitFor(() => expect(app.lists).toBe(lists + 1));
			app.listGate = undefined;
			return { call, release };
		},
		'the app makes it': async (made: Started) => {
			const release = hold(made.app);
			const call = make(made);
			await vi.waitFor(() => expect(made.app.asked).toHaveLength(1));
			return { call, release };
		},
		'the app removes it': async (made: Started) => {
			made.app.of(made.atlas).push({ id: 'c', title: 'Opening', kind: 'post-card' });
			await sync(made);
			const document = (await listed(made))[0]?.id;
			const release = hold(made.app);
			const call = made.kernel.call<DocumentRecordV1>(
				'document-trash',
				{ document },
				{ scope: made.scope }
			);
			await vi.waitFor(() => expect(made.app.asked).toHaveLength(1));
			return { call, release };
		},
	};
	const CHANGES = {
		'another person signs in': [
			({ kernel }: Started) => otherSignsIn(kernel),
			/Who is signed in changed/,
		],
		'the person signs out': [
			async ({ kernel }: Started) => {
				expect((await kernel.call('auth-sign-out', {})).error).toBeUndefined();
			},
			/Who is signed in changed/,
		],
		'the app is turned off': [
			async ({ kernel }: Started) => {
				await kernel.call('workspace-app-set', { instance: 'work', enabled: false });
			},
			/turned off here/,
		],
		'the project is archived': [
			async ({ kernel, atlas }: Started) => {
				await kernel.call('project-archive', { project: atlas });
			},
			/is archived/,
		],
		'the project is closed to them': [
			async ({ store, atlas }: Started) => {
				// As its owner does it, in a window of their own.
				await store.update('project', atlas, {
					access: { mode: 'restricted', members: ['mock-user-owner@example.com'] },
				});
			},
			/No project with that name is available/,
		],
	} as const;

	it.each(
		Object.keys(WAITS).flatMap((wait) => Object.keys(CHANGES).map((change) => [change, wait]))
	)('asks for nothing more, and writes nothing, where %s while %s', async (what, where) => {
		const made = await started({ type: KEYLESS });
		const { app, kernel, store } = made;
		await kernel.call('auth-sign-in', {
			method: 'credentials',
			email: 'first@example.com',
			password: 'pw',
		});
		const { call, release } = await WAITS[where as keyof typeof WAITS](made);
		const asked = app.asked.length;
		const [change, why] = CHANGES[what as keyof typeof CHANGES];
		await change(made);
		release();
		const { error } = await call;
		expect(error?.message).toMatch(why);
		expect(error?.suggestion).toBeTruthy();
		expect(app.asked).toHaveLength(asked);
		if (where === 'Loam reads whether it was asked for before') {
			const entries = await made.journal.read();
			const presses = entries.filter(({ command }) => command === 'document-create');
			expect(presses).toHaveLength(2);
			const lists = entries.filter(({ command }) => command === 'work-card-list');
			expect(
				lists.filter(({ context }) =>
					presses.some((press) => press.context?.traceId === context?.parent)
				)
			).toEqual([]);
		}
		// The page of whoever is there now may have listed it since, as the app's own.
		const rows = await kept(store);
		expect(rows.filter(({ createdBy }) => createdBy !== 'app:work')).toEqual([]);
		expect(rows.filter(({ status }) => status === 'trashed')).toEqual([]);
		// Nothing was asked for, so nothing is kept of it.
		if (where === 'Loam notes that it will ask')
			expect((await store.list('connected-asked', {})).data).toEqual([]);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});
});

describe('D271: a document that its app renames, removes and restores', () => {
	/** With one card, `Opening`, that Loam knows. */
	async function withCard(options: Options = {}) {
		const made = await started(options);
		made.app.of(made.atlas).push({ id: 'c', title: 'Opening', kind: 'post-card' });
		await sync(made);
		const [record] = await listed(made);
		const document = record?.id as string;
		const run = (name: string, input: object = {}) =>
			made.kernel.call<DocumentRecordV1>(name, { document, ...input }, { scope: made.scope });
		return { ...made, document, run };
	}

	it('closes no tab of who signed in as it was written, nor does its replay', async () => {
		const made = await withCard();
		const { document, kernel, run, scope, store } = made;
		const tabs = async () => {
			const { data } = await kernel.call<{ groups: Array<{ tabs: Array<{ document: string }> }> }>(
				'editor-get',
				{},
				{ scope }
			);
			return data?.groups.flatMap((group) => group.tabs.map((tab) => tab.document));
		};
		await otherSignsIn(kernel);
		expect((await kernel.call('scope-set', { project: made.atlas })).error).toBeUndefined();
		expect((await run('document-open')).error).toBeUndefined();
		expect(await tabs()).toEqual([document]);
		const mine = { method: 'credentials', email: 'me@example.com', password: 'pw' };
		expect((await kernel.call('auth-sign-in', mine)).error).toBeUndefined();
		const { waits, release } = holdWrite(store, '"trashed"');
		const call = run('document-trash');
		await vi.waitFor(() => expect(waits()).toBe(true));
		await otherSignsIn(kernel);
		release();
		expect((await call).error).toBeUndefined();
		expect(await tabs()).toEqual([document]);
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it('has the app do it first, and follows it', async () => {
		const made = await withCard();
		const { app, atlas, kernel, run } = made;
		const renamed = await run('document-rename', { title: 'Closing' });
		expect(renamed.data).toMatchObject({ title: 'Closing' });
		expect(renamed).toMatchObject({
			undoCommand: 'document-rename',
			undoArgs: { title: 'Opening' },
		});
		expect(app.of(atlas)[0]?.title).toBe('Closing');
		const binned = await run('document-trash');
		expect(binned.data).toMatchObject({ status: 'trashed', source: { removed: 'trash' } });
		expect(binned.undoCommand).toBe('document-restore');
		expect(app.of(atlas)).toEqual([]);
		expect(await listed(made)).toEqual([]);
		// The app lists it no more, which changes nothing.
		await sync(made);
		expect((await run('document-get')).data).toMatchObject({ status: 'trashed' });
		const back = await run('document-restore');
		expect(back.data).toMatchObject({ status: 'active', title: 'Closing' });
		expect(back.data?.source).toEqual({
			id: 'c',
			kind: 'post-card',
			updatedAt: null,
			goneAt: null,
		});
		expect(app.of(atlas)).toHaveLength(1);
		expect(await listed(made)).toHaveLength(1);
		expect(app.asked).toEqual([
			['card-rename', { id: 'c', title: 'Closing' }],
			['card-bin', { id: 'c' }],
			['card-unbin', { id: 'c' }],
		]);
		await kernel.dispose();
		await replaysTheSame(made);
	});

	it('changes nothing here where the app refuses, and keeps the tab open', async () => {
		const made = await withCard();
		const { app, kernel, run, document, scope } = made;
		await run('document-open');
		app.refusal = { code: 'LOCKED', message: 'It is at the printer' };
		for (const [name, input] of [
			['document-rename', { title: 'Closing' }],
			['document-trash', {}],
		] as const)
			expect((await run(name, input)).error, name).toMatchObject({
				code: 'DOCUMENT_REFUSED_BY_APP',
				message: 'It is at the printer',
			});
		expect((await listed(made))[0]).toMatchObject({ title: 'Opening', status: 'active' });
		const tabs = async () =>
			JSON.stringify((await kernel.call('editor-get', {}, { scope })).data).includes(document);
		expect(await tabs()).toBe(true);
		app.refusal = undefined;
		expect((await run('document-trash')).success).toBe(true);
		expect(await tabs()).toBe(false);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('deletes only where a person said that it may go for good, and restores nothing deleted', async () => {
		const made = await withCard({ type: typeWith({ restore: undefined }) });
		const { app, kernel, run } = made;
		expect((await run('document-trash')).error).toMatchObject({
			code: 'DOCUMENT_REMOVE_FOREVER',
			message: "Stationer deletes it, and Loam can't bring it back",
		});
		expect(app.asked).toEqual([]);
		const gone = await run('document-trash', { forever: true });
		expect(gone.data).toMatchObject({ status: 'trashed', source: { removed: 'deleted' } });
		expect(gone.undoCommand).toBeUndefined();
		expect((await run('document-restore')).error).toMatchObject({
			message: 'Deleted in Stationer',
			suggestion: "Loam can't bring it back",
		});
		expect(app.asked).toEqual([['card-bin', { id: 'c' }]]);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('leaves a document its app no longer has to Loam, as before', async () => {
		const made = await withCard();
		const { app, atlas, kernel, run } = made;
		app.held.set(atlas, []);
		await sync(made);
		const none = {
			code: 'DOCUMENT_HELD_BY_APP',
			message: 'No longer in Stationer',
			suggestion: 'Bring it back there, or move it to the trash',
		};
		expect((await run('document-rename', { title: 'Closing' })).error).toMatchObject(none);
		const { error } = await kernel.agent.call(
			'document-rename',
			{ document: made.document, title: 'Closing' },
			{ agent: OUTSIDE, scope: made.scope }
		);
		expect(error).toMatchObject(none);
		expect((await run('document-trash')).data).toMatchObject({ status: 'trashed' });
		expect((await run('document-restore')).data).toMatchObject({ status: 'active' });
		expect(app.asked).toEqual([]);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('is called what a list would call it, whatever is put around its new name', async () => {
		const made = await withCard();
		expect((await run_(made, ' Clos\ning ')).data?.title).toBe(made.app.of(made.atlas)[0]?.title);
		const [record] = await listed(made);
		await sync(made);
		expect((await listed(made))[0]).toEqual(record);
		expect((await run_(made, '\u200b')).error?.code).toBe('VALIDATION_ERROR');
		await made.kernel.dispose();
		await replaysTheSame(made);
	});
	const run_ = ({ run }: Awaited<ReturnType<typeof withCard>>, title: string) =>
		run('document-rename', { title });

	it.each([
		['whose app it is', 'document', 0, 'DOCUMENT_LIST_UNSAVED'],
		['who may still see its project', 'project', 1, 'DOCUMENT_OUTCOME_UNKNOWN'],
	])(
		'says so, and says the same in a replay, where the store cannot read %s',
		async (_what, table, asked, code) => {
			const made = await withCard();
			const { app, kernel, run, store } = made;
			app.refusal = { code: 'LOCKED', message: 'It is locked' };
			const get = store.get.bind(store);
			let reads = 0;
			const spy = vi.spyOn(store, 'get').mockImplementation(async (from, id) => {
				// The first read of it finds what the call is about, or comes once the app has refused.
				if (from === table && app.asked.length === asked && reads++ === 1 - asked)
					throw new Error('The store is gone');
				return get(from, id);
			});
			const { error } = await run('document-rename', { title: 'Closing' });
			expect(reads).toBeGreaterThan(1 - asked);
			spy.mockRestore();
			expect(error?.code).toBe(code);
			expect(error?.suggestion).toBeTruthy();
			expect(JSON.stringify(error)).not.toMatch(/Stationer|locked/);
			expect(app.asked).toHaveLength(asked);
			await kernel.dispose();
			await replaysTheSame(made);
		}
	);

	it('says that nothing is known where the answer was lost, and shows it once the app lists again', async () => {
		const made = await withCard();
		const { app, kernel, run } = made;
		app.silent = true;
		expect((await run('document-trash')).error).toMatchObject({
			code: 'DOCUMENT_OUTCOME_UNKNOWN',
			message: 'Stationer did not say whether it removed the document',
		});
		expect((await listed(made))[0]).toMatchObject({ status: 'active' });
		app.silent = false;
		await sync(made);
		expect((await listed(made))[0]?.source?.goneAt).toBe(START);
		await kernel.dispose();
		expect(await differs(made)).toEqual([]);
	});

	it('asks the app once where two windows remove it at the same moment', async () => {
		// Two windows of one browser share its locks.
		const tails = new Map<string, Promise<unknown>>();
		vi.stubGlobal('navigator', {
			locks: {
				request: (name: string, ...rest: unknown[]) => {
					const work = rest.at(-1) as (lock: object) => Promise<unknown>;
					const next = (tails.get(name) ?? Promise.resolve()).then(() => work({ name }));
					tails.set(
						name,
						next.catch(() => undefined)
					);
					return next;
				},
			},
		});
		try {
			const made = await withCard();
			const second = await window2(made);
			const input = { document: made.document };
			const both = await Promise.all([
				made.run('document-trash'),
				second.kernel.call<DocumentRecordV1>('document-trash', input, { scope: made.scope }),
			]);
			expect(both.map(({ data }) => data?.status)).toEqual(['trashed', 'trashed']);
			expect(made.app.asked).toHaveLength(1);
			await second.kernel.dispose();
			await made.kernel.dispose();
		} finally {
			vi.unstubAllGlobals();
			countPages();
		}
	});
});

describe('D271, #6172: which of an app’s commands is the one its type names', () => {
	const connected = typeWith() as unknown as ConnectedDocumentType;
	type Owner = { tool: string; sends?: true };
	let mount: Partial<ManifestV6['mount']> | undefined;
	/** The commands an app has, in this order, all of them open and changing something. */
	const found = (...tools: Array<Owner | string>) => {
		const held = tools.map((each) => (typeof each === 'string' ? { tool: each } : each));
		const nameOf = ({ tool }: Owner) => `work-${tool}`;
		const apps = {
			owners: new Map(held.map((each) => [nameOf(each), { instance: 'work', ...each }])),
			commands: held.map((each) => ({ name: nameOf(each), mutation: true, expose: {} })),
			mountedManifest: () => ({ ...manifest(typeWith()), ...(mount && { mount }) }),
			summaries: () => [{ instance: 'work', title: 'Stationer', state: 'ready' }],
		} as unknown as AppsRuntime;
		const command = writeCommandOf(apps, { instance: 'work', connected }, 'create', 'person');
		return 'code' in command ? command.message : command.name;
	};

	it('is the one of that very name, wherever another is spelled like it', () => {
		expect(found('Card_Make', 'card-make')).toBe('work-card-make');
		expect(found('card-make', 'Card_Make')).toBe('work-card-make');
	});

	it('is one that reads the same only where there is none, and never one the manifest names', () => {
		expect(found('Card_Make')).toBe('work-Card_Make');
		expect(found('card-rename')).toMatch(/has no command `card-make`/);
		mount = { tools: [{ tool: 'Card_Make' }, { tool: 'card-make' }] };
		expect(found('Card_Make')).toMatch(/has no command `card-make`/);
		mount = undefined;
	});

	it('is not run where it sends something out, though its app is not trusted', () => {
		expect(found({ tool: 'card-make', sends: true })).toMatch(/sends something out/);
		expect(found({ tool: 'card-make', sends: true }, 'Card_Make')).toMatch(/sends something out/);
	});
});

describe('D271: an app that is turned off between Loam’s own checks and the call to it', () => {
	it('is answered for by a mark that names nobody, so a replay says the same', async () => {
		const project = { id: 'prj_atlas', status: 'active' };
		const { run } = connectedMake(
			{
				check: {
					types: () => ({ types: new Map(), conflicts: new Map() }),
					allows: async () => true,
					project: async () => project,
				},
				scope: { project: () => project, allows: () => true },
			} as never,
			DOCUMENT_KIT
		);
		const { error, metadata } = await run('document-create', { type: 'cards' }, {
			scope: { workspace: 'personal', project: project.id },
		} as never);
		expect(error?.code).toBe('DOCUMENT_TYPE_UNAVAILABLE');
		expect(metadata).toEqual({ 'dev.loam/kept-by': '' });
	});
});

describe('D272: an app that Loam has make its documents', () => {
	const shown = async (kernel: LoamKernel) => {
		const { data } = await kernel.call<{ apps: object[] }>('app-list');
		return data?.apps[0];
	};
	/** Each app's place in the rail, beside New's lines in the project, for one that Loam may leave out of it. */
	const stands = async ({ kernel, scope }: Pick<Started, 'kernel' | 'scope'>) => {
		const { data } = await kernel.call<{ apps: Array<{ instance: string; rail: boolean }> }>(
			'app-list'
		);
		const made = await kernel.call<{ items: NewItemV1[] }>('new-list', {}, { scope });
		return {
			rail: Object.fromEntries(data?.apps.map(({ instance, rail }) => [instance, rail]) ?? []),
			lines: made.data?.items.length,
		};
	};
	const TWIN = { instance: 'zeta', prefix: 'zeta', route: 'mounts/zeta/mcp' };
	const search = async (kernel: LoamKernel, input: object, context: object = {}) => {
		const { data, error } = await kernel.call<{ items: PaletteItem[] }>(
			'palette-search',
			input,
			context
		);
		expect(error).toBeUndefined();
		return data?.items ?? [];
	};
	const apps = (kernel: LoamKernel, query = 'stationer', context: object = {}) =>
		search(kernel, { query, kind: 'app' }, context);

	it('is found the same by a search for apps and by one for anything, and names no app twice', async () => {
		const commands = { 'work-card-make': { expose: { palette: true } } };
		const { kernel } = await started({ twin: TWIN, entry: { commands } });
		const only = await apps(kernel);
		expect(only.map(({ name }) => name)).toEqual(['work', 'zeta']);
		const all = await search(kernel, { query: 'stationer' });
		expect(all.filter(({ kind }) => kind === 'app')).toEqual(only);
		for (const row of only) expect(row).not.toHaveProperty('app');
		// A command still names its app.
		const found = await search(kernel, { query: 'work-card-make' });
		expect(found).toContainEqual(
			expect.objectContaining({ name: 'work-card-make', app: 'Stationer (work)' })
		);
	});

	it('has no place in the rail, unless its manifest asks for one or Loam makes none', async () => {
		const { kernel } = await started();
		expect(await shown(kernel)).toMatchObject({ state: 'ready', rail: false });
		const asks = await started({ surfaces: { rail: { label: 'Stationer' } } });
		expect(await shown(asks.kernel)).toMatchObject({ rail: true });
		const lists = await started({
			type: typeWith({
				create: undefined,
				rename: undefined,
				remove: undefined,
				restore: undefined,
			}),
		});
		expect(await shown(lists.kernel)).toMatchObject({ rail: true });
	});

	it('is there for a second instance, whose type the first one has, until that one is turned off', async () => {
		const made = await started({ twin: TWIN });
		const { kernel } = made;
		expect(await stands(made)).toEqual({ rail: { work: false, zeta: true }, lines: 2 });
		const enable = async (enabled: boolean) =>
			expect(
				(await kernel.call('workspace-app-set', { instance: 'work', enabled })).error
			).toBeUndefined();
		// The line in New is the other's then.
		await enable(false);
		expect(await stands(made)).toMatchObject({ rail: { zeta: false }, lines: 2 });
		await enable(true);
		expect(await stands(made)).toEqual({ rail: { work: false, zeta: true }, lines: 2 });
	});

	it('is there for the instance that comes later in the order, whichever is written first', async () => {
		const made = await started({ entry: { order: 9 }, twin: { ...TWIN, order: 1 } });
		expect(await stands(made)).toEqual({ rail: { zeta: false, work: true }, lines: 2 });
	});

	it.each([
		['deletes something', { is: { 'card-make': { destructive: true } } }, {}],
		[
			'is not offered to people here',
			{},
			{ commands: { 'work-card-make': { expose: { palette: false } } } },
		],
		['is one that it does not have', { lacks: ['card-make'] }, {}],
	])('comes back there once it has connected and what makes them %s', async (_why, has, entry) => {
		const app = Object.assign(new Stationer(), has);
		const options = { entry };
		// Until then New has a line, which says that it is not connected.
		const before = await boot(app, options);
		const { data } = await before.kernel.call<{ id: string }>('project-create', { name: 'Atlas' });
		const scope = { workspace: 'personal', project: data?.id as string };
		await vi.waitFor(async () =>
			expect(await stands({ ...before, scope })).toEqual({ rail: { work: false }, lines: 2 })
		);
		const made = await started(options, app);
		expect(await stands(made)).toEqual({ rail: { work: true }, lines: 0 });
		// It does not go again while the app is away.
		app.up = false;
		await made.kernel.call('app-instance-refresh', { instance: 'work' });
		expect(await shown(made.kernel)).toMatchObject({ state: 'failed' });
		expect((await stands(made)).rail).toEqual({ work: true });
	});

	it('stays away while one of its types is still made in New', async () => {
		const app = new Stationer();
		const made = await started({}, app);
		app.up = false;
		await made.kernel.call('app-instance-refresh', { instance: 'work' });
		expect(await stands(made)).toEqual({ rail: { work: false }, lines: 2 });
	});

	it('is back there while Loam refuses it, since New cannot say so', async () => {
		const { kernel } = await boot(new Stationer(), { entry: { audience: undefined } });
		await kernel.startInstances();
		expect(await shown(kernel)).toMatchObject({ state: 'refused', rail: true });
		expect(await apps(kernel)).toMatchObject([
			{ kind: 'app', name: 'work', title: 'Open Stationer', description: 'Not loaded' },
		]);
	});

	it('is found by its name, above its own commands, and by its kind alone', async () => {
		const { kernel } = await started({ entry: { instance: 'stationer', prefix: 'stationer' } });
		const [first, second] = await search(kernel, { query: 'stationer' });
		expect(second).toMatchObject({ name: 'stationer-card-list', app: 'Stationer' });
		expect(first).toMatchObject({
			kind: 'app',
			name: 'stationer',
			title: 'Open Stationer',
			description: 'Its own page',
		});
		expect(await apps(kernel, 'open')).toHaveLength(1);
		// By its instance's own name too, where that is another.
		const work = await started();
		expect(await apps(work.kernel, 'work')).toMatchObject([
			{ name: 'work', title: 'Open Stationer' },
		]);
		for (const kind of ['command', 'document', 'setting'])
			for (const item of await search(kernel, { query: 'stationer', kind }))
				expect(item.kind).not.toBe('app');
		// Nothing was looked for, so nothing is offered.
		expect(await apps(kernel, ' ')).toEqual([]);
		// It is the page that shows, so there is nothing to open.
		expect((await kernel.call('app-open', { instance: 'stationer' })).error).toBeUndefined();
		expect(await apps(kernel)).toEqual([]);
	});

	it('leaves out its row alone where who may enter the project cannot be read', async () => {
		const store = new MemoryAdapter();
		const { kernel, scope } = await started({ store });
		expect(await apps(kernel, 'stationer', { scope })).toHaveLength(1);
		const get = store.get.bind(store);
		const spy = vi.spyOn(store, 'get').mockImplementation(async (from, id) => {
			if (from === 'project') throw new Error('The store is gone');
			return get(from, id);
		});
		expect(await apps(kernel, 'stationer', { scope })).toEqual([]);
		const found = await search(kernel, { query: 'project' }, { scope });
		expect(found.map(({ name }) => name)).toContain('project-create');
		expect(spy).toHaveBeenCalledWith('project', scope.project);
	});

	it('says there that it is not connected, from the start or once Loam has asked it something', async () => {
		const app = new Stationer();
		const made = await started({}, app);
		app.up = false;
		await sync(made);
		expect(await shown(made.kernel)).toMatchObject({ state: 'ready' });
		expect(await apps(made.kernel, 'stationer', { scope: made.scope })).toMatchObject([
			{ description: 'Not connected' },
		]);
		const late = await boot(app);
		await late.kernel.startInstances();
		expect(await shown(late.kernel)).toMatchObject({ state: 'failed', rail: false });
		expect(await apps(late.kernel)).toMatchObject([{ description: 'Not connected' }]);
	});

	it('says there what to do where it does not open, and nothing of a project one may not enter', async () => {
		const { kernel } = await started({ entry: { projects: ['atlas'] } });
		const choose = [
			{ name: 'work', description: 'Choose a project to open Stationer', disabled: true },
		];
		const { data: made } = await kernel.call<{ id: string }>('project-create', { name: 'Beacon' });
		const at = (project?: string) => ({ scope: { workspace: 'personal', project } });
		expect(await apps(kernel, 'stationer', at())).toMatchObject(choose);
		expect(await apps(kernel, 'stationer', at(made?.id))).toMatchObject([
			{ description: 'Stationer is not available in Beacon', disabled: true },
		]);
		const { data } = await kernel.call<{ projects: Array<{ id: string; slug: string }> }>(
			'project-list'
		);
		const atlas = data?.projects.find(({ slug }) => slug === 'atlas')?.id;
		const [open] = await apps(kernel, 'stationer', at(atlas));
		expect(open).toMatchObject({ description: 'Its own page' });
		expect(open).not.toHaveProperty('disabled');
		await otherSignsIn(kernel);
		const closed = await kernel.call('project-update', {
			project: atlas,
			access: { mode: 'restricted', members: ['mock-user-other@example.com'] },
		});
		expect(closed.error).toBeUndefined();
		expect(await apps(kernel, 'stationer', at(atlas))).toMatchObject([
			{ description: 'Its own page' },
		]);
		const mine = { method: 'credentials', email: 'me@example.com', password: 'pw' };
		expect((await kernel.call('auth-sign-in', mine)).error).toBeUndefined();
		expect(await apps(kernel, 'stationer', at(atlas))).toMatchObject(choose);
		// Turned off, it opens nowhere.
		const off = await started();
		expect(
			(await off.kernel.call('workspace-app-set', { instance: 'work', enabled: false })).error
		).toBeUndefined();
		expect(await apps(off.kernel)).toEqual([]);
	});
});

describe('D271: a server that reaches no app', () => {
	it('refuses an outside agent, and says where it can be done', async () => {
		const app = new Stationer();
		const packages = { [PACKAGE]: { manifest: manifest(typeWith()) } };
		const parts = await createKernelParts({
			store: new MemoryAdapter(),
			storeKind: 'memory',
			journal: new MemoryJournalSink(),
			auth: new MockAuthAdapter(),
			environment: createFixedEnvironment(),
			host: 'test',
			deployment: deployment({ trusted: true }),
			ports: { ...createFixturePorts(packages), mountTransport: async () => app.open() },
			identity: { mode: 'provider', organization: 'acme', path: 'api/auth', methods: ['password'] },
			gate: 'principal',
		} as unknown as KernelPartsOptions);
		const member = { person: 'usr_owner', role: 'owner' as const, digest: 'd' };
		const owner = parts.admitPrincipal?.({
			...member,
			actor: { kind: 'human', id: 'usr_owner', label: 'Owner' },
		});
		const id = 'agt_0123456789abcdefghij';
		const agent = parts.admitPrincipal?.({
			...member,
			actor: { kind: 'agent', id, onBehalfOf: 'usr_owner' },
			agent: {
				id,
				workspace: 'personal',
				kind: 'connected',
				name: 'Sketcher',
				sponsor: 'usr_owner',
				installedBy: 'usr_owner',
				access: { workspace: true, projects: 'sponsor' },
				status: 'active',
				createdAt: 0,
				updatedAt: 0,
				updatedBy: 'usr_owner',
			},
		});
		if (!owner || !agent || !parts.callAs || !parts.registries.mcp) throw new Error('No server');
		const project = await parts.callAs(
			owner,
			'project-create',
			{ name: 'Atlas' },
			{ workspace: 'personal' }
		);
		const { id: atlas } = project.data as { id: string };
		const refused = await parts.registries.mcp.execute(
			'document-create',
			{ type: 'cards', project: atlas },
			{ traceId: 'mcp-1', scope: { workspace: 'personal' }, principal: agent } as never
		);
		expect(refused.error).toMatchObject({
			code: 'DOCUMENT_COMMAND_UNAVAILABLE',
			message: "Only Loam in a person's browser reaches Stationer, and this server does not",
			suggestion: 'Open Loam and do it there, or use Stationer itself',
		});
		expect(app.asked).toEqual([]);
		// Nobody is asked about what could not be done.
		const questions = await parts.callAs(
			owner,
			'notification-list',
			{ kind: 'confirmation' },
			{ workspace: 'personal' }
		);
		expect(questions.data).toMatchObject({ notifications: [] });
		await parts.kernel.dispose();
	});
});
