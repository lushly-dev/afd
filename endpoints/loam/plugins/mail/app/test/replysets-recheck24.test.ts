// @vitest-environment happy-dom
/**
 * V9 under revision fencing, Astra's re-check 24 (step F7k, #4308): findings 155 to 160, each named `recheck N:` so one
 * `-t` pattern selects it. A question left as time passes stays open to an answer that comes later, Loam's answer event
 * since re-check 29 removed V9's lookups; a Save's lost
 * answer is said only in its own set's editor, again on reopening; a send's answer retires the preview and choice it
 * submitted, in an editor opened again since too; the writing kept apart shows without a read of the set (158 renders
 * the real `mail-reply` element in happy-dom, as the shell mounts it); Save and Cancel fence before the element is told;
 * and no difference count is said from an older read of the set.
 */

import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const LOST_SAVE = /usable answer from Mail\. Whether this was saved is not known/;
/** Set 1 as the list reads it: at revision 4, nothing sent, unless `extra` says otherwise. */
const listed = (extra: Record<string, unknown> = {}) =>
	ok({
		replysets: [
			{
				id: 1,
				revision: 4,
				state: 'open',
				account: 1,
				story: null,
				totalReplies: 3,
				readyReplies: 3,
				sentReplies: 0,
				createdAt: 1_764_800_000_000,
				updatedAt: 1_764_800_000_004,
				...extra,
			},
		],
		nextCursor: null,
	});
const mounted: HTMLElement[] = [];

afterEach(() => {
	for (const element of mounted.splice(0)) element.remove();
});

/** A call's answer held until the test gives it. */
function held() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const answer = new Promise<CommandResult<unknown>>((resolve) => {
		give = resolve;
	}) as unknown as CommandResult<unknown>;
	return { answer, give: (result: CommandResult<unknown>) => give(result) };
}

/** V9 on set 1 at revision 4: each read of the set answers with `mail.now`. */
async function opened(answers: Record<string, Answer[]> = {}, told: () => void = () => {}) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-replyset-list': [listed()],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
		...answers,
	});
	const clock = { now: 1_000_000 };
	const view = new ReplySetsView(script.client, told, () => clock.now);
	await view.openSet(1);
	return { ...script, view, mail, clock };
}

/** `replies` previewed and sent. */
async function sendThese(view: ReplySetsView, replies: number[]): Promise<void> {
	await previewIds(view, replies);
	await actIds(view, replies);
}

const facts = (view: ReplySetsView) => view.replies.map((row) => undated(row.facts[0]));

describe('V9: a Save’s lost answer (F7k re-check 24)', () => {
	it('recheck 156: is said in its set’s editor when the person reopened it before the answer came', async () => {
		const update = held();
		const { view } = await opened({ 'mail-replyset-update': [() => update.answer] });
		view.typeReply(3, 'Mine.');
		const saving = view.saveReply(3);
		await settle();
		await view.openList();
		await view.openSet(1);
		update.give(lost);
		await saving;
		await settle();
		expect(undated(view.notice?.text)).toMatch(LOST_SAVE);
		expect(view.replies[2]?.text).toBe('Mine.');
	});

	it('recheck 156: is never said on another set opened during its read again', async () => {
		const reading = held();
		const two = ok(replysetData(2, 3, written(2)));
		const one: { now: CommandResult<unknown> } = { now: ok(three) };
		const { view } = await opened({
			'mail-replyset-show': [(input) => (input.replyset === 2 ? two : one.now)],
			'mail-replyset-update': [lost],
		});
		view.typeReply(3, 'Mine.');
		one.now = reading.answer;
		const saving = view.saveReply(3);
		await settle();
		// Only the Save's own read again is held: set 1's other reads fail meanwhile.
		one.now = lost;
		await view.openSet(2);
		reading.give(ok(three));
		await saving;
		expect(view.set?.id).toBe(2);
		expect(undated(view.notice?.text) ?? '').not.toMatch(LOST_SAVE);
	});
});

describe('V9: a send answered after the editor was opened again (F7k re-check 24)', () => {
	it('recheck 157: clears the preview on reopen while keeping the waiting question', async () => {
		const answer = held();
		const { view } = await opened({ 'mail-replyset-part-send': [() => answer.answer] });
		await previewIds(view, [1]);
		const sending = actIds(view, [1]);
		await settle();
		await view.openList();
		await view.openSet(1);
		answer.give(inbox);
		await sending;
		expect(view.waiting).toBe(true);
		expect(view.batchPreviews).toEqual([]);
		expect(view.batchOutcomes).toEqual([]);
		expect(view.canCancel).toBe(true);
	});
});

describe('V9: the writing kept apart without a read of the set (F7k re-check 24)', () => {
	it('recheck 158: is shown, to copy or discard, when the set’s read fails on reopening', async () => {
		const mail: { now: CommandResult<unknown> } = { now: ok(three) };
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
		const until = async <T>(read: () => T | null | undefined, what: string): Promise<T> => {
			for (let turn = 0; turn < 200; turn++) {
				const found = read();
				if (found !== null && found !== undefined) return found;
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			throw new Error(`timed out waiting for ${what}`);
		};
		const reply3 = '.reply-text[label="Reply 3, as written"]';
		const box = await until(
			() => (field(reply3)?.value === 'Yes.' ? field(reply3) : null),
			'reply 3'
		);
		box.value = 'Mine.';
		box.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
		// Mail sent reply 3 meanwhile: the draft moves apart once the set is read again.
		mail.now = ok(
			replysetData(1, 5, [...written(2), { reply: 3, state: 'sent', text: 'Yes.' }], {
				state: 'partial',
			})
		);
		element.route = 'replysets';
		await settle();
		element.route = 'replyset/1';
		await until(() => field('.unsent-writing'), 'the writing kept apart');
		// Reopened while Mail cannot be read: the writing kept is still there to copy or discard.
		element.route = 'replysets';
		await settle();
		mail.now = lost;
		element.route = 'replyset/1';
		await settle();
		const apart = await until(() => field('.unsent-writing'), 'the writing kept apart, unread');
		expect(apart.textContent).toContain('Mine.');
		expect(apart.querySelector('.discard-unsent')).not.toBeNull();
	});
});

describe('V9: Save and Cancel fence before the element is told (F7k re-check 24)', () => {
	it('recheck 159: a held Save is shown with the set fenced', async () => {
		const seen: string[][] = [];
		let view: ReplySetsView | null = null;
		const update = held();
		const shown = await opened({ 'mail-replyset-update': [() => update.answer] }, () => {
			if (view) seen.push(facts(view).map(String));
		});
		view = shown.view;
		expect(undated(view.replies[0]?.facts[0])).toBe('Not sent');
		view.typeReply(3, 'Mine.');
		seen.length = 0;
		const saving = view.saveReply(3);
		update.give(lost);
		await saving;
	});

	it('recheck 159: a held Cancel is shown with the set fenced', async () => {
		const seen: string[][] = [];
		let view: ReplySetsView | null = null;
		const update = held();
		const shown = await opened(
			{ 'mail-replyset-part-send': [inbox], 'mail-replyset-update': [() => update.answer] },
			() => {
				if (view) seen.push(facts(view).map(String));
			}
		);
		view = shown.view;
		await sendThese(view, [1]);
		await view.retry();
		expect(view.canCancel).toBe(true);
		expect(undated(view.replies[1]?.facts[0])).toBe('Not sent');
		seen.length = 0;
		const cancelling = view.cancelSend();
		update.give(lost);
		await cancelling;
	});
});

describe('V9: a newer read of the list in the heading (F7k re-check 24)', () => {
	it('recheck 160: says no difference count from an older read of the set', async () => {
		const { view, mail } = await opened({
			'mail-replyset-list': [listed({ revision: 7, state: 'sent', sentReplies: 3 })],
		});
		expect(undated(view.about[0])).toMatch(/differ from your shared answer/);
		view.typeReply(3, 'Draft.');
		await view.openList();
		mail.now = lost;
		await view.openSet(1);
		expect(undated(view.about[0])).toBe('3 of 3 written · 3 sent');
		expect(undated(view.about[0])).not.toMatch(/differ/);
	});
});
