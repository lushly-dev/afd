/**
 * V9's lost Saves by field, a Cancel's notice against the read after it, and an empty preview (F7k re-check 49, step
 * F7k, #4308): findings 311 to 313, each named `recheck N:` so one `-t` pattern selects it. A lost Save's outcome belongs
 * to each field it submitted and is said, naming the field, only while that field is still what was submitted; a
 * Cancel's notice goes once an accepted read shows another revision; and a success with no preview is no preview,
 * whatever code it carries. Finding 314 is `recheck 309:` in `replysets-recheck48.test.ts`.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Thursday.' };
const asked = { questions: [question], sharedText: 'Hello.' };
const four = replysetData(1, 4, written(3), asked);
const other = replysetData(2, 1, written(2));
const AT = new Date(2026, 11, 6, 10, 0).getTime();
const NONE = `Loam didn’t get a usable answer from Mail at ${clockOf(AT, AT)}.`;
const SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });

/** Let every answer already given run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** V9 on a scripted client and the test's clock; set 1's reads answer `shown.now`, and each command held waits. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const shown: { now: CommandResult<unknown> } = { now: ok(four) };
	const script = scripted({
		'mail-replyset-show': [(input) => (input.replyset === 2 ? ok(other) : shown.now)],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	const held: Array<{ name: string; answer: (result: CommandResult<unknown>) => void }> = [];
	const hold = new Set<string>();
	const client: MailClient = {
		call<T>(name: string, input?: unknown) {
			if (hold.has(name))
				return new Promise<CommandResult<T>>((resolve) => {
					held.push({ name, answer: (result) => resolve(result as CommandResult<T>) });
				});
			return script.client.call<T>(name, input);
		},
	};
	/** Answers the first call still held of `name`. */
	const release = (name: string, result: CommandResult<unknown>) => {
		const index = held.findIndex((each) => each.name === name);
		const [call] = held.splice(index, 1);
		call?.answer(result);
	};
	const view = new ReplySetsView(
		client,
		() => {},
		() => AT,
		() => {}
	);
	return { ...script, view, shown, hold, held, release };
}

describe('V9: a lost Save’s outcome, by field (F7k re-check 49)', () => {
	it('recheck 311: is said only for each field still as submitted, naming it, never beside one never submitted', async () => {
		// The shared text's Save times out; the person answers question 9, reverts the shared text and saves reply 2.
		const saved = replysetData(
			1,
			5,
			[{ reply: 1, text: 'Yes.' }, { reply: 2, text: 'Two.' }, ...written(1, 3)],
			asked
		);
		const first = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT'), ok(saved)] });
		await first.view.openSet(1);
		first.view.typeShared('Ours.');
		expect(await first.view.saveSet()).toBe(false);
		expect(first.view.notice?.text).toBe(`Shared text: ${NONE} ${SAVE}`);
		first.view.typeAnswer(9, 'Friday.');
		first.view.typeShared('Hello.');
		expect(first.view.notice).toBeNull();
		first.view.typeReply(2, 'Two.');
		first.shown.now = ok(saved);
		expect(await first.view.saveReply(2)).toBe(true);
		// The answer was never submitted: nothing is said of it, and it is still typed.
		expect(first.view.notice).toBeNull();
		expect(first.view.questions[0]?.answer).toBe('Friday.');

		// Two fields in one Save: each keeps its own outcome, and only the one still as submitted is said.
		const both = viewOf({ 'mail-replyset-update': [failed('MOUNT_TIMEOUT')] });
		await both.view.openSet(1);
		both.view.typeShared('Ours.');
		both.view.typeAnswer(9, 'Friday.');
		expect(await both.view.saveSet()).toBe(false);
		expect(both.view.notice?.text).toBe(`Shared text and answer to question 9: ${NONE} ${SAVE}`);
		both.view.typeShared('Hello.');
		expect(both.view.notice?.text).toBe(`Answer to question 9: ${NONE} ${SAVE}`);
		// Typed back to what was submitted, on the same base: its outcome is said again, which is true.
		both.view.typeShared('Ours.');
		expect(both.view.notice?.text).toBe(`Shared text and answer to question 9: ${NONE} ${SAVE}`);
		both.view.typeAnswer(9, 'Thursday.');
		expect(both.view.notice?.text).toBe(`Shared text: ${NONE} ${SAVE}`);
		both.view.typeShared('Hello.');
		expect(both.view.notice).toBeNull();

		// A reply's text kept apart once a read showed it sent is still the field as submitted.
		const kept = viewOf();
		await kept.view.openSet(1);
		kept.view.typeReply(1, 'One.');
		kept.hold.add('mail-replyset-update');
		const saving = kept.view.saveReply(1);
		kept.hold.clear();
		kept.shown.now = ok(
			replysetData(1, 5, [{ reply: 1, text: 'Yes.', state: 'sent' }, ...written(2, 2)], asked)
		);
		await kept.view.openSet(1);
		kept.release('mail-replyset-update', failed('MOUNT_TIMEOUT'));
		await saving;
		expect(kept.view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
	});
});

describe('V9: a lost Cancel’s notice and the reads after it (F7k re-check 49)', () => {
	it('recheck 312: goes once an accepted read shows another revision, though Cancel’s own read again failed', async () => {
		const { view, hold, release } = viewOf({
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('MOUNT_TIMEOUT')],
		});
		await view.openSet(1);
		await previewIds(view, [1, 2]);
		await actIds(view, [1, 2]);
		expect(view.canCancel).toBe(true);
		// A refresh is in flight as the person cancels; the Cancel's answer is lost, and its read again waits.
		hold.add('mail-replyset-show');
		const refreshing = view.refresh();
		hold.add('mail-replyset-update');
		const cancelling = view.cancelSend();
		release('mail-replyset-update', failed('MOUNT_TIMEOUT'));
		await settle();
		expect(view.notice?.text).toBe(`${NONE} Check again to see the set`);
		// The refresh returns revision 5; then the Cancel's read again times out.
		release('mail-replyset-show', ok(replysetData(1, 5, written(3), asked)));
		await settle();
		release('mail-replyset-show', failed('MOUNT_TIMEOUT'));
		await Promise.all([refreshing, cancelling]);
		expect(view.set?.revision).toBe(5);
		expect(view.notice?.text ?? '').not.toMatch(/Check again to see the set/);
	});
});

describe('V9: a preview’s success with nothing in it (F7k re-check 49)', () => {
	it('recheck 313: is an answer V9 cannot use, whatever code it carries', async () => {
		const empty = {
			success: true,
			data: null,
			error: { code: 'PREVIEW_TOO_LARGE', message: 'Too large' },
		} as unknown as CommandResult<unknown>;
		const { view } = viewOf({ 'mail-replyset-part-preview': [empty] });
		await view.openSet(1);
		await previewIds(view, [1]);
		expect(refusedPreviewText(view)).toBe(`${NONE} Try checking again`);
		const got = lastPreview(view);
		expect(got && 'refused' in got ? got.kind : null).not.toBe('too-large');
	});
});
