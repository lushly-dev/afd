/**
 * V5, Stories (the app's amendment, section 4; jobs 6 and 11; step F7g), and A-T10 (view state): the stories' cursor
 * is the one value the app keeps across sessions, under one key named for the instance, holding no content; a store
 * that throws or is empty resets "since you last looked" to now without an error; `reset: true` reads the list again
 * and follows on from `nextCursor`. A story opened shows its card, a proposed story's proposer and its members by
 * cursor; acting on all of it is one selection and one change per account (4.1); a member is unsubscribed from with
 * the held `mail-unsubscribe` after its preview (5.3); a proposed story is dismissed.
 */

import { describe, expect, it } from 'vitest';
import { Changes } from '../src/changes.js';
import {
	type CursorStorage,
	type CursorStore,
	STORIES_CURSOR_KEY,
	storedCursor,
} from '../src/cursor.js';
import type { Status } from '../src/lists.js';
import { StoriesView } from '../src/stories.js';
import { WaitingView } from '../src/waiting.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const UNSUB = 'U'.repeat(43);

const story = (id: number, extra: Record<string, unknown> = {}) => ({
	story: id,
	kind: 'stream',
	by: 'list',
	messages: 120,
	exceptions: 0,
	lastDate: 1_700_000_000_000,
	content: { trust: 'content', title: `List ${id}`, listId: `list${id}.example.com` },
	...extra,
});

const member = (message: number, account: number | null) => ({
	message,
	thread: message,
	account,
	date: 1,
	class: 'bulk',
	exception: message === 2,
	content: {
		trust: 'content',
		sender: { name: 'Lists', address: 'news@lists.example.com' },
		subject: `Issue ${message}`,
		snippet: '…',
	},
});

/** A store that remembers what was written, starting from `kept`. */
function memory(kept: string | null = null): CursorStore & { written: string[] } {
	const written: string[] = [];
	let value = kept;
	return {
		written,
		read: () => value,
		write(cursor) {
			written.push(cursor);
			value = cursor;
		},
	};
}

function world(answers: Record<string, Answer[]> = {}) {
	return scripted({
		'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: '7.10' })],
		'mail-story-list': [ok({ stories: [story(1), story(2)], nextCursor: '1.2' })],
		'mail-story-open': [
			ok({
				story: story(1),
				kindsShown: [
					{ kind: 'ab', messages: 118, content: { trust: 'content', subject: 'Weekly' } },
				],
				kindsCut: false,
				only: 'every',
				messages: [member(1, 1), member(2, 2)],
				nextCursor: '1.2',
			}),
		],
		...answers,
	});
}

describe('A-T10: the stories cursor', () => {
	it('keeps one key named for the instance, holding only the cursor, and reads none, a non-cursor or a throwing store as none without throwing', () => {
		const items = new Map<string, string>();
		const storage: CursorStorage = {
			getItem: (key) => items.get(key) ?? null,
			setItem: (key, value) => void items.set(key, value),
		};
		const store = storedCursor(() => storage);
		expect(STORIES_CURSOR_KEY).toBe('mailapp:mail:stories-cursor');
		expect(store.read()).toBeNull();
		store.write('12.345');
		expect([...items]).toEqual([['mailapp:mail:stories-cursor', '12.345']]);
		expect(store.read()).toBe('12.345');
		// Nothing but a cursor is ever written or taken back.
		store.write('<script>');
		expect(items.get(STORIES_CURSOR_KEY)).toBe('12.345');
		items.set(STORIES_CURSOR_KEY, 'Subject: hello');
		expect(store.read()).toBeNull();

		const throwing = storedCursor(() => {
			throw new Error('SecurityError: blocked');
		});
		expect(throwing.read()).toBeNull();
		expect(() => throwing.write('1.2')).not.toThrow();
		const refusing = storedCursor(() => ({
			getItem: () => {
				throw new Error('denied');
			},
			setItem: () => {
				throw new Error('quota');
			},
		}));
		expect(refusing.read()).toBeNull();
		expect(() => refusing.write('1.2')).not.toThrow();
		// No browser storage at all (as under Node): none.
		expect(storedCursor().read()).toBeNull();
	});

	it('an empty store starts from now: the changes are read with no cursor, nothing is marked, the cursor of now is kept, and no error is shown', async () => {
		const { client, named } = world();
		const store = memory();
		const view = new StoriesView(client, store);
		await view.openList();

		expect(named('mail-story-changes')[0]?.input).toEqual({});
		// The changes first, then the list, so nothing falls between (the engine's 8).
		expect(named('mail-story-list')).toHaveLength(1);
		expect(store.written).toEqual(['7.10']);
		expect(view.notice).toBeNull();
		expect(view.sinceNote).toBe(
			'Nothing is marked as changed yet: what changes from now on is marked'
		);
		expect(view.stories.map((row) => row.changed)).toEqual(['', '']);
	});

	it('a store that throws resets "since you last looked" to now without an error', async () => {
		const { client, named } = world();
		const view = new StoriesView(
			client,
			storedCursor(() => {
				throw new Error('blocked');
			})
		);
		await view.openList();
		expect(named('mail-story-changes')[0]?.input).toEqual({});
		expect(view.notice).toBeNull();
		expect(view.stories).toHaveLength(2);
	});

	it('a kept cursor marks what changed since, counts the stories gone, and keeps the new cursor', async () => {
		const { client, named } = world({
			'mail-story-changes': [
				ok({
					changes: [
						{ story: 2, state: 'current' },
						{ story: 9, state: 'gone' },
					],
					reset: false,
					more: true,
					nextCursor: '7.11',
				}),
				ok({
					changes: [{ story: 3, state: 'current' }],
					reset: false,
					more: false,
					nextCursor: '7.12',
				}),
			],
		});
		const store = memory('7.4');
		const view = new StoriesView(client, store);
		await view.openList();

		expect(named('mail-story-changes').map((call) => call.input)).toEqual([
			{ cursor: '7.4' },
			{ cursor: '7.11' },
		]);
		expect(view.stories.map((row) => [row.story, row.changed])).toEqual([
			[1, ''],
			[2, 'Changed since you last looked'],
		]);
		expect(view.gone).toBe(1);
		expect(view.sinceNote).toBe('');
		expect(store.written).toEqual(['7.12']);
	});

	it('a cursor the engine did not give is dropped, and the read starts from now without an error', async () => {
		const { client, named } = world({
			'mail-story-changes': [
				failed('INVALID_INPUT', '`cursor` is not one this command gave'),
				ok({ changes: [], reset: false, more: false, nextCursor: '8.1' }),
			],
		});
		const store = memory('99.99');
		const view = new StoriesView(client, store);
		await view.openList();
		expect(named('mail-story-changes').map((call) => call.input)).toEqual([
			{ cursor: '99.99' },
			{},
		]);
		expect(view.notice).toBeNull();
		expect(store.written).toEqual(['8.1']);
	});

	it('reset: true reads the list again and follows on from nextCursor', async () => {
		const { client, named } = world({
			'mail-story-changes': [
				ok({ changes: [], reset: false, more: false, nextCursor: '7.10' }),
				ok({ changes: [], reset: true, more: false, nextCursor: '31.0' }),
				ok({ changes: [], reset: false, more: false, nextCursor: '31.0' }),
			],
			'mail-story-list': [
				ok({ stories: [story(1)], nextCursor: null }),
				ok({ stories: [story(5)], nextCursor: null }),
			],
		});
		const store = memory('7.9');
		const view = new StoriesView(client, store);
		await view.openList();
		expect(named('mail-story-list')).toHaveLength(1);

		await view.refresh();
		expect(named('mail-story-list')).toHaveLength(2);
		expect(view.stories.map((row) => row.story)).toEqual([5]);
		expect(store.written).toEqual(['7.10', '31.0']);

		// It follows on from the cursor the reset gave; with nothing new, the list is not read again.
		await view.refresh();
		expect(named('mail-story-changes')[2]?.input).toEqual({ cursor: '31.0' });
		expect(named('mail-story-list')).toHaveLength(2);
	});

	it("a refusal of the changes is said in the person's words, and the list is still read", async () => {
		const { client } = world({
			'mail-story-changes': [failed('SCREENING_NOT_READY', 'Rebuilding', { retryable: true })],
		});
		const view = new StoriesView(client, memory());
		await view.openList();
		expect(view.notice).toMatchObject({
			text: 'Mail is still sorting new messages',
			offer: 'retry',
		});
		expect(view.stories).toHaveLength(2);
	});
});

describe('V5: one story', () => {
	it("opens a story's card, its kinds and its members, each with its account, and reads more by cursor", async () => {
		const { client, named } = world();
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		expect(named('mail-story-open')[0]?.input).toEqual({ story: 1, limit: 50 });
		expect(view.card).toMatchObject({
			story: 1,
			title: 'List 1',
			from: ['List: list1.example.com'],
			kinds: ['118 messages like “Weekly”'],
			proposed: false,
		});
		expect(view.card?.about).toMatch(/^A list's mail · 120 messages · newest /);
		expect(view.members.map((row) => [row.message, row.account, row.facts])).toEqual([
			[1, 1, 'Bulk or list mail'],
			[2, 2, 'Bulk or list mail · Not routine for this story'],
		]);
		expect(view.members[0]?.sender).toBe('Lists <news@lists.example.com>');
		expect(view.membersMore).toBe(true);
		await view.nextMembers();
		expect(named('mail-story-open')[1]?.input).toEqual({ story: 1, limit: 50, cursor: '1.2' });
	});

	it("shows a proposed story's proposer and each member's passage, and dismisses it", async () => {
		const { client, named } = world({
			'mail-story-open': [
				ok({
					story: story(7, {
						kind: 'situation',
						by: 'proposed',
						proposed: true,
						proposer: { kind: 'agent', name: 'copilot' },
						messages: 2,
						content: { trust: 'content', title: 'Thursday plans' },
					}),
					messages: [
						{
							...member(7, 1),
							class: 'known',
							content: { ...member(7, 1).content, passage: 'Thursday?' },
						},
					],
					nextCursor: null,
				}),
			],
			'mail-story-dismiss': [ok({ story: 7, state: 'dismissed' })],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(7);
		expect(view.card?.proposed).toBe(true);
		expect(view.card?.about).toMatch(/^Proposed situation by an agent \(copilot\) · 2 messages/);
		expect(view.members[0]?.passage).toBe('Thursday?');
		await view.dismiss();
		expect(named('mail-story-dismiss')[0]?.input).toEqual({ story: 7 });
		expect(view.dismissed).toBe(true);
		expect(view.outcome).toBe('Proposed story dismissed');
	});

	it('does not dismiss a story that is not proposed', async () => {
		const { client, named } = world({ 'mail-story-dismiss': [ok({})] });
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.dismiss();
		expect(named('mail-story-dismiss')).toEqual([]);
	});

	it('4.1 on a story: one selection { story, account } and one change per account, never spanning accounts', async () => {
		const status = statusOf([1, 1], [2, 21]) as unknown as Status;
		const { client, named } = scripted({
			'mail-selection-create': [
				(input) =>
					ok({ selection: 100 + (input.account as number), count: input.account === 1 ? 80 : 40 }),
			],
			'mail-archive': [
				(input) =>
					ok({
						operation: input.selection as number,
						command: 'mail-archive',
						state: 'done',
						messages: input.expectedCount,
					}),
			],
		});
		const changes = new Changes(client);
		const { scopesOf } = await import('../src/changes.js');
		const scopes = scopesOf({ view: 'story', story: 1 }, status, '');
		expect(scopes).toEqual([
			{ account: 1, query: { story: 1 } },
			{ account: 2, query: { story: 1 } },
		]);
		expect(await changes.selectAll(scopes)).toBeNull();
		await changes.perform({ kind: 'archive' }, []);
		expect(named('mail-selection-create').map((call) => call.input)).toEqual([
			{ story: 1, account: 1 },
			{ story: 1, account: 2 },
		]);
		expect(named('mail-archive').map((call) => call.input)).toEqual([
			{ selection: 101, expectedCount: 80 },
			{ selection: 102, expectedCount: 40 },
		]);
		expect(changes.last).toEqual([101, 102]);
	});

	it("two guards on one Changes each hold its changes: V6's and the element's for V4 and V5", async () => {
		const { client, named } = scripted({
			'mail-archive': [ok({ operation: 1, command: 'mail-archive', state: 'done', messages: 1 })],
		});
		const changes = new Changes(client);
		const waiting = new WaitingView(client, changes);
		const stories = new StoriesView(client, memory());
		// The element registers its guard after V6 has registered its own.
		changes.guardWith(() => stories.acting);
		const scope = [{ account: 1, messages: [1] }];
		stories.acting = true;
		await changes.apply({ kind: 'archive' }, scope);
		expect(named('mail-archive')).toEqual([]);
		stories.acting = false;
		waiting.acting = true;
		await changes.apply({ kind: 'archive' }, scope);
		expect(named('mail-archive')).toEqual([]);
		waiting.acting = false;
		await changes.apply({ kind: 'archive' }, scope);
		expect(named('mail-archive')).toHaveLength(1);
	});

	it('changes on a story wait while a V5 action runs', async () => {
		const { client, named } = world({
			'mail-unsubscribe-show': [
				ok({
					unsubscribe: {
						message: 1,
						method: 'one-click',
						digest: UNSUB,
						content: { target: 'https://x' },
					},
				}),
			],
			'mail-unsubscribe': [() => new Promise(() => {}) as never],
			'mail-archive': [ok({ operation: 1, command: 'mail-archive', state: 'done', messages: 1 })],
		});
		const view = new StoriesView(client, memory());
		const changes = new Changes(client);
		changes.guardWith(() => view.acting);
		await view.openStory(1);
		void view.unsubscribe(1);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(view.acting).toBe(true);
		await changes.apply({ kind: 'archive' }, [{ account: 1, messages: [1] }]);
		expect(named('mail-archive')).toEqual([]);
	});
});

describe('V5: unsubscribing from a member (5.3)', () => {
	const shown = (target = 'https://lists.example.com/u/41', digest = UNSUB) =>
		ok({
			unsubscribe: {
				message: 1,
				account: { id: 1, provider: 'icloud', address: 'me@example.com' },
				method: 'one-click',
				digest,
				content: {
					trust: 'content',
					target,
					listId: 'news.lists.example.com',
					sender: { name: 'Lists', address: 'news@lists.example.com' },
				},
			},
		});

	async function unsubscribed(answers: Record<string, Answer[]>) {
		const run = world({ 'mail-unsubscribe-show': [shown()], ...answers });
		const view = new StoriesView(run.client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		return { ...run, view, row: view.members.find((each) => each.message === 1) };
	}

	it('reads the preview, shows it, and calls the held mail-unsubscribe with its digest and account', async () => {
		const { named, view, row } = await unsubscribed({
			'mail-unsubscribe': [
				ok({ outbound: 4, message: 1, account: 1, method: 'one-click', state: 'sent' }),
			],
		});
		expect(named('mail-unsubscribe-show')[0]?.input).toEqual({ message: 1, account: 1 });
		expect(named('mail-unsubscribe')[0]?.input).toEqual({
			message: 1,
			digest: UNSUB,
			account: 1,
		});
		expect(row?.unsubscribe).toEqual([
			'By a one-click request to https://lists.example.com/u/41',
			'List: news.lists.example.com',
			'From: Lists <news@lists.example.com>',
			'Sent from your account me@example.com',
		]);
		expect(row?.note).toBe('Unsubscribed');
		expect(view.acting).toBe(false);
	});

	it('a decline is "Not unsubscribed"', async () => {
		const { row } = await unsubscribed({
			'mail-unsubscribe': [failed('CONFIRMATION_DECLINED', 'Declined')],
		});
		expect(row?.note).toBe('Not unsubscribed');
	});

	it('an answer waiting in the inbox is read with confirmation-get on the next read', async () => {
		const { view, named } = await unsubscribed({
			'mail-unsubscribe': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-u' } }),
			],
			'confirmation-get': [ok({ state: 'confirmed', result: ok({ state: 'sent' }) })],
		});
		expect(view.members[0]?.note).toBe('Waiting for your answer in the inbox');
		await view.refresh();
		expect(named('confirmation-get')[0]?.input).toEqual({ notification: 'n-u' });
		expect(view.members[0]?.note).toBe('Unsubscribed');
	});

	it('asked in the shell already, it says to answer in Loam', async () => {
		const { row } = await unsubscribed({
			'mail-unsubscribe': [failed('CONFIRMATION_PENDING', 'Asked', { details: { overlay: 'o' } })],
		});
		expect(row?.note).toBe('Answer it in Loam');
	});

	it('a changed target is read again and shown, and nothing is contacted', async () => {
		for (const code of ['PREVIEW_CHANGED', 'MOUNT_PREVIEW_CHANGED', 'MOUNT_APPROVAL_UNAVAILABLE']) {
			const { named, row } = await unsubscribed({
				'mail-unsubscribe-show': [shown(), shown('https://other.example.com/u', 'V'.repeat(43))],
				'mail-unsubscribe': [failed(code, 'Changed')],
			});
			expect(named('mail-unsubscribe-show'), code).toHaveLength(2);
			expect(named('mail-unsubscribe-show')[1]?.input, code).toEqual({ message: 1, account: 1 });
			expect(named('mail-unsubscribe'), code).toHaveLength(1);
			expect(row?.unsubscribe[0], code).toBe(
				'By a one-click request to https://other.example.com/u'
			);
			expect(row?.note, code).toBe(
				code === 'MOUNT_APPROVAL_UNAVAILABLE'
					? "Loam can't show all of this to confirm it"
					: 'This changed since you looked'
			);
		}
	});

	it('MOUNT_UNREACHABLE leaves whether it went unknown and is not retried', async () => {
		const { named, row } = await unsubscribed({
			'mail-unsubscribe': [failed('MOUNT_UNREACHABLE', 'No answer')],
		});
		expect(row?.note).toBe('Whether it went is not known');
		expect(named('mail-unsubscribe')).toHaveLength(1);
	});

	it('a message with no unsubscribe says so and holds nothing', async () => {
		const { named, row } = await unsubscribed({
			'mail-unsubscribe-show': [failed('UNSUBSCRIBE_NOT_AVAILABLE', 'No header')],
		});
		expect(row?.note).toBe('Unsubscribe is not offered for this message');
		expect(named('mail-unsubscribe')).toEqual([]);
	});

	it('a synthetic two-account message carries its account through preview and the held call (#4107)', async () => {
		const digests: Record<number, string> = { 4: 'A'.repeat(43), 7: 'B'.repeat(43) };
		const addresses: Record<number, string> = { 4: 'one@example.com', 7: 'two@example.com' };
		const { client, named } = world({
			'mail-story-open': [
				ok({
					story: story(1),
					kindsShown: [],
					kindsCut: false,
					only: 'every',
					messages: [member(2, 7)],
					nextCursor: null,
				}),
			],
			'mail-unsubscribe-show': [
				(input) => {
					const account = input.account;
					if (typeof account !== 'number')
						return failed(
							'INVALID_INPUT',
							'this message is shown in more than one account; pass `account`'
						);
					const digest = digests[account];
					if (!digest) return failed('ACCOUNT_NOT_FOUND', 'no account has that id');
					if (typeof input.digest === 'string' && input.digest !== digest)
						return failed('PREVIEW_CHANGED', 'Changed');
					return ok({
						unsubscribe: {
							message: input.message,
							account: { id: account, provider: 'icloud', address: addresses[account] },
							method: 'one-click',
							digest,
							content: {
								trust: 'content',
								target: 'https://lists.example.com/u/42',
								listId: 'news.lists.example.com',
								sender: { name: 'Lists', address: 'news@lists.example.com' },
							},
						},
					});
				},
			],
			'mail-unsubscribe': [
				(input) => {
					const account = input.account;
					if (typeof account !== 'number')
						return failed(
							'INVALID_INPUT',
							'this message is shown in more than one account; pass `account`'
						);
					if (input.digest !== digests[account]) return failed('PREVIEW_CHANGED', 'Changed');
					return ok({
						outbound: 9,
						message: input.message,
						account,
						method: 'one-click',
						state: 'sent',
					});
				},
			],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(2);
		const row = view.members.find((each) => each.message === 2);
		expect(named('mail-unsubscribe-show')[0]?.input).toEqual({ message: 2, account: 7 });
		expect(named('mail-unsubscribe')[0]?.input).toEqual({
			message: 2,
			digest: digests[7],
			account: 7,
		});
		expect(row?.canUnsubscribe).toBe(true);
		expect(row?.unsubscribe).toContain('Sent from your account two@example.com');
		expect(row?.note).toBe('Unsubscribed');
	});

	it('a member with no current account omits account on preview and held call (#4107)', async () => {
		const { client, named } = world({
			'mail-story-open': [
				ok({
					story: story(1),
					kindsShown: [],
					kindsCut: false,
					only: 'every',
					messages: [member(1, null)],
					nextCursor: null,
				}),
			],
			'mail-unsubscribe-show': [shown()],
			'mail-unsubscribe': [
				ok({ outbound: 5, message: 1, account: 1, method: 'one-click', state: 'sent' }),
			],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		const showInput = named('mail-unsubscribe-show')[0]?.input;
		const callInput = named('mail-unsubscribe')[0]?.input;
		expect(showInput).toEqual({ message: 1 });
		expect(Object.hasOwn(showInput ?? {}, 'account')).toBe(false);
		expect(callInput).toEqual({ message: 1, digest: UNSUB });
		expect(Object.hasOwn(callInput ?? {}, 'account')).toBe(false);
		expect(view.members[0]?.note).toBe('Unsubscribed');
	});
});
