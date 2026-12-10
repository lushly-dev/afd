/**
 * V9 under the dated reads (F7k re-check 44, step F7k, #4308): findings 295 and 296, each named `recheck N:` so one `-t`
 * pattern selects it. Finding 297 is the exact comparison of the code lists in `replysets-recheck42.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { type ReplySetFields, resetReplysets, syncReplysets } from '../src/replysets-element.js';
import { loamSources, mailSources, RUNTIME_GIVEN } from './replyset-code-sources.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, outcomeNoticeText, previewIds, refusedPreviewText } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const allSent = replysetData(
	1,
	6,
	[1, 2, 3].map((reply) => ({ reply, state: 'sent', text: 'Yes.' })),
	{ state: 'sent' }
);
const AT = new Date(2026, 11, 6, 10, 0).getTime();

/** V9 on a scripted client and the test's clock, Mail's set as `mail.now` says. */
function viewOf(answers: Record<string, Answer[]> = {}, at = AT) {
	const mail: { now: Answer } = { now: ok(three) };
	const clock = { now: at };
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

/** Mail's set read a minute after the command, as `then` shows it. */
const later = (shown: ReturnType<typeof viewOf>, then: Answer, by = 60_000) => {
	shown.mail.now = (input) => {
		shown.clock.now += by;
		return typeof then === 'function' ? then(input) : then;
	};
};

describe('V9: Mail’s own refusal, and the read after it (F7k re-check 44)', () => {
	it('recheck 295: every refusal of Mail’s, on every path, is what Mail said at the time its answer arrived', async () => {
		// A Save refused as running at 10:00; the read after it, at 10:01, shows every reply sent.
		const running = viewOf({ 'mail-replyset-update': [failed('WORK_RUNNING', 'running')] });
		await running.view.openSet(1);
		running.view.typeShared('Friday instead.');
		later(running, ok(allSent));
		await running.view.saveSet();
		expect(running.clock.now).toBe(AT + 60_000);
		expect(running.view.notice?.text).toBe(
			`Mail said at ${clockOf(AT, running.clock.now)}: This is still running (WORK_RUNNING)`
		);
		// Every code of Mail's, on the list, a set's read, create, Save and the preview: none said without its time.
		const undated: string[] = [];
		const when = clockOf(AT, AT);
		// Mail's alone, from the sources, never from the app's own list (finding 302).
		const loam = loamSources().codes;
		const mailOnly = [...mailSources().codes].filter(
			(each) => !loam.has(each) && !RUNTIME_GIVEN.has(each)
		);
		expect(mailOnly).toContain('WORK_RUNNING');
		for (const code of mailOnly) {
			const refused = failed(code, 'Mail said no');
			const list = viewOf({ 'mail-replyset-list': [refused] });
			await list.view.openList();
			const detail = viewOf();
			detail.mail.now = refused;
			await detail.view.openSet(1);
			const create = viewOf({ 'mail-replyset-create': [refused] });
			const made = await create.view.create({ story: 7 });
			const save = viewOf({ 'mail-replyset-update': [refused] });
			await save.view.openSet(1);
			save.view.typeReply(1, 'Mine');
			await save.view.saveReply(1);
			const preview = viewOf({ 'mail-replyset-part-preview': [refused] });
			await preview.view.openSet(1);
			await previewIds(preview.view, [1, 2]);
			const said = {
				list: list.view.notice?.text,
				detail: detail.view.notice?.text,
				create: made && 'failure' in made ? made.failure.text : undefined,
				save: save.view.notice?.text,
				preview: refusedPreviewText(preview.view) ?? undefined,
			};
			// A Save of unknown outcome is said after the field it was for (finding 311); a refusal before writing is not.
			for (const [path, text] of Object.entries(said))
				if (
					!(path === 'save' ? text?.replace(/^Reply 1: /, '') : text)?.startsWith(
						`Mail said at ${when}`
					)
				)
					undated.push(`${path} ${code}: ${text}`);
		}
		expect(undated).toEqual([]);
	});
});

describe('V9: a refusal from before midnight (F7k re-check 44)', () => {
	it('recheck 296: is said with its date once shown after midnight, and again as the status tick passes it', async () => {
		const late = new Date(2026, 11, 6, 23, 59).getTime();
		const save = viewOf(
			{ 'mail-replyset-update': [failed('WORKSPACE_NOT_MEMBER', 'Ask an owner')] },
			late
		);
		await save.view.openSet(1);
		save.view.typeShared('Friday instead.');
		// Refused at 11:59 PM; the read after it ends past midnight, and the notice is first shown then.
		later(save, ok(three), 2 * 60_000);
		await save.view.saveSet();
		// Its time is said as from yesterday: with its date, against the time it is shown.
		const yesterday = ` at ${clockOf(late, save.clock.now)}: `;
		expect(yesterday).toMatch(/2026/);
		expect(save.view.notice?.text).toContain(yesterday);

		// The send's own result too.
		const send = viewOf({ 'mail-replyset-part-send': [failed('STORE_FAILED', 'disk')] }, late);
		await send.view.openSet(1);
		await previewIds(send.view, [1]);
		await actIds(send.view, [1]);
		send.clock.now = new Date(2026, 11, 7, 0, 1).getTime();
		expect(outcomeNoticeText(send.view)).toContain(` at ${clockOf(late, send.clock.now)}: `);
		// Said on screen before midnight, and the status tick after it: the element takes the date then.
		const preview = viewOf({ 'mail-replyset-part-preview': [failed('PREVIEW_CHANGED')] }, late);
		await preview.view.openSet(1);
		await previewIds(preview.view, [1]);
		const host = {} as ReplySetFields;
		resetReplysets(host);
		let shape = syncReplysets(host, preview.view, '');
		const previewRefused = () => {
			const last = host.replysetBatchPreviews.at(-1);
			return last && 'refused' in last ? last.refused.text : '';
		};
		expect(previewRefused()).toContain(` at ${clockOf(late, late)}: `);
		preview.clock.now = new Date(2026, 11, 7, 0, 1).getTime();
		shape = syncReplysets(host, preview.view, shape);
		expect(previewRefused()).toContain(` at ${clockOf(late, preview.clock.now)}: `);
	});
});
