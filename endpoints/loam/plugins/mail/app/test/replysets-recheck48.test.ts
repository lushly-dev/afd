/**
 * V9's late and unusable answers (F7k re-check 48, step F7k, #4308): findings 307 to 309, each named `recheck N:` so one
 * `-t` pattern selects it. A late Save's notice is recorded only while the exact draft it submitted is kept; after any
 * Save's outcome, every other draft's lost Save is said again; and a success V9 cannot use is dated, with what to do.
 * Finding 310 is the amendment's and `replyset-outcome.ts`'s wording.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const three = replysetData(1, 4, written(3));
const other = replysetData(2, 1, written(2));
const AT = new Date(2026, 11, 6, 10, 0).getTime();
const WHEN = clockOf(AT, AT);
const NONE = `Loam didn’t get a usable answer from Mail at ${WHEN}.`;
const SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';
/** Five minutes on: the time of a read after the preview, once the test's clock is moved (finding 314). */
const LATER = AT + 5 * 60_000;

/**
 * V9 on a scripted client and the test's clock; set 1's reads answer `shown.now`, and a held command waits. With
 * `clock.after` set, the clock moves to it as a read of the set is asked after a preview was (finding 314).
 */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const shown: { now: CommandResult<unknown> } = { now: ok(three) };
	const clock: { now: number; after: number | null } = { now: AT, after: null };
	const show = (input: Record<string, unknown>) => {
		if (clock.after !== null && script.named('mail-replyset-part-preview').length > 0)
			clock.now = clock.after;
		return input.replyset === 2 ? ok(other) : shown.now;
	};
	const script = scripted({
		'mail-replyset-show': [show],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	const held: Array<(result: CommandResult<unknown>) => void> = [];
	const state: { hold: string | null } = { hold: null };
	const client: MailClient = {
		call<T>(name: string, input?: unknown) {
			if (state.hold === name)
				return new Promise<CommandResult<T>>((resolve) => {
					held.push((result) => resolve(result as CommandResult<T>));
				});
			return script.client.call<T>(name, input);
		},
	};
	const view = new ReplySetsView(
		client,
		() => {},
		() => clock.now,
		() => {}
	);
	return { ...script, view, shown, held, state, clock };
}

describe('V9: a Save’s late answer (F7k re-check 48)', () => {
	it('recheck 307: is said only while the exact draft it submitted is kept, the text kept apart included', async () => {
		// Saved at revision 4, which Mail committed as 5; its timeout arrives after the person left and came back.
		const { view, shown, held, state, named } = viewOf({
			'mail-replyset-update': [
				ok(replysetData(1, 6, [{ reply: 1, text: 'New.' }, ...written(2, 2)])),
			],
		});
		await view.openSet(1);
		view.typeReply(1, 'One.');
		state.hold = 'mail-replyset-update';
		const saving = view.saveReply(1);
		state.hold = null;
		await view.openSet(2);
		shown.now = ok(replysetData(1, 5, [{ reply: 1, text: 'One.' }, ...written(2, 2)]));
		await view.openSet(1);
		expect(view.replies[0]?.text).toBe('One.');
		held.shift()?.(failed('MOUNT_TIMEOUT'));
		await saving;
		// The draft it submitted went with the other set: nothing is said beside the editor, nor beside a new edit.
		expect(view.notice).toBeNull();
		view.typeReply(1, 'New.');
		expect(view.notice).toBeNull();
		expect(await view.saveReply(1)).toBe(true);
		expect(named('mail-replyset-update').at(-1)?.input).toMatchObject({
			revision: 5,
			text: 'New.',
		});

		// Kept apart once a read showed the reply sent, the same draft is still said lost.
		const kept = viewOf();
		await kept.view.openSet(1);
		kept.view.typeReply(1, 'One.');
		kept.state.hold = 'mail-replyset-update';
		const keptSaving = kept.view.saveReply(1);
		kept.state.hold = null;
		kept.shown.now = ok(
			replysetData(1, 5, [{ reply: 1, text: 'Yes.', state: 'sent' }, ...written(2, 2)])
		);
		await kept.view.openSet(1);
		kept.held.shift()?.(failed('MOUNT_TIMEOUT'));
		await keptSaving;
		expect(kept.view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
	});
});

describe('V9: a Save’s outcome beside another draft’s lost Save (F7k re-check 48)', () => {
	it('recheck 308: says the other draft’s lost Save again once this Save succeeds', async () => {
		const { view, shown } = viewOf({
			'mail-replyset-update': [
				failed('MOUNT_TIMEOUT'),
				ok(
					replysetData(1, 5, [
						{ reply: 1, text: 'Yes.' },
						{ reply: 2, text: 'Two.' },
					])
				),
			],
		});
		await view.openSet(1);
		view.typeReply(1, 'One.');
		await view.saveReply(1);
		expect(view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
		view.typeReply(2, 'Two.');
		shown.now = ok(
			replysetData(1, 5, [
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, text: 'Two.' },
			])
		);
		expect(await view.saveReply(2)).toBe(true);
		// Reply 1's draft is still kept, its Save's outcome still not known: said without reopening the set.
		expect(view.replies[0]?.text).toBe('One.');
		expect(view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
	});
});

describe('V9: a success it cannot use (F7k re-check 48)', () => {
	it('recheck 309: is dated on the list, detail and preview paths, with what to do', async () => {
		// The list.
		const listed = viewOf({ 'mail-replyset-list': [ok({ replysets: 'none', nextCursor: null })] });
		await listed.view.openList();
		expect(listed.view.notice?.text).toBe(`${NONE} Try again`);
		// The set's detail.
		const read = viewOf();
		read.shown.now = ok({});
		await read.view.openSet(1);
		expect(read.view.notice?.text).toBe(`${NONE} Try again`);
		// A preview with nothing in it, one of another set, and one a fresh read disagrees with: each dated by the preview's
		// answer, not by the read five minutes later (finding 314).
		for (const preview of [
			ok({}),
			ok(partPreview(2, 4, written(2))),
			ok(
				partPreview(
					1,
					4,
					written(2).map((reply) => ({ ...reply, text: 'Other.' }))
				)
			),
		]) {
			const checked = viewOf({ 'mail-replyset-part-preview': [preview] });
			await checked.view.openSet(1);
			checked.clock.after = LATER;
			await previewIds(checked.view, [1, 2]);
			expect(checked.clock.now).toBe(LATER);
			expect(refusedPreviewText(checked.view)).toBe(
				`Loam didn’t get a usable answer from Mail at ${clockOf(AT, LATER)}. Try checking again`
			);
			expect(refusedPreviewText(checked.view)).not.toContain(clockOf(LATER, LATER));
		}
	});
});
