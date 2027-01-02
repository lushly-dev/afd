/**
 * V9, Reply sets (the app's amendment, section 4; job 9; step F7k): the list by cursor (E1), a set shown whole with its
 * questions, shared text and every reply's recipient, `differs`, author and inputs as content or as the engine's facts
 * (section 6, A-T2), answers and an edited reply saved by the revision read, `REPLYSET_CHANGED` keeping what was typed,
 * a set started from a story or chosen messages without questions, and the routes.
 */

import { describe, expect, it } from 'vitest';
import { ReplySetsView, replySetRowOf, writerWords } from '../src/replysets.js';
import { pathOf, routeOf } from '../src/routes.js';
import { undated, undatedAll } from './replyset-dates.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { failed, ok, scripted } from './scripted.js';

const listed = (id: number, extra: Record<string, unknown> = {}) => ({
	id,
	revision: 3,
	state: 'open',
	account: 1,
	story: null,
	totalReplies: 2,
	readyReplies: 0,
	sentReplies: 0,
	createdAt: 1_764_800_000_000,
	updatedAt: 1_764_800_000_000,
	...extra,
});

describe('V9: routes', () => {
	it('names the list and a set, and a reload reopens each', () => {
		expect(routeOf('replysets')).toEqual({ view: 'replysets' });
		expect(routeOf('replyset/12')).toEqual({ view: 'replyset', replyset: 12 });
		expect(pathOf({ view: 'replyset', replyset: 12 })).toBe('replyset/12');
		expect(pathOf({ view: 'replysets' })).toBe('replysets');
		expect(routeOf('replyset/x')).toEqual({ view: 'inbox' });
	});
});

describe('V9: the list (E1)', () => {
	it('reads newest first a page at a time, by the cursor the engine gave', async () => {
		const { client, named } = scripted({
			'mail-replyset-list': [
				ok({
					replysets: [listed(2), listed(1, { story: 4, state: 'partial', sentReplies: 1 })],
					nextCursor: '17.1',
				}),
				ok({ replysets: [listed(0)], nextCursor: null }),
			],
		});
		const view = new ReplySetsView(client);
		await view.openList();
		expect(view.rows.map((row) => row.title)).toEqual(['Reply set 2', 'Reply set 1']);
		expect(undated(view.rows[1]?.about)).toMatch(
			/^Partly sent: the rest can be sent later · 1 sent · 0 of 2 written · From story 4 · Account 1 · Made /
		);
		expect(view.more).toBe(true);
		await view.next();
		expect(named('mail-replyset-list').map((call) => call.input)).toEqual([
			{ limit: 50 },
			{ limit: 50, cursor: '17.1' },
		]);
		expect(view.rows).toHaveLength(3);
		expect(view.more).toBe(false);
	});

	it('drops the old cursor when reopening fails and retries from the first page', async () => {
		const { client, named } = scripted({
			'mail-replyset-list': [
				ok({ replysets: [listed(2)], nextCursor: '17.1' }),
				failed('MOUNT_UNREACHABLE'),
				ok({ replysets: [listed(3)], nextCursor: null }),
			],
		});
		const view = new ReplySetsView(client);
		await view.openList();
		expect(view.more).toBe(true);
		await view.openList();
		expect(view.rows).toEqual([]);
		expect(view.more).toBe(false);
		expect(view.notice?.offer).toBe('retry');
		await view.next();
		expect(named('mail-replyset-list')).toHaveLength(2);
		await view.retry();
		expect(named('mail-replyset-list')[2]?.input).toEqual({ limit: 50 });
		expect(view.rows.map((row) => row.title)).toEqual(['Reply set 3']);
	});

	it('a refused read is said in the app words, never the engine suggestion', async () => {
		const { client } = scripted({
			'mail-replyset-list': [
				failed('MOUNT_UNREACHABLE', 'gone', { suggestion: 'Run mail-replyset-list again.' }),
			],
		});
		const view = new ReplySetsView(client);
		await view.openList();
		expect(undated(view.notice?.text)).toBe('Loam didn’t get a usable answer from Mail. Try again');
		expect(view.notice?.offer).toBe('retry');
	});

	it('a row holds no content: its words are the engine facts', () => {
		expect(replySetRowOf(listed(3), 'read started at 10:42').about).not.toMatch(/@/);
	});
});

describe('V9: a set shown whole (section 6, A-T2)', () => {
	const hostile = replysetData(
		1,
		4,
		[
			{
				reply: 1,
				text: '<script>alert(1)</script>\nSecond line',
				differs: true,
				address: 'ada@example.com',
				name: 'Ada‮gnp.exe',
				subject: 'Re: ​Thursday',
				author: { kind: 'agent', token: 'tok_1', name: 'Copilot' },
			},
			{ reply: 2, text: null, address: 'bea@example.com' },
		],
		{
			sharedText: 'Thursday works.',
			questions: [
				{
					id: 9,
					revision: 2,
					individual: false,
					messages: [101, 102],
					replies: [1, 2],
					question: 'Is Thursday <b>fine</b>?',
					answer: 'Yes',
					answeredBy: { kind: 'human', token: null, name: null },
				},
			],
		}
	);

	it('shows each reply with its recipient, text, differs, author and inputs; content as text, escapes made visible', async () => {
		const { client } = scripted({ 'mail-replyset-show': [ok(hostile)] });
		const view = new ReplySetsView(client);
		await view.openSet(1);
		const [first, second] = view.replies;
		expect(first?.recipient).toBe('Ada[U+202E]gnp.exe <ada@example.com>');
		expect(first?.subject).toBe('Re: [U+200B]Thursday');
		expect(first?.text).toBe('<script>alert(1)</script>\nSecond line');
		expect(undatedAll(first?.facts ?? [])).toEqual([
			'Not sent',
			'Differs from your shared text',
			'Last edited by Copilot (token tok_1)',
			'Written from message 101',
		]);
		expect(undatedAll(second?.facts.slice(0, 2) ?? [])).toEqual(['Not sent', 'No text yet']);
		expect(second?.written).toBe(false);
		expect(view.questions).toEqual([
			{
				question: 9,
				text: 'Is Thursday <b>fine</b>?',
				answer: 'Yes',
				about: 'Question 9 · Asked by 2 people · Answered by you',
				changed: false,
			},
		]);
		expect(view.shared).toBe('Thursday works.');
		expect(undatedAll(view.about)).toEqual([
			'1 of 2 written · 0 sent · 1 differ from your shared answer',
			'Sent from me@example.com',
			'From chosen messages',
			'Made by Loam (token tok_loam), at revision 4',
		]);
		expect(view.batch?.ceiling).toEqual({
			head: 11,
			perItem: 12,
			perDone: 1,
			entries: '/replyset/replies',
		});
		expect(view.batch?.items.map((item) => [item.id, item.choosable])).toEqual([
			[1, true],
			[2, false],
		]);
	});

	it('says when a reply was written before the answer it rests on changed', async () => {
		const data = replysetData(1, 4, written(1), {
			questions: [{ id: 9, revision: 3, replies: [1], question: 'Q', answer: 'A' }],
		});
		const [first] = data.replyset.replies;
		if (first) first.inputs.answers = [{ question: 9, revision: 2 }] as never;
		const { client } = scripted({ 'mail-replyset-show': [ok(data)] });
		const view = new ReplySetsView(client);
		await view.openSet(1);
		expect(view.replies[0]?.facts.at(-1)).toBe(
			'Written from message 101, the answer to question 9, since changed'
		);
	});

	it('words a writer by its kind and token, never as content markup', () => {
		expect(writerWords({ kind: 'human' })).toBe('you');
		expect(writerWords({ kind: 'agent', token: 'tok_2', name: null })).toBe('token tok_2');
		expect(writerWords(null)).toBe('no one yet');
	});

	it('a set that is gone says so, with the way back', async () => {
		const { client } = scripted({ 'mail-replyset-show': [failed('REPLYSET_NOT_FOUND')] });
		const view = new ReplySetsView(client);
		await view.openSet(99);
		expect(view.notice).toEqual({
			code: 'REPLYSET_NOT_FOUND',
			text: expect.stringMatching(
				/^Mail said at .+: This reply set is no longer here \(REPLYSET_NOT_FOUND\)$/
			),
			offer: 'back',
			at: expect.any(Number),
		});
	});
});

describe('V9: answers and edits, by the revision read', () => {
	const base = replysetData(1, 4, [{ reply: 1, text: null }, ...written(1, 2)], {
		questions: [{ id: 9, revision: 1, replies: [1, 2], question: 'Q', answer: null }],
	});

	it('saves the shared text and the answers in one change by the revision read', async () => {
		const { client, named } = scripted({
			'mail-replyset-show': [ok(base)],
			// Holding what the Save submitted, as Mail's answer does (F7k re-check 35, finding 231).
			'mail-replyset-update': [
				ok(
					replysetData(1, 5, written(2), {
						sharedText: 'Hi',
						questions: [{ id: 9, revision: 2, replies: [1, 2], question: 'Q', answer: 'Thursday' }],
					})
				),
			],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		view.typeShared('Hi');
		view.typeAnswer(9, 'Thursday');
		expect(view.unsaved).toBe(true);
		await view.saveSet();
		expect(named('mail-replyset-update').map((call) => call.input)).toEqual([
			{
				replyset: 1,
				revision: 4,
				createdAt: MADE,
				sharedText: 'Hi',
				answers: [{ question: 9, answer: 'Thursday' }],
			},
		]);
		expect(view.set?.revision).toBe(5);
		expect(view.unsaved).toBe(false);
		expect(undated(view.outcome)).toBe('Saved');
	});

	it('edits one reply, and its text goes with the next part send', async () => {
		const { client, named } = scripted({
			'mail-replyset-show': [ok(base)],
			// Holding what the Save submitted, as Mail's answer does (F7k re-check 35, finding 231).
			'mail-replyset-update': [
				ok(replysetData(1, 5, [{ reply: 1, text: 'Thursday works.' }, ...written(1, 2)])),
			],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		view.typeReply(1, 'Thursday works.');
		expect(view.replies[0]?.changed).toBe(true);
		await view.saveReply(1);
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			reply: 1,
			text: 'Thursday works.',
		});
		expect(view.replies[0]?.written).toBe(true);
	});

	for (const external of [false, true]) {
		it(`saves the other draft after leaving during Save (external edit: ${external})`, async () => {
			const first = { reply: 1, text: 'First' };
			const saved = ok(replysetData(1, 5, [first, ...written(1, 2)]));
			const current = external
				? ok(replysetData(1, 6, [first, { reply: 2, text: 'Elsewhere' }]))
				: saved;
			const both = ok(replysetData(1, 6, [first, { reply: 2, text: 'Second' }]));
			const { client, named } = scripted({
				'mail-replyset-show': [ok(base), current, external ? current : both],
				'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
				'mail-replyset-update': [
					saved,
					({ revision }) => (revision === (external ? 6 : 5) ? both : failed('REPLYSET_CHANGED')),
				],
			});
			const view = new ReplySetsView(client);
			await view.openSet(1);
			view.typeReply(1, 'First');
			view.typeReply(2, 'Second');
			const saving = view.saveReply(1);
			await view.openList();
			await saving;
			await view.openSet(1);
			expect(await view.saveReply(2)).toBe(!external);
			expect(named('mail-replyset-update')[1]?.input).toMatchObject({
				revision: 5,
				reply: 2,
				text: 'Second',
			});
			if (external) expect(view.notice?.code).toBe('REPLYSET_CHANGED');
			else expect(view.notice).toBeNull();
		});
	}

	it('REPLYSET_CHANGED keeps what was typed, takes the new revision, and a second Save replaces the change', async () => {
		const { client, named } = scripted({
			'mail-replyset-show': [
				ok(base),
				ok(replysetData(1, 6, [{ reply: 1, text: null }, ...written(1, 2)])),
			],
			'mail-replyset-update': [failed('REPLYSET_CHANGED'), ok(replysetData(1, 7, written(2)))],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		view.typeReply(1, 'Mine');
		await view.saveReply(1);
		expect(undated(view.notice?.text)).toBe(
			'Mail said that the set was changed elsewhere. Save again to replace that change with what you see here'
		);
		expect(view.replies[0]?.text).toBe('Mine');
		expect(view.set?.revision).toBe(6);
		await view.saveReply(1);
		expect(named('mail-replyset-update')[1]?.input).toMatchObject({ revision: 6, text: 'Mine' });
	});

	it('a sent reply cannot be edited', async () => {
		const { client } = scripted({
			'mail-replyset-show': [ok(replysetData(1, 4, [{ reply: 1, state: 'sent', text: 'Yes.' }]))],
		});
		const view = new ReplySetsView(client);
		await view.openSet(1);
		view.typeReply(1, 'Changed');
		expect(view.replies[0]?.editable).toBe(false);
		expect(view.unsaved).toBe(false);
	});
});

describe('V9: a set started from a story or chosen messages, without questions (3.1)', () => {
	it('from a story names the story alone; from messages names them and their account', async () => {
		const { client, named } = scripted({
			'mail-replyset-create': [ok(replysetData(8, 1, [{ reply: 1 }]))],
		});
		const view = new ReplySetsView(client);
		expect(await view.create({ story: 4 })).toEqual({ replyset: 8 });
		expect(await view.create({ messages: [7, 8], account: 1 })).toEqual({ replyset: 8 });
		expect(named('mail-replyset-create').map((call) => call.input)).toEqual([
			{ story: 4 },
			{ messages: [7, 8], account: 1 },
		]);
	});

	it('a refusal is said in the app words', async () => {
		const { client } = scripted({ 'mail-replyset-create': [failed('STORY_NOT_FOUND')] });
		const view = new ReplySetsView(client);
		expect(await view.create({ story: 4 })).toEqual({
			failure: {
				code: 'STORY_NOT_FOUND',
				text: expect.stringMatching(
					/^Mail said at .+: This story is no longer here \(STORY_NOT_FOUND\)$/
				),
				offer: 'back',
				at: expect.any(Number),
			},
		});
	});
});
