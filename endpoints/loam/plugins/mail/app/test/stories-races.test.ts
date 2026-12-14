/**
 * V5 against time and what is not known (the app's amendment, 5.3, 8 and A-T10; step F7g, its review): a story's busy
 * state belongs to the action that set it; a refresh reaches the element; `reset: true` reads an open story again; an
 * older read of the changes never writes back an older cursor; an unsubscribe's answer in the inbox is read on
 * reopening the story, and one asked in the shell or sent with no answer is read against `mail-status`'s `outbound`
 * and never sent again; a preview that could not be read says so as a read; a message with no current account held by
 * more than one historical account offers no Unsubscribe until a refresh names one; and a reload at `story/<id>`
 * reopens that story from the engine.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { CursorStore } from '../src/cursor.js';
import { openRoute } from '../src/opening.js';
import { UnknownSends } from '../src/outbound.js';
import { routeOf } from '../src/routes.js';
import { StoriesView, unsubscribeLinesOf } from '../src/stories.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const UNSUB = 'U'.repeat(43);
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function held() {
	let release: (result: CommandResult<unknown>) => void = () => {};
	const promise = new Promise<CommandResult<unknown>>((resolve) => {
		release = resolve;
	});
	return { answer: (() => promise) as unknown as Answer, release };
}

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

const story = (id: number, title = `List ${id}`) => ({
	story: id,
	kind: 'stream',
	by: 'list',
	messages: 3,
	content: { trust: 'content', title },
});

const member = (message: number, account: number | null = 1) => ({
	message,
	thread: message,
	account,
	class: 'bulk',
	content: { trust: 'content', subject: `Issue ${message}`, sender: { address: 'l@x.org' } },
});

const opened = (id: number, title = `List ${id}`) =>
	ok({ story: story(id, title), messages: [member(1)], nextCursor: null });

const shown = ok({
	unsubscribe: {
		message: 1,
		method: 'one-click',
		digest: UNSUB,
		content: { target: 'https://x.org/u' },
	},
});

function world(answers: Record<string, Answer[]> = {}) {
	return scripted({
		'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: '1.1' })],
		'mail-story-list': [ok({ stories: [story(1)], nextCursor: null })],
		'mail-story-open': [opened(1)],
		'mail-unsubscribe-show': [shown],
		'mail-status': [ok(statusOf([1, 1]))],
		...answers,
	});
}

describe('V5 against time', () => {
	it('going back to the list during an unsubscribe leaves no story action stuck busy', async () => {
		const slow = held();
		const { client } = world({ 'mail-unsubscribe-show': [slow.answer, shown] });
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		const going = view.unsubscribe(1);
		await tick();
		await view.openList();
		slow.release(shown as CommandResult<unknown>);
		await going;
		expect(view.acting).toBe(false);
	});

	it('tells the element once a refresh read the list again', async () => {
		const seen: number[][] = [];
		const { client } = world({
			'mail-story-changes': [
				ok({ changes: [], reset: false, more: false, nextCursor: '1.1' }),
				ok({
					changes: [{ story: 2, state: 'current' }],
					reset: false,
					more: false,
					nextCursor: '1.2',
				}),
			],
			'mail-story-list': [
				ok({ stories: [story(1)], nextCursor: null }),
				ok({ stories: [story(2)], nextCursor: null }),
			],
		});
		let view: StoriesView | null = null;
		view = new StoriesView(client, memory(), () =>
			seen.push((view?.stories ?? []).map((row) => row.story))
		);
		await view.openList();
		await view.refresh();
		expect(seen.at(-1)).toEqual([2]);
	});

	it('reset: true with a story open reads the list and the story again', async () => {
		const { client, named } = world({
			// Opening a story reads no changes; the refresh's read is the engine's rebuild.
			'mail-story-changes': [ok({ changes: [], reset: true, more: false, nextCursor: '9.0' })],
			'mail-story-open': [opened(1), opened(1, 'Rebuilt')],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.refresh();
		expect(named('mail-story-list')).toHaveLength(1);
		expect(named('mail-story-open')).toHaveLength(2);
		expect(view.card?.title).toBe('Rebuilt');
	});

	it('reset: true with a story open that the rebuild removed takes its card and actions away', async () => {
		const { client } = world({
			// Opening a story reads no changes; the refresh's read is the engine's rebuild.
			'mail-story-changes': [ok({ changes: [], reset: true, more: false, nextCursor: '9.0' })],
			'mail-story-open': [opened(1), failed('STORY_NOT_FOUND', 'Gone')],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.refresh();
		expect(view.card).toBeNull();
		expect(view.members).toEqual([]);
		expect(view.notice?.text).toBe('This story is no longer here');
	});

	it('an older read of the changes never writes back an older cursor', async () => {
		const slow = held();
		const { client } = world({
			'mail-story-changes': [
				slow.answer,
				ok({ changes: [], reset: false, more: false, nextCursor: '1.3' }),
			],
		});
		const store = memory();
		const view = new StoriesView(client, store);
		const first = view.openList();
		await tick();
		view.close();
		await view.openList();
		slow.release(ok({ changes: [], reset: false, more: false, nextCursor: '1.2' }));
		await first;
		expect(store.written).toEqual(['1.3']);
	});
});

describe('V5: an unsubscribe whose outcome waits', () => {
	it('reopening the story reads an answer from the inbox, and keeps it for the member', async () => {
		const { client, named } = world({
			'mail-unsubscribe': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-1' } }),
			],
			'confirmation-get': [ok({ state: 'confirmed', result: ok({ state: 'sent' }) })],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		expect(view.members[0]?.note).toBe('Waiting for your answer in the inbox');
		view.close();
		await view.openStory(1);
		expect(named('confirmation-get').map((call) => call.input)).toEqual([{ notification: 'n-1' }]);
		expect(view.members[0]?.note).toBe('Unsubscribed');
	});

	it('one asked in the shell, or sent with no answer, is read against outbound, never sent again, and let go once Mail holds nothing of it', async () => {
		for (const [code, extra, first] of [
			['CONFIRMATION_PENDING', { details: { overlay: 'o' } }, 'Answer it in Loam'],
			['MOUNT_UNREACHABLE', {}, 'Whether it went is not known'],
		] as const) {
			const status = statusOf([1, 1]);
			const { client, named } = world({
				'mail-unsubscribe': [failed(code, 'No', extra)],
				'mail-status': [
					ok({
						...status,
						outbound: {
							sending: 0,
							unknown: 1,
							unknownSends: [{ outbound: 4, kind: 'unsubscribe', account: 1 }],
						},
					}),
					ok(status),
				],
			});
			const view = new StoriesView(client, memory());
			await view.openStory(1);
			await view.unsubscribe(1);
			expect(view.members[0]?.note, code).toBe(first);
			expect(view.members[0]?.unresolved, code).toBe(true);
			// Pressed again: nothing is asked twice.
			await view.unsubscribe(1);
			expect(named('mail-unsubscribe-show'), code).toHaveLength(1);

			await view.refresh();
			expect(view.members[0]?.note, code).toBe(
				'Whether it went is not known: Mail holds an unsubscribe of unknown outcome from this account'
			);
			await view.refresh();
			expect(view.members[0]?.unresolved, code).toBe(false);
			expect(view.members[0]?.note, code).toMatch(
				/if this list's mail keeps coming, unsubscribe again$/
			);
			expect(named('mail-unsubscribe'), code).toHaveLength(1);
		}
	});

	it('a preview that could not be read is said as a read: nothing was asked or sent', async () => {
		const { client, named } = world({
			'mail-unsubscribe-show': [failed('MOUNT_UNREACHABLE', 'No answer')],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		expect(view.members[0]?.note).toBe("Mail's engine isn't answering");
		expect(named('mail-unsubscribe')).toEqual([]);
	});

	it('a message with no current account held by more than one historical account offers no Unsubscribe until a refresh names one', async () => {
		const { client, named } = world({
			'mail-story-open': [
				ok({ story: story(1), messages: [member(1, null)], nextCursor: null }),
				ok({ story: story(1), messages: [member(1, 2)], nextCursor: null }),
			],
			'mail-story-changes': [
				ok({
					changes: [{ story: 1, state: 'current' }],
					reset: false,
					more: false,
					nextCursor: '1.2',
				}),
			],
			'mail-unsubscribe-show': [
				failed('INVALID_INPUT', 'this message is shown in more than one account; pass `account`'),
				shown,
			],
			'mail-unsubscribe': [
				ok({ outbound: 7, message: 1, account: 2, method: 'one-click', state: 'sent' }),
			],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		expect(named('mail-unsubscribe-show')[0]?.input).toEqual({ message: 1 });
		expect(view.members[0]?.note).toBe(
			'This message is in more than one of your accounts, and no mailbox shows which to unsubscribe from: unsubscribe at the terminal, naming the account'
		);
		expect(view.members[0]?.canUnsubscribe).toBe(false);
		await view.unsubscribe(1);
		expect(named('mail-unsubscribe-show')).toHaveLength(1);
		expect(named('mail-unsubscribe')).toEqual([]);

		// Once a refresh names an account for the member, Unsubscribe returns and carries that account (#4107).
		await view.refresh();
		expect(view.members[0]?.account).toBe(2);
		expect(view.members[0]?.canUnsubscribe).toBe(true);
		await view.unsubscribe(1);
		expect(named('mail-unsubscribe-show')[1]?.input).toEqual({ message: 1, account: 2 });
		expect(named('mail-unsubscribe')[0]?.input).toEqual({
			message: 1,
			digest: UNSUB,
			account: 2,
		});
		expect(view.members[0]?.note).toBe('Unsubscribed');
	});

	it('an omitted-account unsubscribe asked in the shell reconciles against the preview account alone', async () => {
		const { client } = world({
			'mail-story-open': [ok({ story: story(1), messages: [member(1, null)], nextCursor: null })],
			'mail-unsubscribe-show': [
				ok({
					unsubscribe: {
						message: 1,
						account: { id: 2, provider: 'icloud', address: 'two@example.com' },
						method: 'one-click',
						digest: UNSUB,
						content: { target: 'https://x.org/u' },
					},
				}),
			],
			'mail-unsubscribe': [failed('CONFIRMATION_PENDING', 'Asked', { details: { overlay: 'o' } })],
			'mail-status': [
				ok({
					...statusOf([2, 1], [3, 2]),
					outbound: {
						sending: 0,
						unknown: 1,
						unknownSends: [{ outbound: 9, kind: 'unsubscribe', account: 3 }],
					},
				}),
			],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		expect(view.members[0]?.unresolved).toBe(true);
		// Account 3's unrelated unknown unsubscribe does not keep account 2's omitted-account attempt unresolved.
		await view.refresh();
		expect(view.members[0]?.unresolved).toBe(false);
		expect(view.members[0]?.note).toBe(
			"Loam doesn't say whether you confirmed it: if this list's mail keeps coming, unsubscribe again"
		);
	});

	it("shows a mail unsubscribe's subject and text as they would be sent", () => {
		expect(
			unsubscribeLinesOf({
				message: 1,
				method: 'mailto',
				digest: UNSUB,
				content: {
					mailto: { to: 'leave@x.org', subject: 'unsubscribe', body: 'Please remove me' },
				},
			})
		).toEqual([
			'By a mail to leave@x.org',
			'Its subject: unsubscribe',
			'Its text: Please remove me',
			'From: Unknown sender',
		]);
	});
});

describe('V5: an unsubscribe whose outcome is not known, and reads that overlap', () => {
	const unknownSend = (outbound: number, account = 1) => ({
		outbound,
		kind: 'unsubscribe',
		account,
	});
	const statusWith = (rows: unknown[], unknown = rows.length) => {
		const status = statusOf([1, 1]);
		return ok({ ...status, outbound: { sending: 0, unknown, unknownSends: rows } });
	};

	it('SEND_OUTCOME_UNKNOWN keeps an unsubscribe unresolved by its outbound id, on the direct and the inbox paths, and never sends it again', async () => {
		const unknownResult = failed('SEND_OUTCOME_UNKNOWN', 'No reply from the list', {
			details: { outbound: 41, message: 1 },
		});
		for (const path of ['direct', 'inbox'] as const) {
			const { client, named } = world({
				'mail-unsubscribe':
					path === 'direct'
						? [unknownResult]
						: [failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-4' } })],
				'confirmation-get': [ok({ state: 'confirmed', result: unknownResult })],
				// Another attempt on the account is listed, but not this one: then this one is.
				'mail-status': [
					...(path === 'inbox' ? [statusWith([unknownSend(41)])] : []),
					statusWith([unknownSend(41)]),
					statusWith([unknownSend(40)]),
				],
			});
			const view = new StoriesView(client, memory());
			await view.openStory(1);
			await view.unsubscribe(1);
			if (path === 'inbox') await view.refresh();
			expect(view.members[0]?.unresolved, path).toBe(true);
			expect(view.members[0]?.note, path).toMatch(/^Whether it went is not known/);
			await view.unsubscribe(1);
			expect(named('mail-unsubscribe'), path).toHaveLength(1);
			await view.refresh();
			expect(view.members[0]?.unresolved, path).toBe(true);
			await view.refresh();
			expect(view.members[0]?.unresolved, path).toBe(false);
			expect(named('mail-unsubscribe'), path).toHaveLength(1);
		}
	});

	it('settling an unknown unsubscribe in V1, either way, calls only the settle, and the next unsubscribe asks again', async () => {
		for (const went of [true, false]) {
			const unknownResult = failed('SEND_OUTCOME_UNKNOWN', 'No reply from the list', {
				details: { outbound: 41, message: 1 },
			});
			const { client, named, calls } = world({
				'mail-unsubscribe': [unknownResult, failed('CONFIRMATION_DECLINED', 'No')],
				'mail-outbound-settle': [
					ok({ outbound: 41, kind: 'unsubscribe', state: went ? 'sent' : 'failed', draft: null }),
				],
				'mail-status': [statusWith([])],
			});
			const view = new StoriesView(client, memory());
			await view.openStory(1);
			await view.unsubscribe(1);
			expect(view.members[0]?.unresolved, String(went)).toBe(true);
			const v1 = new UnknownSends(client);
			v1.take(
				{
					accounts: [],
					outbound: { sending: 0, unknown: 1, unknownSends: [unknownSend(41)] },
				} as never,
				new Map()
			);
			const before = calls.length;
			await v1.settle(41, went);
			expect(
				calls.slice(before).map((call) => call.name),
				String(went)
			).toEqual(['mail-outbound-settle']);
			// The settled status no longer lists it: the member is let go, and a fresh preview asks again.
			await view.refresh();
			expect(view.members[0]?.unresolved, String(went)).toBe(false);
			await view.unsubscribe(1);
			expect(named('mail-unsubscribe-show'), String(went)).toHaveLength(2);
			expect(named('mail-unsubscribe'), String(went)).toHaveLength(2);
		}
	});

	it('an outbound list cut short keeps an unsubscribe unresolved, since its absence cannot be told', async () => {
		const others = Array.from({ length: 20 }, (_, index) => ({
			outbound: index + 100,
			kind: 'draft',
			account: 1,
		}));
		const { client } = world({
			'mail-unsubscribe': [failed('MOUNT_UNREACHABLE', 'No answer')],
			'mail-status': [statusWith(others, 21)],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		await view.refresh();
		expect(view.members[0]?.unresolved).toBe(true);
		expect(view.members[0]?.note).toMatch(/^Whether it went is still not known/);
	});

	it('#4111: an outbound list cut short says the outcome is still unknown, not that Mail holds it', async () => {
		const others = Array.from({ length: 20 }, (_, index) => ({
			outbound: index + 100,
			kind: 'unsubscribe',
			account: 1,
		}));
		const { client } = world({
			'mail-unsubscribe': [
				failed('SEND_OUTCOME_UNKNOWN', 'No reply', { details: { outbound: 41, message: 1 } }),
			],
			'mail-status': [statusWith(others, 21)],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		await view.refresh();
		expect(view.members[0]?.unresolved).toBe(true);
		expect(view.members[0]?.note).toBe(
			'Whether it went is still not known: Mail has more sends of unknown outcome than it listed'
		);
	});

	it('#4111: an older inbox read never overwrites a newer unsubscribe of the same message', async () => {
		const slowInbox = held();
		const unknown41 = failed('SEND_OUTCOME_UNKNOWN', 'No reply', {
			details: { outbound: 41, message: 1 },
		});
		const { client, named } = world({
			'mail-unsubscribe-show': [shown],
			'mail-unsubscribe': [
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-41' } }),
				failed('CONFIRMATION_PENDING', 'Waiting', { details: { notification: 'n-42' } }),
			],
			// Two reads of n-41: the first is slow; the second settles it, then n-42 waits.
			'confirmation-get': [
				slowInbox.answer,
				ok({ state: 'confirmed', result: unknown41 }),
				ok({ state: 'pending' }),
			],
			// The second read finds no attempt of unknown outcome: 41 settled, so its member is free again.
			'mail-status': [statusWith([])],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		const slowRead = view.refresh();
		await tick();
		await tick();
		await view.refresh();
		expect(view.members[0]?.unresolved).toBe(false);
		await view.unsubscribe(1);
		expect(named('mail-unsubscribe')).toHaveLength(2);
		// The first read's late answer is about n-41, not the n-42 now waiting.
		slowInbox.release(ok({ state: 'confirmed', result: unknown41 }));
		await slowRead;
		expect(view.members[0]?.notification).toBe('n-42');
		await view.unsubscribe(1);
		expect(named('mail-unsubscribe')).toHaveLength(2);
	});

	it('#4111: an older mail-status read never clears an unsubscribe asked while it was out', async () => {
		const slow = held();
		const twoMembers = ok({
			story: story(1),
			messages: [member(1), member(2)],
			nextCursor: null,
		});
		const shownFor = (message: number) =>
			ok({
				unsubscribe: {
					message,
					method: 'one-click',
					digest: UNSUB,
					content: { target: 'https://x.org/u' },
				},
			});
		const { client, named } = world({
			'mail-story-open': [twoMembers],
			'mail-unsubscribe-show': [shownFor(1), shownFor(2)],
			'mail-unsubscribe': [
				failed('SEND_OUTCOME_UNKNOWN', 'No reply', { details: { outbound: 41, message: 1 } }),
				failed('SEND_OUTCOME_UNKNOWN', 'No reply', { details: { outbound: 42, message: 2 } }),
			],
			// The read begun before the second unsubscribe lists only the first's attempt.
			'mail-status': [slow.answer, statusWith([unknownSend(41), unknownSend(42)])],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		await view.unsubscribe(1);
		const reading = view.refresh();
		await tick();
		await tick();
		expect(named('mail-status')).toHaveLength(1);
		await view.unsubscribe(2);
		expect(named('mail-unsubscribe')).toHaveLength(2);
		slow.release(statusWith([unknownSend(41)]));
		await reading;
		const second = view.members.find((each) => each.message === 2);
		expect(second?.unresolved).toBe(true);
		// Still unresolved, so a second press asks nothing.
		await view.unsubscribe(2);
		expect(named('mail-unsubscribe')).toHaveLength(2);
	});

	it('an older list read never replaces the rows of a newer one', async () => {
		const slow = held();
		const { client } = world({
			'mail-story-changes': [
				ok({ changes: [], reset: false, more: false, nextCursor: '1.1' }),
				ok({
					changes: [{ story: 2, state: 'current' }],
					reset: false,
					more: false,
					nextCursor: '1.2',
				}),
			],
			'mail-story-list': [slow.answer, ok({ stories: [story(2)], nextCursor: null })],
		});
		const view = new StoriesView(client, memory());
		const opening = view.openList();
		await tick();
		await tick();
		await view.refresh();
		expect(view.stories.map((row) => row.story)).toEqual([2]);
		slow.release(ok({ stories: [story(1)], nextCursor: 'old' }));
		await opening;
		expect(view.stories.map((row) => row.story)).toEqual([2]);
		expect(view.more).toBe(false);
	});

	it('Unsubscribed is said on the story it came from, not on one opened since', async () => {
		const slow = held();
		const { client } = world({
			'mail-story-open': [opened(1), opened(2)],
			'mail-unsubscribe': [slow.answer],
		});
		const view = new StoriesView(client, memory());
		await view.openStory(1);
		const going = view.unsubscribe(1);
		await tick();
		await tick();
		await view.openStory(2);
		slow.release(ok({ state: 'sent' }));
		await going;
		expect(view.card?.story).toBe(2);
		expect(view.outcome).toBe('');
	});
});

describe('A-T10: a reload reopens the route from the engine', () => {
	it('story/3, restored by the shell, opens that story from the engine and shows its card', async () => {
		const { client, named } = world({
			'mail-story-open': [opened(3, 'Weekly notes')],
		});
		const stories = new StoriesView(client, memory('7.4'));
		await openRoute(routeOf('story/3'), {
			thread: async () => {},
			search: () => {},
			stories,
		});
		expect(named('mail-story-open')[0]?.input).toEqual({ story: 3, limit: 50 });
		expect(stories.card).toMatchObject({ story: 3, title: 'Weekly notes' });
		expect(stories.members.map((row) => row.message)).toEqual([1]);
	});
});
