/**
 * V9 under the dated reads (F7k re-check 46, step F7k, #4308): findings 300 and 301, each named `recheck N:` so one `-t`
 * pattern selects it. A change whose answer arrived but could not be used is never said as one Mail did not answer, on
 * create, Save, Cancel and Send; and a lost Save's notice stays with the draft whose Save it was. Finding 302 is the
 * literal expectations of `replysets-recheck42.test.ts`, `replysets-recheck44.test.ts` and `replysets-recheck45.test.ts`.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { LOST_SAVE_AT } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, lastPreview, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const three = replysetData(1, 4, written(3));
const AT = new Date(2026, 11, 6, 10, 0).getTime();
const WHEN = clockOf(AT, AT);
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const MADE = 'The reply set may have been made. Check Reply sets before trying again';
const SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';

/** V9 on a scripted client and the test's clock; each read of set 1 answers `shown.now`. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const shown: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => shown.now],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		...answers,
	});
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => AT,
		() => {}
	);
	return { ...script, view, shown };
}

/** A create answered `made`: the text and tone of its failure. */
async function created(made: CommandResult<unknown>) {
	const { view } = viewOf({ 'mail-replyset-create': [made] });
	const result = await view.create({ story: 7 });
	const failure = result && 'failure' in result ? result.failure : null;
	return [failure?.text, failure?.tone, failure?.offer];
}

/** A Save of reply 1 answered `saved`: the text and tone of its notice. */
async function saved(answer: CommandResult<unknown>) {
	const { view } = viewOf({ 'mail-replyset-update': [answer] });
	await view.openSet(1);
	view.typeReply(1, 'Mine.');
	await view.saveReply(1);
	return [view.notice?.text, view.notice?.tone];
}

/** A Cancel answered `cancelled`, read while the read after it fails: the text and tone of its notice. */
async function cancelled(answer: CommandResult<unknown>) {
	const { view, shown } = viewOf({
		'mail-replyset-part-send': [inbox],
		'mail-replyset-update': [answer],
	});
	await view.openSet(1);
	await previewIds(view, [1, 2]);
	await actIds(view, [1, 2]);
	expect(view.canCancel).toBe(true);
	shown.now = failed('MOUNT_UNREACHABLE');
	await view.cancelSend();
	return [view.notice?.text, view.notice?.tone];
}

/** A send answered `sent`, read while the read after it fails: the text of its notice. */
async function sent(answer: CommandResult<unknown>) {
	const { view, shown } = viewOf({ 'mail-replyset-part-send': [answer] });
	await view.openSet(1);
	await previewIds(view, [1, 2]);
	const got = lastPreview(view);
	expect(got && 'raw' in got).toBe(true);
	shown.now = failed('MOUNT_UNREACHABLE');
	await actIds(view, [1, 2]);
	return outcomeNoticeText(view);
}

describe('V9: an answer that arrived but could not be used (F7k re-check 46)', () => {
	it('recheck 300: is never said as one Mail did not give, on create, Save, Cancel and Send', async () => {
		// Since re-check 47 (finding 303), whether an answer came back or not is said alike: neither is claimed.
		const unread = `Loam didn’t get a usable answer from Mail at ${WHEN}.`;
		// Mail answered, and Loam could not take its answer: over the relay's size, outside the protocol, no CommandResult.
		for (const code of ['MOUNT_RESULT_INVALID', 'MOUNT_NOT_AFD']) {
			expect(await created(failed(code)), code).toEqual([`${unread} ${MADE}`, 'info', 'replysets']);
			expect(await saved(failed(code)), code).toEqual([`Reply 1: ${unread} ${SAVE}`, 'info']);
			expect(await cancelled(failed(code)), code).toEqual([
				`${unread} Check again to see the set`,
				'info',
			]);
			expect(await sent(failed(code)), code).toBe(`${unread} Check again to see the set`);
		}
		// A success without the set is an answer not read too.
		expect(await created(ok({}))).toEqual([`${unread} ${MADE}`, 'info', 'replysets']);
		expect(await saved(ok({}))).toEqual([`Reply 1: ${unread} ${SAVE}`, 'info']);
		// No answer arrived: the connection, the deadline, or the call aborted.
		for (const code of ['MOUNT_UNREACHABLE', 'MOUNT_TIMEOUT', 'CALL_ABORTED']) {
			expect(await created(failed(code)), code).toEqual([`${unread} ${MADE}`, 'info', 'replysets']);
			expect(await saved(failed(code)), code).toEqual([`Reply 1: ${unread} ${SAVE}`, 'info']);
			expect(await cancelled(failed(code)), code).toEqual([
				`${unread} Check again to see the set`,
				'info',
			]);
			expect(await sent(failed(code)), code).toBe(`${unread} Check again to see the set`);
		}
	});
});

describe('V9: a lost Save’s notice on reopening (F7k re-check 46)', () => {
	it('recheck 301: stays with the draft whose Save it was, and goes with it', async () => {
		const savedTwo = replysetData(1, 5, [
			...written(1),
			{ reply: 2, text: 'Two.', differs: true },
			...written(1, 3),
		]);
		const { view } = viewOf({
			'mail-replyset-update': [
				failed('MOUNT_TIMEOUT'),
				failed('STORE_FAILED', 'disk full'),
				ok(savedTwo),
			],
		});
		await view.openSet(1);
		// Reply 1's Save gets no answer; reply 2's is answered STORE_FAILED, then saved on trying again.
		view.typeReply(1, 'One.');
		await view.saveReply(1);
		view.typeReply(2, 'Two.');
		await view.saveReply(2);
		expect(view.notice?.text).toMatch(/\(STORE_FAILED\)\. Whether this was saved is not known/);
		expect(await view.saveReply(2)).toBe(true);
		// Reopened: reply 1's lost Save is said, never reply 2's answer, which went with its draft.
		await view.openList();
		await view.openSet(1);
		expect(view.notice?.text).toMatch(LOST_SAVE_AT); // Reply 1's own (finding 303's wording).
	});
});
