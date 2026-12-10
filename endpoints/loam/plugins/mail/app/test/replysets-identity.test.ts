// @vitest-environment happy-dom
/**
 * V9 and a set made anew under an id it has seen (#4453; F7k re-check 42, findings 277 to 284), each named `finding N:`
 * so one `-t` pattern selects it. Mail's reply-set ids are SQLite `AUTOINCREMENT`, so only a database file replaced from
 * outside, as with an older backup, puts another set under an id V9 read, possibly at the same revision: its `createdAt`
 * tells the copies apart. 278 renders the real `mail-reply` element in happy-dom, as the shell mounts it.
 */

import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import type { MailClient } from '../src/reply.js';
import { updatedIn } from '../src/replyset-checks.js';
import type { ReplySetData } from '../src/replyset-data.js';
import { ReplySetSending } from '../src/replyset-sending.js';
import type { ReplySetsView } from '../src/replysets.js';
import { type ReplySetFields, resetReplysets, syncReplysets } from '../src/replysets-element.js';
import { anew, DAY, question, row, viewOf } from './replyset-copies.js';
import { MADE, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

const mounted: HTMLElement[] = [];

afterEach(() => {
	for (const element of mounted.splice(0)) element.remove();
});

/** Reads of `hold` held, each answered by the test in the order they began. */
function holding() {
	const held: Array<(result: CommandResult<unknown>) => void> = [];
	const state: { hold: string | null } = { hold: null };
	const wrap = (client: MailClient): MailClient => ({
		call<T>(name: string, input?: unknown) {
			if (state.hold === name)
				return new Promise<CommandResult<T>>((resolve) => {
					held.push((result) => resolve(result as CommandResult<T>));
				});
			return client.call<T>(name, input);
		},
	});
	return { held, state, wrap };
}

/** Waits until `read` gives something, a few turns of the event loop at a time. */
async function until<T>(read: () => T | null | undefined, what: string): Promise<T> {
	for (let turn = 0; turn < 200; turn++) {
		const found = read();
		if (found !== null && found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** Types `value` into `target` as the person's input event. */
function typeInto(target: HTMLElement & { value?: string }, value: string): void {
	target.value = value;
	target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}

describe('V9: a Save names the copy it was typed on (#4453)', () => {
	it('finding 277: every Save, Cancel, preview and send names its createdAt, and a Cancel refused for another copy lets its question go', async () => {
		const replaced = failed('REPLYSET_CHANGED', 'not the set read', {
			details: { createdAt: MADE + DAY },
		});
		const { view, mail, named } = viewOf({
			'mail-replyset-update': [
				ok(replysetData(1, 5, written(3), { sharedText: 'Thursday works.' })),
				replaced,
			],
			'mail-replyset-part-send': [
				failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
			],
		});
		await view.openSet(1);
		view.typeShared('Thursday works.');
		expect(await view.saveSet()).toBe(true);
		expect(named('mail-replyset-update')[0]?.input).toEqual({
			replyset: 1,
			revision: 4,
			createdAt: MADE,
			sharedText: 'Thursday works.',
		});
		// A part send waits in Loam at revision 5; then Mail's database is replaced: set 1 is another set at revision 5.
		mail.now = ok(replysetData(1, 5, written(3), { sharedText: 'Thursday works.' }));
		await view.refresh();
		await previewIds(view, [1]);
		await actIds(view, [1]);
		// The preview and the held send name the copy shown, which Mail checks with the revision (#4453).
		const sent = { replyset: 1, revision: 5, createdAt: MADE, replies: [1] };
		expect(named('mail-replyset-part-preview')[0]?.input).toEqual(sent);
		expect(named('mail-replyset-part-send')[0]?.input).toEqual(sent);
		expect(view.canCancel).toBe(true);
		mail.now = ok(anew(1, 5, written(3), { sharedText: 'Their text.' }));
		await view.cancelSend();
		expect(named('mail-replyset-update')[1]?.input).toEqual({
			replyset: 1,
			revision: 5,
			createdAt: MADE,
			sharedText: 'Thursday works.',
		});
		// Refused for another copy: the held send names the copy previewed, which Mail refuses on this one, so the
		// question goes at once, with no second Cancel (review 1).
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(named('mail-replyset-update')).toHaveLength(2);
	});
});

describe('V9: a Save answered with another copy (#4453)', () => {
	it('finding 277: a success carrying a set made at another time than the one asked on is no answer V9 can use', () => {
		const asked = { replyset: 1, revision: 4, createdAt: MADE, sharedText: 'Ours.' };
		expect(
			updatedIn(ok(replysetData(1, 5, written(3), { sharedText: 'Ours.' })), asked)
		).not.toBeNull();
		expect(updatedIn(ok(anew(1, 5, written(3), { sharedText: 'Ours.' })), asked)).toBeNull();
	});
});

describe('V9: fields while writing from an earlier copy is held (#4453)', () => {
	it('finding 278: the shared answer and each question take no typing while the earlier writing waits for a choice', async () => {
		const mail: { now: CommandResult<unknown> } = {
			now: ok(replysetData(1, 4, written(3), { questions: [question] })),
		};
		const all: Record<string, Answer[]> = { 'mail-replyset-show': [() => mail.now] };
		const script = scripted(all);
		const client = {
			async call<T>(name: string, input?: unknown): Promise<CommandResult<T>> {
				if (!(name in all)) return failed('NOT_SCRIPTED') as CommandResult<T>;
				return script.client.call<T>(name, input);
			},
		};
		if (!customElements.get('mail-reply'))
			await defineMailElements({ registry: customElements } as unknown as AppContextV1);
		const element = document.createElement('mail-reply') as MailReply;
		element.context = { client, navigate: async () => undefined } as unknown as AppContextV1;
		element.route = 'replyset/1';
		document.body.append(element);
		mounted.push(element);
		const field = (selector: string) =>
			element.shadowRoot?.querySelector(selector) as (HTMLElement & { value?: string }) | null;
		const shared = await until(() => field('.replyset-shared'), 'the shared answer');
		expect(shared.hasAttribute('readonly')).toBe(false);
		typeInto(shared, 'Friday instead.');
		// Mail's database replaced: set 1 is another set, read on coming back from the Inbox page.
		mail.now = ok(anew(1, 4, written(3), { questions: [question] }));
		element.go('inbox');
		await until(() => (field('.replyset-shared') ? null : true), 'the set editor to close');
		element.go('replyset/1');
		await until(() => field('.use-earlier'), 'the choice for the earlier writing');
		expect(field('.replyset-shared')?.hasAttribute('readonly')).toBe(true);
		expect(field('.replyset-answer')?.hasAttribute('readonly')).toBe(true);
	});
});

describe('V9: "Use this writing" on a copy without its places (#4453)', () => {
	it('finding 279: writing for a question or reply the copy lacks is kept apart to copy or discard, never stranded', async () => {
		const { view, mail } = viewOf();
		mail.now = ok(replysetData(1, 4, written(3), { questions: [question] }));
		await view.openSet(1);
		view.typeAnswer(9, 'Thursday.');
		view.typeReply(3, 'Mine three.');
		view.typeReply(1, 'Mine one.');
		// The new copy has no question and two replies.
		mail.now = ok(anew(1, 4, written(2)));
		await view.refresh();
		expect(view.earlier).toBe(true);
		view.useEarlier();
		expect(view.earlier).toBe(false);
		expect(view.replies[0]?.text).toBe('Mine one.');
		const kept = view.unsent.map((each) => each.text);
		expect(kept).toEqual(expect.arrayContaining(['Thursday.', 'Mine three.']));
		expect(view.unsent.map((each) => each.label).join(' ')).toMatch(/no such question/);
		expect(view.unsentNote).not.toMatch(/Mail sent/);
		// Discard lets it go, the draft that has a place kept.
		view.discardUnsent();
		expect(view.unsent).toEqual([]);
		expect(view.replies[0]?.text).toBe('Mine one.');
	});
});

describe('V9: Discard of the earlier writing (#4453)', () => {
	it('finding 280: Discard removes only the earlier writing shown, never writing kept apart and not shown with it', async () => {
		const { view, mail } = viewOf();
		await view.openSet(1);
		view.typeReply(1, 'Mine one.');
		// Mail shows reply 1 sent: the draft moves apart, to compare with Sent.
		mail.now = ok(
			replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)])
		);
		await view.refresh();
		expect(view.unsent.map((each) => each.text)).toEqual(['Mine one.']);
		view.typeShared('Ours.');
		// Mail's database replaced: the shared answer is earlier writing, the kept reply text is not shown with it.
		mail.now = ok(anew(1, 5, written(3)));
		await view.refresh();
		expect(view.earlier).toBe(true);
		expect(view.unsent.map((each) => each.text)).toEqual(['Ours.']);
		view.discardUnsent();
		expect(view.earlier).toBe(false);
		expect(view.unsent.map((each) => each.text)).toEqual(['Mine one.']);
	});
});

describe('V9: a read of the older copy after the list showed another (#4453)', () => {
	it('finding 281: a read dropped as of the older copy is never shown, even with no read of the set kept', async () => {
		const reads = holding();
		const { view, mail } = viewOf({}, { wrap: reads.wrap });
		await view.openSet(1);
		// A read of set 1 begins and is held: Mail answers it with the earlier copy, last.
		reads.state.hold = 'mail-replyset-show';
		const late = view.refresh();
		await settle();
		// The list, read later, shows set 1 made anew.
		mail.list = ok({ replysets: [row(MADE + DAY)], nextCursor: null });
		await view.openList();
		const opening = view.openSet(1);
		await settle();
		reads.held[0]?.(ok(replysetData(1, 6, written(3), { sharedText: 'The earlier copy.' })));
		await late;
		await settle();
		expect(view.set).toBeNull();
		reads.held[1]?.(ok(anew(1, 2, written(3), { sharedText: 'The new copy.' })));
		await opening;
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(view.shared).toBe('The new copy.');
	});
});

describe('V9: read order per copy (#4453)', () => {
	it('finding 282: a higher revision of a copy begun earlier keeps that copy’s later start, so an older copy’s read loses', () => {
		const sending = new ReplySetSending(() => 0);
		const save = sending.begin(); // A Save of the new copy begins.
		const old = sending.begin(); // A read of the older copy begins.
		const read = sending.begin(); // A read of the new copy begins, after both.
		const fresh = anew(1, 2, written(3)).replyset as ReplySetData;
		const saved = anew(1, 3, written(3)).replyset as ReplySetData;
		expect(sending.saw(fresh, read)).toBe(true);
		// The Save's answer, at a higher revision, begun before the read: kept, within the one copy.
		expect(sending.saw(saved, save)).toBe(true);
		// The older copy's read began before the new copy's read: it loses, whatever its revision.
		const earlier = replysetData(1, 9, written(3)).replyset as ReplySetData;
		expect(sending.saw(earlier, old)).toBe(false);
		expect(sending.latest(1)?.data.createdAt).toBe(MADE + DAY);
	});
});

describe('V9: a list row of a set made anew (#4453)', () => {
	it('finding 283: a row takes the account, story and date of the copy its counts come from', () => {
		const sending = new ReplySetSending(() => 0);
		const listedRow = row(MADE, { account: 1, story: 7 });
		sending.sawListed(listedRow, sending.begin());
		const replacement = anew(1, 4, [{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)], {
			state: 'partial',
		}).replyset as ReplySetData;
		replacement.account = { id: 2, address: 'other@example.com' };
		replacement.story = null;
		expect(sending.saw(replacement, sending.begin())).toBe(true);
		const shown = sending.listedAs(listedRow);
		expect(shown).toMatchObject({
			account: 2,
			story: null,
			createdAt: MADE + DAY,
			sentReplies: 1,
			state: 'partial',
		});
	});
});

describe('V9: reply fields of a copy at the same revision (#4453)', () => {
	it('finding 284: the rows are taken again when only createdAt changes', async () => {
		const host = {} as ReplySetFields;
		resetReplysets(host);
		let shape = '';
		let view: ReplySetsView | null = null;
		const shown = viewOf(
			{},
			{
				changed: () => {
					if (view) shape = syncReplysets(host, view, shape);
				},
			}
		);
		view = shown.view;
		await view.openSet(1);
		expect(host.replysetReplies[0]?.text).toBe('Yes.');
		shown.mail.now = ok(
			anew(1, 4, [{ reply: 1, text: 'Their words.', differs: true }, ...written(2, 2)])
		);
		await view.refresh();
		expect(view.set?.createdAt).toBe(MADE + DAY);
		expect(host.replysetReplies[0]?.text).toBe('Their words.');
	});
});
