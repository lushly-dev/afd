/**
 * V9's commands after their awaits (F7k re-check 51, step F7k, #4308): findings 319 to 321, each named `recheck N:` so
 * one `-t` pattern selects it. A command checks the ticket it took as it started after every await: once another set is
 * open it says nothing there, and a command dropped as moot leaves no progress words; and its outcome is recorded before
 * the element hears of it. `recheck 319b:` walks every command V9 has through the same race.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import type { MailClient } from '../src/reply.js';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import { MADE, partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const AT = new Date(2026, 11, 6, 10, 0).getTime();
const NONE = `Loam didn’t get a usable answer from Mail at ${clockOf(AT, AT)}.`;
const SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const four = replysetData(1, 4, written(3));
const savedOne = replysetData(1, 5, [{ reply: 1, text: 'One.' }, ...written(2, 2)]);

/** Let every answer already given run on. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * V9 on a scripted client and the test's clock. Set 1 answers `shown[1]`, set 2 its own; `holdNext` holds the next call
 * of a command (of set `replyset`, for a read) until `release` answers it. `rendered` is the notice the element heard.
 */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const shown: Record<number, CommandResult<unknown>> = {
		1: ok(four),
		2: ok(replysetData(2, 4, written(3))),
	};
	const script = scripted({
		'mail-replyset-show': [(input) => shown[input.replyset as number] ?? failed('NOT_FOUND')],
		'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		'mail-replyset-part-send': [inbox],
		'mail-replyset-update': [ok(savedOne)],
		'mail-replyset-create': [ok(replysetData(3, 1, written(1)))],
		...answers,
	});
	const holding: Array<{ name: string; replyset?: number }> = [];
	const held: Array<{ name: string; answer: (result: CommandResult<unknown>) => void }> = [];
	const client: MailClient = {
		call<T>(name: string, input?: unknown) {
			const given = (input ?? {}) as Record<string, unknown>;
			const index = holding.findIndex(
				(each) =>
					each.name === name && (each.replyset === undefined || each.replyset === given.replyset)
			);
			if (index === -1) return script.client.call<T>(name, input);
			holding.splice(index, 1);
			return new Promise<CommandResult<T>>((resolve) => {
				held.push({ name, answer: (result) => resolve(result as CommandResult<T>) });
			});
		},
	};
	const holdNext = (name: string, replyset?: number) => holding.push({ name, replyset });
	/** Answers the first call held of `name`: false when none was, as for a command that never asked. */
	const release = (name: string, result: CommandResult<unknown>): boolean => {
		const index = held.findIndex((each) => each.name === name);
		if (index === -1) return false;
		const [call] = held.splice(index, 1);
		call?.answer(result);
		return true;
	};
	const rendered: string[] = [];
	const shell: { view?: ReplySetsView } = {};
	// The follow-up reads V9 schedules, kept to run when the test says (#4466, finding 324).
	const timers: Array<() => void> = [];
	const view = new ReplySetsView(
		client,
		() => rendered.push(shell.view?.notice?.text ?? ''),
		() => AT,
		(_ms, run) => timers.push(run)
	);
	shell.view = view;
	return { ...script, view, shown, holdNext, release, rendered, timers };
}

/** What set 2's editor shows: its status and progress, notice, drafts, choice and preview. */
function editorOf(view: ReplySetsView) {
	return {
		mode: view.mode,
		set: view.set?.id,
		outcome: view.outcome,
		notice: view.notice?.text ?? null,
		replies: view.replies.map((reply) => reply.text),
		shared: view.shared,
		questions: view.questions.map((question) => question.answer),
		unsaved: view.unsaved,
		batchPreviews: view.batchPreviews,
		batchOutcomes: view.batchOutcomes,
	};
}

describe('V9: a Save whose read again lands after another set opened (F7k re-check 51)', () => {
	it('recheck 319: says nothing on the set opened since', async () => {
		const { view, shown, holdNext, release } = viewOf();
		await view.openSet(1);
		view.typeReply(1, 'One.');
		shown[1] = ok(savedOne);
		holdNext('mail-replyset-show', 1);
		const saving = view.saveReply(1);
		await settle();
		await view.openSet(2);
		const before = editorOf(view);
		release('mail-replyset-show', ok(savedOne));
		await saving;
		expect(view.outcome).not.toMatch(/saved/i);
		expect(editorOf(view)).toEqual({ ...before });
	});
});

describe('V9: a preview dropped as moot (F7k re-check 51)', () => {
	it('recheck 320: leaves no "Checking what Loam will ask you to confirm"', async () => {
		const { view, holdNext, release } = viewOf();
		await view.openSet(1);
		// A refresh in flight returns revision 5 before the preview of revision 4 answers.
		holdNext('mail-replyset-show', 1);
		const refreshing = view.refresh();
		holdNext('mail-replyset-part-preview');
		const reviewing = previewIds(view, [1, 2]);
		release('mail-replyset-show', ok(replysetData(1, 5, written(3))));
		await settle();
		release('mail-replyset-part-preview', ok(partPreview(1, 4, written(2))));
		await Promise.all([refreshing, reviewing]);
		expect(view.acting).toBe(false);
		expect(view.outcome).not.toMatch(/Checking what Loam will ask you to confirm/);
		expect(view.batchPreviews).toEqual([]);
	});
});

describe('V9: a Save’s outcome and the element (F7k re-check 51)', () => {
	it('recheck 321: is recorded before the element hears of it, while the read again waits', async () => {
		const { view, holdNext, release, rendered } = viewOf({
			'mail-replyset-update': [failed('MOUNT_TIMEOUT'), ok(savedOne)],
		});
		await view.openSet(1);
		view.typeReply(1, 'One.');
		// Lost: the element hears the field's unknown outcome while Mail is read again.
		holdNext('mail-replyset-show', 1);
		const lost = view.saveReply(1);
		await settle();
		expect(view.notice?.text).toBe(`Reply 1: ${NONE} ${SAVE}`);
		expect(rendered.at(-1)).toBe(`Reply 1: ${NONE} ${SAVE}`);
		release('mail-replyset-show', ok(four));
		await lost;
		// Saved again, Mail confirming that text: the element no longer hears it is not known.
		holdNext('mail-replyset-show', 1);
		const saved = view.saveReply(1);
		await settle();
		expect(rendered.at(-1) ?? '').not.toMatch(/not known/);
		expect(view.notice?.text ?? '').not.toMatch(/not known/);
		release('mail-replyset-show', ok(savedOne));
		expect(await saved).toBe(true);
	});
});

describe('V9: a lost Cancel and the element (#4466, finding 323)', () => {
	it('recheck 323: tells the element once before its read again', async () => {
		const { view, holdNext, release, rendered } = viewOf({
			'mail-replyset-update': [failed('MOUNT_TIMEOUT')],
		});
		await view.openSet(1);
		await previewIds(view, [1, 2]);
		await actIds(view, [1, 2]);
		holdNext('mail-replyset-show', 1);
		const from = rendered.length;
		const cancelling = view.cancelSend();
		await settle();
		const lost = view.notice?.text ?? '';
		expect(lost).toMatch(/usable answer/);
		// "Cancelling the send", then the lost Cancel once: never the same notice told twice in a row.
		expect(rendered.slice(from).filter((text) => text === lost)).toHaveLength(1);
		release('mail-replyset-show', ok(four));
		await cancelling;
	});
});

describe('V9: set 2’s own commands while set 1’s Save waits (#4466, finding 322)', () => {
	it('recheck 322: set 2 previews and sends its own replies, and set 1’s late answer leaves them as they are', async () => {
		const { view, holdNext, release, named } = viewOf({
			'mail-replyset-part-preview': [
				(input) => ok(partPreview(input.replyset as number, 4, written(2))),
			],
		});
		await view.openSet(1);
		view.typeReply(1, 'One.');
		holdNext('mail-replyset-update');
		const saving = view.saveReply(1);
		await settle();
		await view.openSet(2);
		expect(view.acting).toBe(false);
		await previewIds(view, [1, 2]);
		const preview = view.batchPreviews.at(-1);
		expect(preview !== undefined && !('refused' in preview)).toBe(true);
		await actIds(view, [1, 2]);
		expect(named('mail-replyset-part-send').map((call) => call.input)).toEqual([
			{ replyset: 2, revision: 4, createdAt: MADE, replies: [1, 2] },
		]);
		const before = editorOf(view);
		expect(view.waiting).toBe(true);
		release('mail-replyset-update', ok(savedOne));
		await saving;
		await settle();
		expect(editorOf(view)).toEqual(before);
		expect(view.waiting).toBe(true);
	});
});

describe('V9: the writing a Save keeps while two sets’ actions run (#4466, merge review)', () => {
	it('lets set 2’s writing go when its Save throws while set 1’s Save waits', async () => {
		const lost = (input: Record<string, unknown>) => {
			if (input.replyset === 2) throw new Error('the call was lost');
			return ok(savedOne);
		};
		const { view, holdNext, release } = viewOf({ 'mail-replyset-update': [lost] });
		await view.openSet(1);
		view.typeReply(1, 'One.');
		holdNext('mail-replyset-update', 1);
		const saving = view.saveReply(1);
		await settle();
		await view.openSet(2);
		view.typeReply(1, 'Two.');
		await view.saveReply(1).catch(() => false);
		await settle();
		// Set 1's Save still runs, but nothing writes to set 2, which the drafts are on: an open erasing them need not wait.
		expect(view.working).toBe(null);
		release('mail-replyset-update', ok(savedOne));
		await saving;
	});
});

/** A command of the audit list: how it is made ready on set 1, started, the call held, and the answers it is given. */
interface Command {
	name: string;
	held: string;
	/** A read held is set 1's alone; set 2's own reads are not held. */
	replyset?: number;
	prepare?: (view: ReplySetsView) => Promise<unknown> | undefined;
	start: (view: ReplySetsView) => Promise<unknown>;
	answers: CommandResult<unknown>[];
}

const reads = [ok(replysetData(1, 5, written(3))), failed('MOUNT_TIMEOUT'), ok({})];
const COMMANDS: Command[] = [
	{
		name: 'Save',
		held: 'mail-replyset-update',
		prepare: async (view) => view.typeReply(1, 'One.'),
		start: (view) => view.saveReply(1),
		answers: [
			ok(savedOne),
			failed('MOUNT_TIMEOUT'),
			failed('REPLYSET_CHANGED'),
			failed('RATE_LIMITED'),
		],
	},
	{
		name: 'Save answers',
		held: 'mail-replyset-update',
		prepare: async (view) => view.typeShared('Ours.'),
		start: (view) => view.saveSet(),
		answers: [
			ok(replysetData(1, 5, written(3), { sharedText: 'Ours.' })),
			failed('MOUNT_TIMEOUT'),
			failed('REPLYSET_CHANGED'),
		],
	},
	{
		name: 'Cancel',
		held: 'mail-replyset-update',
		prepare: async (view) => {
			await previewIds(view, [1, 2]);
			await actIds(view, [1, 2]);
		},
		start: (view) => view.cancelSend(),
		answers: [
			ok(replysetData(1, 5, written(3))),
			failed('MOUNT_TIMEOUT'),
			failed('REPLYSET_CHANGED'),
		],
	},
	{
		name: 'Preview',
		held: 'mail-replyset-part-preview',
		start: (view) => previewIds(view, [1, 2]),
		answers: [ok(partPreview(1, 4, written(2))), failed('MOUNT_TIMEOUT'), ok({})],
	},
	{
		name: 'Part send',
		held: 'mail-replyset-part-send',
		prepare: (view) => previewIds(view, [1, 2]),
		start: (view) => actIds(view, [1, 2]),
		answers: [
			inbox,
			failed('STORE_FAILED'),
			ok({ sent: 2, sentCopies: 2 }),
			failed('MOUNT_TIMEOUT'),
		],
	},
	{
		name: 'Create',
		held: 'mail-replyset-create',
		start: (view) => view.create({ story: 7 }),
		answers: [ok(replysetData(3, 1, written(1))), failed('MOUNT_TIMEOUT')],
	},
	{
		name: 'Check again',
		held: 'mail-replyset-show',
		replyset: 1,
		start: (view) => view.recheck(),
		answers: reads,
	},
	{
		name: 'Refresh',
		held: 'mail-replyset-show',
		replyset: 1,
		start: (view) => view.refresh(),
		answers: reads,
	},
	{
		name: 'Retry',
		held: 'mail-replyset-show',
		replyset: 1,
		start: (view) => view.retry(),
		answers: reads,
	},
	{
		name: 'Open set',
		held: 'mail-replyset-show',
		replyset: 1,
		prepare: (view) => view.openList(),
		start: (view) => view.openSet(1),
		answers: reads,
	},
	{
		name: 'List',
		held: 'mail-replyset-list',
		start: (view) => view.openList(),
		answers: [ok({ replysets: [], nextCursor: null }), failed('MOUNT_TIMEOUT')],
	},
	{
		name: 'Next page',
		held: 'mail-replyset-list',
		prepare: (view) => view.openList(),
		start: (view) => view.next(),
		answers: [ok({ replysets: [], nextCursor: null }), failed('MOUNT_TIMEOUT')],
	},
];

describe('V9: every command whose answer lands after another set opened (F7k re-check 51)', () => {
	it('recheck 319b: leaves set 2’s status, notice, progress and drafts untouched', async () => {
		const touched: string[] = [];
		// A command that reads its set again after its answer is walked twice: with its own call held, and answered at
		// once with its read again held, the race of finding 319.
		const rereads = [
			'mail-replyset-update',
			'mail-replyset-part-preview',
			'mail-replyset-part-send',
		];
		for (const command of COMMANDS)
			for (const [index, answer] of command.answers.entries()) {
				// A usable preview does not reread Mail; failed or unusable previews, updates, and part sends do.
				const hasReread =
					rereads.includes(command.held) &&
					!(command.held === 'mail-replyset-part-preview' && index === 0);
				for (const phase of hasReread ? ['call', 'read again'] : ['call']) {
					const again = phase === 'read again';
					const { view, holdNext, release, timers, named } = viewOf({
						// The list's first page has more, so Next page has a page to read.
						'mail-replyset-list': [ok({ replysets: [], nextCursor: 'c' })],
						// Read again held: the command's own call is answered at once.
						...(again ? { [command.held]: [answer] } : {}),
					});
					await view.openSet(1);
					await command.prepare?.(view);
					if (again) holdNext('mail-replyset-show', 1);
					else holdNext(command.held, command.replyset);
					const running = command.start(view);
					await settle();
					await view.openSet(2);
					const before = editorOf(view);
					// Set 2's editor is its own while set 1's command waits (#4466, finding 322).
					if (view.acting || view.replies[0]?.editable !== true)
						touched.push(`${command.name} #${index} ${phase}: set 2 read-only while it waits`);
					const given = again
						? release('mail-replyset-show', ok(four))
						: release(command.held, answer);
					if (!given) touched.push(`${command.name} #${index} ${phase}: never asked`);
					await running;
					await settle();
					// The reads set 1's command scheduled run now that set 2 is open: none reads set 2 (finding 324).
					const readsOf2 = () =>
						named('mail-replyset-show').filter((call) => call.input.replyset === 2).length;
					const reads = readsOf2();
					for (const run of timers.splice(0)) run();
					await settle();
					if (readsOf2() !== reads)
						touched.push(`${command.name} #${index} ${phase}: a scheduled read read set 2`);
					const after = editorOf(view);
					if (JSON.stringify(after) !== JSON.stringify(before))
						touched.push(
							`${command.name} #${index} ${phase}: ${JSON.stringify(before)} → ${JSON.stringify(after)}`
						);
				}
			}
		expect(touched).toEqual([]);
	}, 30_000); // About 70 walks, each settling on timers.
});
