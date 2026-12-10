/**
 * V9 under the dated reads (F7k re-check 43, step F7k, #4308): findings 289 to 292, each named `recheck N:` so one `-t`
 * pattern selects it. None needs Mail or Loam to answer wrongly. Findings 293 and 294 are in the tests themselves.
 */

import { describe, expect, it } from 'vitest';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { loamSources, mailSources } from './replyset-code-sources.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, outcomeNoticeText, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const AT = new Date(2026, 11, 6, 10, 0).getTime();

/** V9 on a scripted client and the test's clock, Mail's set as `mail.now` says. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const mail: { now: Answer } = { now: ok(three) };
	const clock = { now: AT };
	const script = scripted({
		'mail-replyset-show': [
			(input) => (typeof mail.now === 'function' ? mail.now(input) : mail.now),
		],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		'mail-replyset-part-preview': [
			(input) => ok(partPreview(input.replyset as number, 4, written(1))),
		],
		'mail-status': [ok(statusOf([1, 10]))],
		...answers,
	});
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

/** A view whose send waits in Loam's inbox, so Cancel is offered; Cancel's change answers `cancelled`. */
async function waiting(cancelled: Answer) {
	const shown = viewOf({
		'mail-replyset-part-send': [
			failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } }),
		],
		'mail-replyset-update': [cancelled],
	});
	await shown.view.openSet(1);
	await sendOne(shown.view);
	expect(shown.view.canCancel).toBe(true);
	return shown;
}

describe('V9: a change refused, and the read after it (F7k re-check 43)', () => {
	it('recheck 289: Save and Cancel date a refusal by when Mail answered, never by the read after it', async () => {
		const saving = viewOf({
			'mail-replyset-update': [failed('WORKSPACE_NOT_MEMBER', 'Ask an owner to invite you')],
		});
		await saving.view.openSet(1);
		saving.view.typeShared('Friday instead.');
		// The read after the refusal ends a minute later.
		saving.mail.now = () => {
			saving.clock.now += 60_000;
			return ok(three);
		};
		expect(await saving.view.saveSet()).toBe(false);
		expect(saving.clock.now).toBe(AT + 60_000);
		expect(saving.view.notice?.text).toBe(
			`Loam said at ${clockOf(AT, saving.clock.now)}: Ask an owner to invite you (WORKSPACE_NOT_MEMBER)`
		);

		const cancelling = await waiting(failed('PROJECT_ARCHIVED', 'Restore the project'));
		cancelling.mail.now = () => {
			cancelling.clock.now += 60_000;
			return ok(three);
		};
		await cancelling.view.cancelSend();
		expect(cancelling.view.notice?.text).toBe(
			`Loam said at ${clockOf(AT, cancelling.clock.now)}: Restore the project (PROJECT_ARCHIVED)`
		);
	});
});

describe('V9: a refusal Loam gives, on every path (F7k re-check 43)', () => {
	it('recheck 290: the list, a set’s read, create, Save, the preview, Send and Cancel never say Mail for it', async () => {
		const code = 'WORKSPACE_NOT_MEMBER';
		const refused = failed(code, 'Ask an owner to invite you');
		const said: Record<string, string> = {};

		const list = viewOf({ 'mail-replyset-list': [refused] });
		await list.view.openList();
		said.list = list.view.notice?.text ?? '';

		const detail = viewOf();
		detail.mail.now = refused;
		await detail.view.openSet(1);
		said.detail = detail.view.notice?.text ?? '';

		const create = viewOf({ 'mail-replyset-create': [refused] });
		const made = await create.view.create({ story: 7 });
		said.create = made && 'failure' in made ? made.failure.text : '';

		const save = viewOf({ 'mail-replyset-update': [refused] });
		await save.view.openSet(1);
		save.view.typeShared('Friday instead.');
		await save.view.saveSet();
		said.save = save.view.notice?.text ?? '';

		const preview = viewOf({ 'mail-replyset-part-preview': [refused] });
		await preview.view.openSet(1);
		await previewIds(preview.view, [1]);
		said.preview = refusedPreviewText(preview.view) ?? '';

		const send = viewOf({ 'mail-replyset-part-send': [refused] });
		await send.view.openSet(1);
		await sendOne(send.view);
		said.send = outcomeNoticeText(send.view) ?? '';

		const cancel = await waiting(refused);
		await cancel.view.cancelSend();
		said.cancel = cancel.view.notice?.text ?? '';

		for (const [path, text] of Object.entries(said)) {
			expect(text, path).not.toBe('');
			expect(text, path).not.toMatch(/\bMail\b/);
			expect(text, path).toMatch(/^Loam /);
		}
	});
});

describe('V9: a code in a family Loam uses, that Loam does not give (F7k re-check 43)', () => {
	it('recheck 291: is said naming neither Mail nor Loam', async () => {
		const code = 'PROJECT_UNRECOGNIZED_CODE';
		const send = viewOf({ 'mail-replyset-part-send': [failed(code, 'Something else')] });
		await send.view.openSet(1);
		await sendOne(send.view);
		expect(outcomeNoticeText(send.view)).toBe(
			`The send returned ${code} at ${clockOf(AT, AT)}: Something else`
		);
		const detail = viewOf();
		detail.mail.now = failed(code, 'Something else');
		await detail.view.openSet(1);
		expect(detail.view.notice?.text).toBe(
			`The answer at ${clockOf(AT, AT)} was ${code}: Something else`
		);
	});
});

describe('V9: codes Mail and Loam both give (F7k re-check 43)', () => {
	it('recheck 292: are found in both sources and said naming neither', async () => {
		const mail = mailSources();
		const loam = loamSources();
		// Every kind of source is read, so the walk cannot pass on nothing.
		for (const [kind, count] of Object.entries({ ...mail.counts, ...loam.counts }))
			expect(count, kind).toBeGreaterThan(0);
		expect([...mail.codes].filter((code) => code.startsWith('unresolved'))).toEqual([]);
		for (const code of ['UNAUTHORIZED', 'OUTPUT_BUDGET_EXCEEDED']) {
			expect(mail.codes.has(code), code).toBe(true);
			expect(loam.codes.has(code), code).toBe(true);
			const send = viewOf({ 'mail-replyset-part-send': [failed(code, 'Not now')] });
			await send.view.openSet(1);
			await sendOne(send.view);
			expect(outcomeNoticeText(send.view)).toBe(
				`The send returned ${code} at ${clockOf(AT, AT)}: Not now`
			);
			// Neither proves nothing was written: said as of unknown outcome, read while the read after it fails (298).
			const cancel = await waiting(failed(code, 'Not now'));
			cancel.mail.now = failed('MOUNT_UNREACHABLE');
			await cancel.view.cancelSend();
			expect(cancel.view.notice?.text).toBe(
				`The answer at ${clockOf(AT, AT)} was ${code}: Not now. Check again to see the set`
			);
		}
	});
});
