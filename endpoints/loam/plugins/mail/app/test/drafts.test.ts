/**
 * V8, Drafts (the app's amendment, section 4; job 2; step F7i): the open drafts and the discarded ones with when each
 * goes, a draft shown whole with each recipient's basis and `new` marked (A-T7, A6), a new message from the account
 * the person picks when there is more than one and answering nothing, a save by the revision read, a change made
 * elsewhere, discard and restore, and the routes `drafts` and `draft/<id>`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { basisWords, DraftsView, REPLY_TO_WORDS, recipientLinesOf } from '../src/drafts.js';
import { openRoute } from '../src/opening.js';
import { pathOf, routeOf } from '../src/routes.js';
import { draftData } from './draft-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

const accounts = (...list: Array<[number, string]>) =>
	ok({ accounts: list.map(([account, address]) => ({ account, address })) });

describe('V8: routes', () => {
	it('names drafts and draft/<id>, and a reload at draft/<id> opens that draft from the engine', async () => {
		expect(routeOf('drafts')).toEqual({ view: 'drafts' });
		expect(routeOf('draft/7')).toEqual({ view: 'draft', draft: 7 });
		for (const path of ['drafts', 'draft/7']) expect(pathOf(routeOf(path))).toBe(path);
		for (const other of ['draft/', 'draft/x', 'drafts/1'])
			expect(routeOf(other)).toEqual({ view: 'inbox' });
		const { client, named } = scripted({ 'mail-draft-show': [ok(draftData(7, 3))] });
		const drafts = new DraftsView(client);
		await openRoute(routeOf('draft/7'), { thread: async () => {}, search: () => {}, drafts });
		expect(named('mail-draft-show')[0]?.input).toEqual({ draft: 7 });
		expect(drafts.mode).toBe('draft');
		expect(drafts.draft?.revision).toBe(3);
	});
});

describe('V8: the lists', () => {
	it('lists the open drafts and the discarded ones, each discarded with when it goes', async () => {
		const { client, named } = scripted({
			'mail-draft-list': [
				(input) =>
					input.discarded
						? ok({
								drafts: [draftData(2, 4, { state: 'discarded', subject: 'Old' })],
								nextCursor: null,
							})
						: ok({ drafts: [draftData(1, 1, { subject: 'Plans' })], nextCursor: '9.1' }),
			],
		});
		const drafts = new DraftsView(client);
		await drafts.openList();
		expect(named('mail-draft-list').map((call) => call.input)).toEqual([
			{ limit: 50 },
			{ limit: 50, discarded: true },
		]);
		expect(drafts.drafts.map((row) => [row.draft, row.subject, row.to, row.discarded])).toEqual([
			[1, 'Plans', 'ada@example.com', false],
		]);
		expect(drafts.discarded[0]?.discarded).toBe(true);
		expect(drafts.discarded[0]?.about).toMatch(
			/^From me@example\.com · A new message · Discarded; it goes /
		);
		expect(drafts.draftsMore).toBe(true);
		await drafts.more(false);
		expect(named('mail-draft-list').at(-1)?.input).toEqual({ limit: 50, cursor: '9.1' });
	});

	it('discards from the list, says when it goes, and reads the list again; restore brings it back', async () => {
		const { client, named } = scripted({
			'mail-draft-list': [ok({ drafts: [draftData(1, 1)], nextCursor: null })],
			'mail-draft-discard': [ok(draftData(1, 2, { state: 'discarded' }))],
			'mail-draft-restore': [ok(draftData(1, 3))],
		});
		const drafts = new DraftsView(client);
		await drafts.openList();
		await drafts.discard(1);
		expect(named('mail-draft-discard')[0]?.input).toEqual({ draft: 1 });
		expect(drafts.outcome).toMatch(/^Discarded\. It goes .+; Restore brings it back until then$/);
		expect(named('mail-draft-list')).toHaveLength(4);
		await drafts.restore(1);
		expect(named('mail-draft-restore')[0]?.input).toEqual({ draft: 1 });
		expect(drafts.outcome).toBe('Restored: it is open again at a new revision');
		expect(drafts.acting).toBe(false);
	});
});

describe('V8: a draft', () => {
	it("A-T7: shows each recipient's basis in the app's words, with a new address marked", async () => {
		const { client } = scripted({
			'mail-draft-show': [
				ok(
					draftData(5, 2, {
						to: ['kai@example.net', 'friend@example.org'],
						cc: ['me@example.com'],
						bases: ['new', 'written-to', 'own'],
					})
				),
			],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		expect(drafts.recipients).toEqual([
			{
				field: 'To',
				address: 'kai@example.net',
				basis: 'New: you have never written to them',
				isNew: true,
			},
			{
				field: 'To',
				address: 'friend@example.org',
				basis: 'You have written to them',
				isNew: false,
			},
			{ field: 'Cc', address: 'me@example.com', basis: 'Your own address', isNew: false },
		]);
		expect(basisWords('thread')).toBe('In the thread it answers');
		expect(drafts.to).toBe('kai@example.net, friend@example.org');
		expect(drafts.cc).toBe('me@example.com');
		expect(drafts.editable).toBe(true);
	});

	it('shows a recipient from mail as text, its invisible characters escaped', () => {
		const lines = recipientLinesOf(draftData(1, 1, { to: ['a‮b@example.com'], bases: ['new'] }));
		expect(lines[0]?.address).toBe('a[U+202E]b@example.com');
	});

	it('saves by the revision read, all three lists of recipients together', async () => {
		const { client, named } = scripted({
			'mail-draft-show': [ok(draftData(5, 2))],
			'mail-draft-update': [ok(draftData(5, 3, { to: ['ada@example.com', 'bea@example.org'] }))],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		drafts.edit('to', 'ada@example.com; bea@example.org');
		expect(drafts.saved).toBe(false);
		expect(await drafts.save()).toBe(true);
		expect(named('mail-draft-update')[0]?.input).toEqual({
			draft: 5,
			revision: 2,
			to: ['ada@example.com', 'bea@example.org'],
			cc: [],
			bcc: [],
			subject: 'Hello',
			body: 'A first note.',
		});
		expect(drafts.draft?.revision).toBe(3);
		expect(drafts.outcome).toBe('Draft saved');
	});

	it('a draft changed elsewhere keeps what the person typed and takes the new revision for a second Save', async () => {
		const { client, named } = scripted({
			'mail-draft-show': [ok(draftData(5, 2)), ok(draftData(5, 4, { body: 'Theirs' }))],
			'mail-draft-update': [
				failed('DRAFT_CHANGED', 'changed'),
				ok(draftData(5, 5, { body: 'Mine' })),
			],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		drafts.edit('body', 'Mine');
		expect(await drafts.save()).toBe(false);
		expect(drafts.body).toBe('Mine');
		expect(drafts.draft?.revision).toBe(4);
		expect(drafts.notice?.text).toBe(
			'The draft was changed elsewhere. Save again to replace that change with what you see here'
		);
		expect(await drafts.save()).toBe(true);
		expect(named('mail-draft-update')[1]?.input.revision).toBe(4);
	});

	it('a draft not open is shown read-only, said as it stands, and offers nothing to send', async () => {
		for (const [state, words] of [
			['sent', 'This draft was sent'],
			[
				'unknown',
				/^Whether it went is not known\. Check your sent mail, then settle it on the Inbox page/,
			],
			['discarded', /^Discarded\. It goes .+; restore it to change or send it$/],
		] as const) {
			const { client, named } = scripted({ 'mail-draft-show': [ok(draftData(5, 2, { state }))] });
			const drafts = new DraftsView(client);
			await drafts.openDraft(5);
			expect(drafts.editable, state).toBe(false);
			expect(drafts.outcome, state).toMatch(words);
			await drafts.send();
			expect(named('mail-draft-send'), state).toEqual([]);
		}
	});

	it("a draft that is gone says so in the person's words", async () => {
		const { client } = scripted({ 'mail-draft-show': [failed('DRAFT_NOT_FOUND', 'no draft')] });
		const drafts = new DraftsView(client);
		await drafts.openDraft(99);
		expect(drafts.notice?.text).toBe('This draft is no longer here');
		expect(drafts.notice?.offer).toBe('back');
	});
});

describe('V8: a new message', () => {
	it('asks for the account when there is more than one, answers nothing, and names the new draft once saved', async () => {
		const created: number[] = [];
		const { client, named } = scripted({
			'mail-account-list': [accounts([1, 'me@example.com'], [2, 'work@example.org'])],
			'mail-draft-create': [
				ok(draftData(8, 1, { account: 2, from: 'work@example.org', bases: ['new'] })),
			],
		});
		const drafts = new DraftsView(
			client,
			() => {},
			(draft) => created.push(draft)
		);
		await drafts.compose();
		expect(drafts.mode).toBe('new');
		expect(drafts.account).toBeNull();
		drafts.edit('to', 'kai@example.net');
		drafts.edit('subject', 'Hello');
		expect(await drafts.save()).toBe(false);
		expect(drafts.notice?.text).toBe('Choose the account to send it from');
		expect(named('mail-draft-create')).toEqual([]);
		drafts.chooseAccount(2);
		expect(await drafts.save()).toBe(true);
		const input = named('mail-draft-create')[0]?.input ?? {};
		expect(input).toEqual({
			account: 2,
			to: ['kai@example.net'],
			cc: [],
			bcc: [],
			subject: 'Hello',
			body: '',
		});
		expect('answers' in input).toBe(false);
		expect(created).toEqual([8]);
		expect(drafts.mode).toBe('draft');
		expect(drafts.recipients[0]?.isNew).toBe(true);
	});

	it('with one account it goes from that account, and with none it says to add one at the terminal', async () => {
		const one = scripted({ 'mail-account-list': [accounts([3, 'me@example.com'])] });
		const drafts = new DraftsView(one.client);
		await drafts.compose();
		expect(drafts.account).toBe(3);
		const none = scripted({ 'mail-account-list': [accounts()] });
		const empty = new DraftsView(none.client);
		await empty.compose();
		expect(empty.notice?.text).toBe('No account to send from: add one at the terminal');
	});
});

describe('V8: retry and a reply draft (F7i review)', () => {
	it('Retry in a new message keeps what was typed and reads only the accounts again', async () => {
		const { client, named } = scripted({
			'mail-account-list': [
				failed('PROVIDER_UNAVAILABLE', 'down'),
				accounts([1, 'me@example.com'], [2, 'work@example.org']),
			],
		});
		const drafts = new DraftsView(client);
		await drafts.compose();
		expect(drafts.notice?.offer).toBe('retry');
		drafts.edit('to', 'kai@example.net');
		drafts.edit('body', 'Kept');
		await drafts.retry();
		expect(named('mail-account-list')).toHaveLength(2);
		expect(drafts.mode).toBe('new');
		expect([drafts.to, drafts.body]).toEqual(['kai@example.net', 'Kept']);
		expect(drafts.accounts).toHaveLength(2);
		expect(drafts.notice).toBeNull();
	});

	it('Retry after a failed save keeps the typing and leaves Save to try again', async () => {
		const { client, named } = scripted({
			'mail-draft-show': [ok(draftData(5, 2))],
			'mail-draft-update': [
				failed('PROVIDER_UNAVAILABLE', 'down'),
				ok(draftData(5, 3, { body: 'Mine' })),
			],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(5);
		drafts.edit('body', 'Mine');
		expect(await drafts.save()).toBe(false);
		await drafts.retry(5);
		expect(named('mail-draft-show')).toHaveLength(1);
		expect(drafts.body).toBe('Mine');
		expect(drafts.saved).toBe(false);
		expect(drafts.outcome).toBe('What you typed is kept: press Save to try again');
		expect(await drafts.save()).toBe(true);
		expect(named('mail-draft-update')[1]?.input.body).toBe('Mine');
	});

	it('a reply draft shows that its answered message asks for replies elsewhere', async () => {
		const reply = { ...draftData(6, 1, { answers: 40 }), replyToDiffers: true };
		const { client } = scripted({
			'mail-draft-show': [ok(reply), ok(draftData(7, 1, { answers: 41 }))],
		});
		const drafts = new DraftsView(client);
		await drafts.openDraft(6);
		expect(drafts.replyTo).toBe(REPLY_TO_WORDS);
		await drafts.openDraft(7);
		expect(drafts.replyTo).toBe('');
		// Shown beside the saved recipients, as a warning.
		const writing = readFileSync(
			fileURLToPath(new URL('../src/views-writing.ts', import.meta.url)),
			'utf8'
		);
		expect(writing).toContain('<p class="warning">${(x) => x.draftReplyTo}</p>');
	});
});
