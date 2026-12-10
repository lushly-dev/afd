// @vitest-environment happy-dom
/**
 * V9 under the dated reads (F7k re-check 45, step F7k, #4308): findings 298 and 299, each named `recheck N:` so one `-t`
 * pattern selects it. A write whose answer does not prove nothing was written is said as of unknown outcome, never "Not
 * done", a create's with a way to open Reply sets; and the story view's create notice takes its date on the status tick
 * past midnight (both render the real `mail-reply` element in happy-dom, as the shell mounts it).
 */

import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { clockOf } from '../src/replyset-words.js';
import { ReplySetsView } from '../src/replysets.js';
import {
	loamSources,
	mailSources,
	REFUSED_BEFORE_WRITING,
	RUNTIME_GIVEN,
} from './replyset-code-sources.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { actIds, previewIds } from './replyset-kit.js';
import { type Answer, failed, ok, scripted, settle, statusOf } from './scripted.js';

const three = replysetData(1, 4, written(3));
const AT = new Date(2026, 11, 6, 10, 0).getTime();
/** What a create of unknown outcome says to do, written out (finding 302). */
const MADE_UNKNOWN = 'The reply set may have been made. Check Reply sets before trying again';
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const mounted: HTMLElement[] = [];

afterEach(() => {
	vi.useRealTimers();
	for (const element of mounted.splice(0)) element.remove();
});

/** V9 on a scripted client and the test's clock, showing set 1 once opened. */
function viewOf(answers: Record<string, Answer[]> = {}) {
	const clock = { now: AT };
	const script = scripted({
		'mail-replyset-show': [ok(three)],
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(2)))],
		...answers,
	});
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now,
		() => {}
	);
	return { ...script, view, clock };
}

/** A create answered `made`: its failure. */
async function createWith(made: CommandResult<unknown>) {
	const { view } = viewOf({ 'mail-replyset-create': [made] });
	const result = await view.create({ story: 7 });
	return result && 'failure' in result ? result.failure : null;
}

/** A Save of reply 1 answered `saved`: the notice it leaves. */
async function saveWith(saved: CommandResult<unknown>) {
	const { view } = viewOf({ 'mail-replyset-update': [saved] });
	await view.openSet(1);
	view.typeReply(1, 'Mine');
	await view.saveReply(1);
	return view.notice;
}

/**
 * A Cancel answered `cancelled`: the notice it leaves. Said until a read after it shows the set, so read here while
 * that read fails (the contract, 6).
 */
async function cancelWith(cancelled: CommandResult<unknown>) {
	const shown: { now: CommandResult<unknown> } = { now: ok(three) };
	const { view } = viewOf({
		'mail-replyset-show': [() => shown.now],
		'mail-replyset-part-send': [inbox],
		'mail-replyset-update': [cancelled],
	});
	await view.openSet(1);
	await previewIds(view, [1, 2]);
	await actIds(view, [1, 2]);
	await view.retry();
	expect(view.canCancel).toBe(true);
	shown.now = failed('MOUNT_UNREACHABLE');
	await view.cancelSend();
	return view.notice;
}

/** A story as Mail opens it. */
const story = {
	story: 1,
	kind: 'stream',
	by: 'list',
	messages: 3,
	exceptions: 0,
	lastDate: AT,
	content: { trust: 'content', title: 'List 1', listId: 'list1.example.com' },
};

/** The `mail-reply` element on story 1, the create answered `made`; every other call is refused. */
async function storyElement(made: CommandResult<unknown>) {
	const all: Record<string, Answer[]> = {
		'mail-story-open': [
			ok({
				story,
				kindsShown: [],
				kindsCut: false,
				only: 'every',
				messages: [],
				nextCursor: null,
			}),
		],
		'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: '1.1' })],
		'mail-story-list': [ok({ stories: [story], nextCursor: null })],
		'mail-status': [ok(statusOf([1, 10]))],
		'mail-replyset-create': [made],
	};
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
	element.route = 'story/1';
	document.body.append(element);
	mounted.push(element);
	for (let turn = 0; turn < 200 && !element.storyCard; turn++) await settle();
	expect(element.storyCard).not.toBeNull();
	await element.startReplySet();
	return element;
}

describe('V9: a write whose answer proves nothing (F7k re-check 45)', () => {
	it('recheck 298: is said as of unknown outcome, never "Not done", a create’s with a way to open Reply sets', async () => {
		const when = clockOf(AT, AT);
		// A create's answer lost on the way: Mail may have made the set, so trying again could make a second.
		const timedOut = await createWith(failed('MOUNT_TIMEOUT', 'slow'));
		expect(timedOut?.text).toBe(
			`Loam didn’t get a usable answer from Mail at ${when}. The reply set may have been made. Check Reply sets before trying again`
		);
		expect(timedOut?.tone).toBe('info');
		expect(timedOut?.offer).toBe('replysets');
		// Mail's answer after a commit that may have failed, or a success without the set: as unknown.
		const store = await createWith(failed('STORE_FAILED', 'disk full'));
		expect(store?.text).toMatch(new RegExp(`^Mail said at ${when}: .*\\(STORE_FAILED\\)\\. `));
		expect(store?.text.endsWith(MADE_UNKNOWN)).toBe(true);
		expect(store?.tone).toBe('info');
		const unread = await createWith(ok({}));
		expect(unread?.text).toBe(
			`Loam didn’t get a usable answer from Mail at ${when}. ${MADE_UNKNOWN}`
		);
		expect(unread?.offer).toBe('replysets');
		// Refused before anything was written: "Not done" still.
		const refused = await createWith(failed('STORY_NOT_FOUND', 'no story 7'));
		expect(refused?.tone).toBeUndefined();
		expect(refused?.text.startsWith(`Mail said at ${when}: `)).toBe(true);

		// A code known to none: of unknown outcome on create, Save and Cancel, never "Not done" (finding 302).
		expect(await createWith(failed('SOMETHING_NEW', 'No'))).toEqual({
			code: 'SOMETHING_NEW',
			offer: 'replysets',
			tone: 'info',
			at: AT,
			text: `The answer at ${when} was SOMETHING_NEW: No. ${MADE_UNKNOWN}`,
		});
		const newSave = await saveWith(failed('SOMETHING_NEW', 'No'));
		expect([newSave?.text, newSave?.tone]).toEqual([
			`Reply 1: The answer at ${when} was SOMETHING_NEW: No. Whether this was saved is not known. Saving again reports a conflict if it was`,
			'info',
		]);
		const newCancel = await cancelWith(failed('SOMETHING_NEW', 'No'));
		expect([newCancel?.text, newCancel?.tone]).toEqual([
			`The answer at ${when} was SOMETHING_NEW: No. Check again to see the set`,
			'info',
		]);

		// Every code the sources give: only one of the refusals written out as given before anything was written is said
		// as not done, the test's own list, never the app's (finding 302).
		const wrong: string[] = [];
		const every = [...mailSources().codes, ...loamSources().codes, ...RUNTIME_GIVEN];
		for (const code of [...new Set(every)]) {
			const answer = failed(code, 'No');
			const proven = REFUSED_BEFORE_WRITING.has(code);
			const made = await createWith(answer);
			if (proven ? made?.tone !== undefined : made?.tone !== 'info' || made.offer !== 'replysets')
				wrong.push(`create ${code}: ${made?.tone} ${made?.text}`);
			if (code === 'REPLYSET_CHANGED') continue;
			const saved = await saveWith(answer);
			if (proven ? saved?.tone !== undefined : saved?.tone !== 'info')
				wrong.push(`save ${code}: ${saved?.tone} ${saved?.text}`);
		}
		expect(wrong).toEqual([]);

		// A Save cut after it ran: not "Not done", and its draft is still there to save again.
		const cut = await saveWith(failed('OUTPUT_BUDGET_EXCEEDED', 'cut'));
		expect(cut?.text).toBe(
			`Reply 1: The answer at ${when} was OUTPUT_BUDGET_EXCEEDED: cut. Whether this was saved is not known. Saving again reports a conflict if it was`
		);
		// A Cancel answered after a commit that may have failed: not said to have been refused.
		const cancel = await cancelWith(failed('STORE_FAILED', 'disk full'));
		expect(cancel?.tone).toBe('info');
		expect(cancel?.text).toMatch(
			new RegExp(`^Mail said at ${when}: .*\\(STORE_FAILED\\)\\. Check again to see the set$`)
		);

		// On screen, in the story view: no "Not done", and Reply sets offered.
		const element = await storyElement(failed('MOUNT_TIMEOUT', 'slow'));
		expect(element.viewNotice).toMatch(
			/^Loam didn’t get a usable answer from Mail at \d{1,2}:\d{2}[^.]*\. The reply set may have been made/
		);
		expect(element.viewTone).toBe('info');
		expect(element.canOpenReplysets).toBe(true);
		await settle();
		expect(element.shadowRoot?.querySelector('.open-replysets')?.textContent).toBe(
			'Open Reply sets'
		);
	});
});

describe('V9: the story view’s create notice past midnight (F7k re-check 45)', () => {
	it('recheck 299: takes its date on the status tick after midnight', async () => {
		const late = new Date(2026, 11, 6, 23, 59).getTime();
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
		vi.setSystemTime(late);
		const element = await storyElement(failed('WORKSPACE_NOT_MEMBER', 'Ask an owner'));
		expect(element.viewNotice).toBe(
			`Not done: Loam said at ${clockOf(late, late)}: Ask an owner (WORKSPACE_NOT_MEMBER)`
		);
		// Still on screen as the status tick passes midnight: said with its date.
		const next = new Date(2026, 11, 7, 0, 1).getTime();
		vi.setSystemTime(next);
		vi.advanceTimersByTime(60_000);
		const yesterday = clockOf(late, Date.now());
		expect(yesterday).toMatch(/2026/);
		expect(element.viewNotice).toBe(
			`Not done: Loam said at ${yesterday}: Ask an owner (WORKSPACE_NOT_MEMBER)`
		);
	});
});
