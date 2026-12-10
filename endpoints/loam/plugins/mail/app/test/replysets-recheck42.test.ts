/**
 * V9 under the dated reads (F7k re-check 42, step F7k, #4308): findings 285 to 288, each named `recheck N:` so one `-t`
 * pattern selects it. None needs Mail or Loam to answer wrongly. Findings 277 to 284, of a set made anew under its id
 * when Mail's database is replaced from outside, are left to #4453.
 */

import { describe, expect, it } from 'vitest';
import { LOAM_CODES, MAIL_CODES, RUNTIME_CODES } from '../src/replyset-codes.js';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { loamSources, mailSources, REFUSED_BEFORE_WRITING } from './replyset-code-sources.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, choosableIds, outcomeNoticeText, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const AT = new Date(2026, 11, 6, 10, 0).getTime();

/** Set `id` as the list reads it, at revision 4, nothing sent. */
const row = (id: number) => ({
	id,
	revision: 4,
	state: 'open',
	account: 1,
	story: null,
	totalReplies: 3,
	readyReplies: 3,
	sentReplies: 0,
	createdAt: 1_764_800_000_000,
	updatedAt: 1_764_800_000_004,
});

/** V9 on a scripted client and the test's clock, Mail's set and list as `mail` says. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: { now: Answer; list: Answer } = {
		now: ok(three),
		list: ok({ replysets: [row(1)], nextCursor: null }),
	};
	const answer = (each: Answer, input: Record<string, unknown>) =>
		typeof each === 'function' ? each(input) : each;
	const script = scripted({
		'mail-replyset-show': [(input) => answer(mail.now, input)],
		'mail-replyset-list': [(input) => answer(mail.list, input)],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
		...answers,
	});
	const clock = { now: AT };
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now,
		() => {}
	);
	return { ...script, view, mail, clock };
}

/** Reply 1 previewed and sent through the kit path. */
async function sendOne(view: ReplySetsView): Promise<void> {
	await previewIds(view, [1]);
	await actIds(view, [1]);
}

/** The codes Mail's engine gives, and those Loam gives a mounted call, from their sources (findings 292 and 293). */
const mailCodes = mailSources().codes;
const loamCodes = loamSources().codes;
/** The AFD runtime's codes, which each side's runtime gives. */
const runtime = new Set([
	'VALIDATION_ERROR',
	'COMMAND_NOT_FOUND',
	'INTERNAL_ERROR',
	'COMMAND_EXECUTION_ERROR',
]);
const lost = new Set([
	'MOUNT_UNREACHABLE',
	'MOUNT_TIMEOUT',
	'MOUNT_RESULT_INVALID',
	'MOUNT_NOT_AFD',
	'CALL_ABORTED',
]);
/** Who gave `code`, from the sources alone. */
const whose = (code: string): 'Mail' | 'Loam' | null => {
	const mail = mailCodes.has(code) && !runtime.has(code);
	const loam = loamCodes.has(code) && !runtime.has(code);
	return mail === loam ? null : mail ? 'Mail' : 'Loam';
};

describe('V9: a decline Loam answers again (F7k re-check 42)', () => {
	it('recheck 285: a decline is dated by Loam’s report, and by the person’s answer only when Loam gives it', async () => {
		const { view, clock } = viewOf({
			'mail-replyset-part-send': [
				failed('CONFIRMATION_DECLINED', 'declined'),
				// Within the decline window Loam answers again with the earlier decline, asking nothing.
				failed('CONFIRMATION_DECLINED', 'declined'),
				failed('CONFIRMATION_DECLINED', 'declined', { details: { answeredAt: AT - 60_000 } }),
			],
		});
		await view.openSet(1);
		await sendOne(view);
		clock.now = AT + 60_000;
		await sendOne(view);
		const said = outcomeNoticeText(view) ?? '';
		expect(said).not.toMatch(/declined this send in Loam at/);
		expect(said).toBe(
			`Loam reported at ${clockOf(AT + 60_000, clock.now)} that this send was declined. Nothing was sent`
		);
		// Loam gives the answer's time: the person's decline is said at it, not at the send's.
		clock.now = AT + 120_000;
		await sendOne(view);
		expect(outcomeNoticeText(view)).toBe(
			`You declined this send in Loam at ${clockOf(AT - 60_000, clock.now)}. Nothing was sent`
		);
	});
});

describe('V9: who gave a code (F7k re-check 42)', () => {
	it('recheck 286: Send and Cancel name Mail only for its own codes, Loam for its own, and neither otherwise', async () => {
		expect(loamCodes.has('PROJECT_ARCHIVED') && loamCodes.has('UNAUTHORIZED')).toBe(true);
		expect(mailCodes.has('REPLYSET_CHANGED') && mailCodes.has('STORE_FAILED')).toBe(true);
		// The app's lists are the sources' exactly, in both directions, for each owner and for the codes both give: a
		// code added to one list alone, or left out of it, fails here (F7k re-check 44, finding 297).
		const sorted = (codes: Iterable<string>) => [...codes].sort();
		const both = (one: ReadonlySet<string>, other: ReadonlySet<string>) =>
			sorted([...one].filter((code) => other.has(code)));
		expect(sorted(MAIL_CODES)).toEqual(sorted(mailCodes));
		expect(sorted(LOAM_CODES)).toEqual(sorted(loamCodes));
		expect(sorted(RUNTIME_CODES)).toEqual(sorted(runtime));
		expect(both(MAIL_CODES, LOAM_CODES)).toEqual(both(mailCodes, loamCodes));
		expect(both(mailCodes, loamCodes)).toEqual([
			'COMMAND_NOT_FOUND',
			'NOT_FOUND',
			'OUTPUT_BUDGET_EXCEEDED',
			'UNAUTHORIZED',
		]);
		const codes = [...new Set([...mailCodes, ...loamCodes, 'SOMETHING_NEW'])].sort();
		const wrong: string[] = [];
		for (const code of codes) {
			const who = whose(code);
			// The send: its answer said at once, by who gave it.
			if (!lost.has(code) && !code.startsWith('CONFIRMATION_')) {
				const shown = viewOf({ 'mail-replyset-part-send': [failed(code, 'It stopped')] });
				await shown.view.openSet(1);
				await sendOne(shown.view);
				const said = outcomeNoticeText(shown.view) ?? '';
				const want =
					who === null
						? new RegExp(`^The send returned ${code} at `)
						: new RegExp(`^${who} (refused|reported) at `);
				if (!want.test(said) || (who !== 'Mail' && said.includes("Mail couldn't")))
					wrong.push(`send ${code}: ${said}`);
			}
			// Cancel: its refusal, unless it is a lost answer or a conflict, said by who gave it.
			if (lost.has(code) || code === 'REPLYSET_CHANGED') continue;
			const asked = viewOf({
				'mail-replyset-part-send': [
					failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
				],
				'mail-replyset-update': [failed(code, 'It stopped')],
			});
			await asked.view.openSet(1);
			await sendOne(asked.view);
			if (!asked.view.canCancel) {
				wrong.push(`cancel ${code}: not offered`);
				continue;
			}
			// Read while the read after it fails: a Cancel of unknown outcome is said only until a read shows the set, and
			// says what was said then all the same (F7k re-check 45, finding 298).
			asked.mail.now = failed('MOUNT_UNREACHABLE');
			await asked.view.cancelSend();
			const said = asked.view.notice?.text ?? '';
			const unknown = !REFUSED_BEFORE_WRITING.has(code); // The test's own list (finding 302).
			if (
				unknown &&
				(asked.view.notice?.tone !== 'info' || !said.endsWith('. Check again to see the set'))
			)
				wrong.push(`cancel ${code}, of unknown outcome: ${said}`);
			const ok =
				who === 'Mail'
					? /^Mail said at /.test(said)
					: who === 'Loam'
						? /^Loam said at /.test(said)
						: new RegExp(`^The answer at .+ was ${code}: `).test(said);
			if (!ok || (who !== 'Mail' && said.includes("Mail couldn't")))
				wrong.push(`cancel ${code}: ${said}`);
		}
		expect(wrong).toEqual([]);
	});
});

describe('V9: the empty list after a failed read (F7k re-check 42)', () => {
	it('recheck 287: no reply sets is said only while the latest read succeeded and found none', async () => {
		const { view, mail } = viewOf();
		mail.list = ok({ replysets: [], nextCursor: null });
		await view.openList();
		expect(view.empty).toBe(true);
		mail.list = failed('MOUNT_TIMEOUT');
		await view.retry();
		expect(view.notice).not.toBeNull();
		expect(view.empty).toBe(false);
		mail.list = ok({ replysets: [], nextCursor: null });
		await view.retry();
		expect(view.empty).toBe(true);
	});
});

describe('V9: a reply of Mail’s whitespace alone (F7k re-check 42)', () => {
	it('recheck 288: neither its checkbox nor choosing it takes a reply with no text as Mail counts it', async () => {
		const { view, mail } = viewOf();
		// Mail counts U+0085 as whitespace, as JavaScript's trim does not: two written, as Mail's read says.
		const first = replysetData(1, 4, [{ reply: 1, text: '\u0085' }, ...written(2, 2)]);
		first.replyset.readyReplies = 2;
		mail.now = ok(first);
		await view.openSet(1);
		expect(view.replies[0]?.written).toBe(false);
		expect(view.replies[0]?.choosable).toBe(false);
		expect(view.batch?.items[0]?.choosable).toBe(false);
		expect(choosableIds(view)).toEqual([2, 3]);
		// One whose text a newer read shows gone as Mail counts it is no longer choosable.
		const later = replysetData(1, 5, [
			{ reply: 1, text: '\u0085' },
			{ reply: 2, text: '\u0085' },
			...written(1, 3),
		]);
		later.replyset.readyReplies = 1;
		mail.now = ok(later);
		await view.refresh();
		expect(choosableIds(view)).toEqual([3]);
	});
});
