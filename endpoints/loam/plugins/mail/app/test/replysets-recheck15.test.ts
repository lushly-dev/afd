/**
 * V9 under revision fencing, Astra's re-check 15 (step F7k, #4308): findings 103 to 107, each named `recheck N:` so one
 * `-t` pattern selects it. The draft rule: a draft goes only by a successful Save of its fields or the person's discard.
 * No read, text match or reopening of the same set lets one go, and a reply Mail shows sent keeps its draft apart, to
 * compare with Sent. Reads of one revision are ordered by when they began, never by the newest begun at any revision.
 *
 * Re-check 40 (the owner's dated reads) replaced the fences, marks, sticky sent and budgets these tests were written
 * against: each test kept keeps its `recheck N:` name and checks its harm under the contract at the top of
 * `replyset-sending.ts`, and `replysets-dated.test.ts` checks the rule itself.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { ReplySetsView } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const lost = failed('MOUNT_UNREACHABLE');
const quiet = ok({ outbound: { sending: 0, unknown: 0, unknownSends: [] } });
const keptLabel = (reply: number) =>
	`Your text for reply ${reply} (Mail sent its saved version; compare in Sent)`;
/** Replies 1 and 2 sent with the bodies Mail held before any Save. */
const bothSent = replysetData(
	1,
	6,
	[
		{ reply: 1, state: 'sent', text: 'Yes.' },
		{ reply: 2, state: 'sent', text: 'Yes.' },
		...written(1, 3),
	],
	{ state: 'partial' }
);

/** V9 showing set 1 at revision 4, each read of the set answering with `mail.now`. */
async function opened(answers: Record<string, Answer[]>) {
	const mail: { now: CommandResult<unknown> } = { now: ok(three) };
	const script = scripted({
		'mail-replyset-show': [() => mail.now],
		'mail-status': [quiet],
		...answers,
	});
	const view = new ReplySetsView(script.client);
	await view.openSet(1);
	return { ...script, view, mail };
}

describe('V9: the writing kept apart stays (F7k re-check 15)', () => {
	it('recheck 103: reopening the same set keeps a sent reply’s draft kept apart', async () => {
		const { view, mail } = await opened({ 'mail-replyset-update': [lost] });
		view.typeReply(1, 'Mine.');
		mail.now = ok(bothSent);
		expect(await view.saveReply(1)).toBe(false);
		expect(view.unsent.map((row) => row.text)).toEqual(['Mine.']);
		// Away and back to the same set: nothing but the person's discard lets it go.
		view.close();
		await view.openSet(1);
		expect(view.unsent.map((row) => row.text)).toEqual(['Mine.']);
		expect(view.unsent).toEqual([{ label: keptLabel(1), text: 'Mine.' }]);
		view.discardUnsent();
		expect(view.unsent).toEqual([]);
	});
});

describe('V9: no read removes a draft (F7k re-check 15)', () => {
	it('recheck 104: a send-status read showing the reply sent keeps the latest wording', async () => {
		const { view, mail, named } = await opened({
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1, 2)))],
			'mail-replyset-part-send': [lost],
			'mail-replyset-update': [lost],
		});
		// Reply 2 is sent and its answer lost, so a refresh's checks read the set for it.
		await previewIds(view, [2]);
		await actIds(view, [2]);
		view.typeReply(1, 'One.');
		mail.now = lost;
		expect(await view.saveReply(1)).toBe(false);
		view.typeReply(1, 'Two.');
		mail.now = ok(bothSent);
		const reads = named('mail-replyset-show').length;
		await view.refresh();
		expect(named('mail-replyset-show').length).toBeGreaterThan(reads);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
		expect(view.unsent).toEqual([{ label: keptLabel(1), text: 'Two.' }]);
	});

	it('recheck 105: two lost Saves keep both drafts once Mail shows both replies sent', async () => {
		const { view, mail } = await opened({ 'mail-replyset-update': [lost] });
		mail.now = lost;
		view.typeReply(1, 'One.');
		expect(await view.saveReply(1)).toBe(false);
		view.typeReply(2, 'Two.');
		expect(await view.saveReply(2)).toBe(false);
		mail.now = ok(bothSent);
		await view.retry();
		expect(view.unsent.map((row) => row.text)).toEqual(['One.', 'Two.']);
		expect(view.unsent).toEqual([
			{ label: keptLabel(1), text: 'One.' },
			{ label: keptLabel(2), text: 'Two.' },
		]);
	});
});

describe('V9: reads of one revision in the order they began (F7k re-check 15)', () => {
	it('recheck 106: of two reads at one revision, the one begun later wins whichever answers first', async () => {
		const open5 = replysetData(1, 5, written(3));
		const sending5 = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, state: 'sending', text: 'Yes.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ state: 'sending' }
		);
		const script = deferred();
		const view = new ReplySetsView(script.client);
		const opening = view.openSet(1);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opening;
		// Reads A, B and C begin in that order.
		const a = view.retry();
		await settle();
		const b = view.refresh();
		await settle();
		const c = view.retry();
		await settle();
		const [readA, readB, readC] = script.waiting('mail-replyset-show');
		expect(readC).toBeDefined();
		readC?.answer(ok(three));
		await c;
		readA?.answer(ok(open5));
		await a;
		readB?.answer(ok(sending5));
		await b;
		expect(view.set?.revision).toBe(5);
		expect(view.replies[1]?.locked).toBe(true);
		expect(view.replies[1]?.editable).toBe(false);
		expect(undated(view.replies[1]?.facts[0])).not.toBe('Not sent');
	});
});

describe('V9: "saved" only from a Save’s own answer (F7k re-check 15)', () => {
	it('recheck 107: a read holding an earlier lost Save’s text never says saved beside newer writing', async () => {
		const firstSaved = replysetData(1, 5, [
			{ reply: 1, text: 'One.' },
			{ reply: 2, text: 'Yes.' },
			{ reply: 3, text: 'Yes.' },
		]);
		const { view, mail } = await opened({ 'mail-replyset-update': [lost] });
		view.typeReply(1, 'One.');
		mail.now = lost;
		expect(await view.saveReply(1)).toBe(false);
		view.typeReply(1, 'Two.');
		mail.now = ok(firstSaved);
		await view.retry();
		expect(undated(view.outcome)).not.toBe('Reply 1 saved');
		expect(view.replies[0]?.text).toBe('Two.');
		expect(view.unsaved).toBe(true);
	});
});
