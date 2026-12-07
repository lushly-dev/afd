// @vitest-environment happy-dom
/**
 * V9 under revision fencing, Astra's re-check 12 (step F7k, #4308): findings 86 to 91, each named `recheck N:` so one
 * `-t` pattern selects it. 86 renders the real `mail-reply` element in happy-dom, as the shell mounts it, and reads its
 * fields: what is on screen after the Inbox round trip is what Save submits.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppContextV1, CommandResult } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { ReplySetsView, WAITING_TEXT } from '../src/replysets.js';
import { undated } from './replyset-dates.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, deferred, failed, ok, scripted, settle } from './scripted.js';

const three = replysetData(1, 4, written(3));
const inbox = failed('CONFIRMATION_PENDING', 'waits', { details: { notification: 'n1' } });
const mounted: HTMLElement[] = [];

afterEach(() => {
	for (const element of mounted.splice(0)) element.remove();
});

/** A scripted client that answers a command it was given no answer for with a refusal, as a mount without it would. */
function client(answers: Record<string, Answer[]>) {
	const script = scripted(answers);
	return {
		...script,
		client: {
			async call<T>(name: string, input?: unknown): Promise<CommandResult<T>> {
				if (!(name in answers)) return failed('NOT_SCRIPTED') as CommandResult<T>;
				return script.client.call<T>(name, input);
			},
		},
	};
}

/** Waits until `read` gives something, a few turns of the event loop at a time. */
async function until<T>(read: () => T | null | undefined, what: string): Promise<T> {
	for (let turn = 0; turn < 200; turn++) {
		const found = read();
		if (found !== null && found !== undefined) return found;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** The element as the shell mounts it, on `route`, its calls answered by `answers`. */
async function mount(route: string, answers: Record<string, Answer[]>) {
	const script = client(answers);
	if (!customElements.get('mail-reply'))
		await defineMailElements({ registry: customElements } as unknown as AppContextV1);
	const element = document.createElement('mail-reply') as MailReply;
	element.context = {
		client: script.client,
		navigate: async () => undefined,
	} as unknown as AppContextV1;
	element.route = route;
	document.body.append(element);
	mounted.push(element);
	const root = () => element.shadowRoot;
	const field = (selector: string) =>
		root()?.querySelector(selector) as
			| (HTMLElement & { value?: string; disabled?: boolean })
			| null;
	return { ...script, element, field };
}

/** Types `value` into `target` as the person's input event. */
function typeInto(target: HTMLElement & { value?: string }, value: string): void {
	target.value = value;
	target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}

describe('V9: the editor shows what Save submits (F7k re-check 12)', () => {
	it('recheck 86: after the Inbox round trip the fields render the drafts kept, and Save submits them', async () => {
		const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Thursday.' };
		const asked = replysetData(1, 4, written(3), { questions: [question] });
		const { element, field, named } = await mount('replyset/1', {
			'mail-replyset-show': [ok(asked)],
			'mail-replyset-update': [ok(replysetData(1, 5, written(3), { questions: [question] }))],
		});
		const reply = '.reply-text[label="Reply 3, as written"]';
		const answer = '.replyset-answer[label="Your answer to question 9"]';
		await until(() => (field(reply)?.value === 'Yes.' ? true : null), 'reply 3 shown');
		typeInto(await until(() => field(reply), 'reply 3'), 'Draft three.');
		typeInto(await until(() => field(answer), 'the answer'), 'Friday.');
		// To the Inbox page and back to the same set.
		element.go('inbox');
		await until(() => (field(reply) ? null : true), 'the set editor to close');
		element.go('replyset/1');
		const shown = await until(() => field(reply), 'reply 3 again');
		await until(() => (field('.save-reply[aria-label="Save reply 3"]') ? true : null), 'its Save');
		expect(shown.value).toBe('Draft three.');
		expect(field(answer)?.value).toBe('Friday.');
		// What is shown is what Save submits.
		(field('.save-reply[aria-label="Save reply 3"]') as HTMLElement).click();
		await until(() => (named('mail-replyset-update').length > 0 ? true : null), 'the save');
		expect(named('mail-replyset-update')[0]?.input).toMatchObject({
			reply: 3,
			text: 'Draft three.',
		});
	});
});

/** V9 alone, on a scripted client and the test's clock, showing set 1. */
async function viewOf(answers: Record<string, Answer[]>) {
	const clock = { now: 1_000_000 };
	const script = scripted({ 'mail-replyset-show': [ok(three)], ...answers });
	const view = new ReplySetsView(
		script.client,
		() => {},
		() => clock.now
	);
	await view.openSet(1);
	return { ...script, view, clock };
}

/** V9 showing set 1 at revision 4, `replies` chosen, checked and sent. */
async function sent(replies: number[], answers: Record<string, Answer[]>) {
	const shown = await viewOf({
		'mail-replyset-part-preview': [ok(partPreview(1, 4, written(replies.length)))],
		...answers,
	});
	for (const reply of replies) shown.view.choose(reply, true);
	await shown.view.review();
	await shown.view.send();
	return shown;
}

describe('V9: Mail is read whatever is typed (F7k re-check 12)', () => {
	it('recheck 87: refresh reads the set with drafts kept, and a Save refused for the set’s state reads it again', async () => {
		const unknownTwo = replysetData(
			1,
			5,
			[
				{ reply: 1, text: 'Yes.' },
				{ reply: 2, state: 'unknown', outbound: 7, text: 'Their body.' },
				{ reply: 3, text: 'Yes.' },
			],
			{ state: 'unknown' }
		);
		const { view, named } = await viewOf({
			'mail-replyset-show': [ok(three), ok(three), ok(unknownTwo)],
			'mail-replyset-update': [
				failed('SEND_OUTCOME_UNKNOWN', 'a send of reply set 1 ended with an unknown outcome', {
					details: { outbound: 7 },
				}),
			],
		});
		view.typeReply(3, 'Draft three.');
		const reads = named('mail-replyset-show').length;
		await view.refresh();
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		view.typeReply(2, 'Draft two.');
		expect(await view.saveReply(2)).toBe(false);
		expect(named('mail-replyset-show')).toHaveLength(reads + 2);
		// Mail now shows reply 2 of unknown outcome: locked, Mail's body to check in Sent, the draft apart.
		const [, two, last] = view.replies;
		expect(two?.locked).toBe(true);
		expect(two?.text).toBe('Their body.');
		expect(two?.kept).toBe('Draft two.');
		expect(undated(two?.facts[0])).toBe(
			'Whether it went is not known: settle it on the Inbox page'
		);
		expect(last?.text).toBe('Draft three.');
	});
});

describe('V9: writing not sent is kept apart (F7k re-check 12)', () => {
	it('recheck 88: once Mail shows the set sent, unsaved shared text and answers are kept apart until discarded', async () => {
		const question = { id: 9, revision: 1, replies: [1], question: 'When?', answer: 'Thursday.' };
		const asked = replysetData(1, 4, written(1), { questions: [question] });
		const sentSet = replysetData(1, 5, [{ reply: 1, state: 'sent', text: 'Yes.' }], {
			state: 'sent',
			questions: [question],
		});
		const { view } = await viewOf({ 'mail-replyset-show': [ok(asked), ok(sentSet)] });
		view.typeShared('Our answer.');
		view.typeAnswer(9, 'Friday.');
		// Away and back: Mail has sent the set meanwhile.
		view.close();
		await view.openSet(1);
		expect(view.state).toBe('sent');
		// The fields show what was saved and take no typing; what was typed is kept, apart.
		expect(view.shared).toBe('');
		expect(view.questions[0]?.answer).toBe('Thursday.');
		expect(view.unsent).toEqual([
			{ label: 'Your shared answer, as typed here', text: 'Our answer.' },
			{ label: 'Your answer to question 9, as typed here', text: 'Friday.' },
		]);
		await view.refresh();
		expect(view.unsent).toHaveLength(2);
		// Discarding is the person's own action.
		view.discardUnsent();
		expect(view.unsent).toEqual([]);
		// Read from the app's folder: under happy-dom, `import.meta.url` is not a file URL.
		const source = readFileSync(resolve(process.cwd(), 'src/views-replysets.ts'), 'utf8');
		expect(source).toMatch(
			/x\.replysetUnsent\.length > 0[\s\S]{0,1200}\$\{\(u\) => u\.text\}[\s\S]{0,1000}replysetAct\('discardUnsent'\)/
		);
	});
});

describe('V9: a Save is never shown below what it committed (F7k re-check 12)', () => {
	it('recheck 89: a read begun after Save but answered at the old revision never hides the saved one', async () => {
		const saved = replysetData(1, 5, [
			{ reply: 1, text: 'Yes.' },
			{ reply: 2, text: 'Yes.' },
			{ reply: 3, text: 'New.' },
		]);
		const script = deferred();
		const view = new ReplySetsView(script.client);
		const opening = view.openSet(1);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await opening;
		for (const reply of [1, 2]) view.choose(reply, true);
		const reviewed = view.review();
		await settle();
		script.waiting('mail-replyset-part-preview')[0]?.answer(ok(partPreview(1, 4, written(2))));
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await reviewed;
		const sending = view.send();
		await settle();
		script.waiting('mail-replyset-part-send')[0]?.answer(inbox);
		await settle();
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await sending;
		view.typeReply(3, 'New.');
		const saving = view.saveReply(3);
		await settle();
		const refreshing = view.refresh();
		await settle();
		// The refresh's read began after the save, and Mail answered it before the save committed.
		script.waiting('mail-replyset-show')[0]?.answer(ok(three));
		await refreshing;
		script.waiting('mail-replyset-update')[0]?.answer(ok(saved));
		await settle();
		// The read after the Save (F7k re-check 29) is answered at the old revision too: dropped whole.
		for (const call of script.waiting('mail-replyset-show')) call.answer(ok(three));
		expect(await saving).toBe(true);
		expect(undated(view.outcome)).toBe('Reply 3 saved');
		expect(view.set?.revision).toBe(5);
		expect(view.replies[2]?.text).toBe('New.');
		// The save moved the revision past Loam's question: fenced, so no Cancel.
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
	});
});

describe('V9: a Cancel that cannot read Mail says so (F7k re-check 12)', () => {
	it('recheck 90: Cancel refused as changed, with the read after it failing, says the question is fenced', async () => {
		const oneSent = replysetData(
			1,
			6,
			[{ reply: 1, state: 'sent', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'partial' }
		);
		const { view, named } = await sent([1, 2], {
			'mail-replyset-show': [
				ok(three),
				ok(three),
				ok(three),
				ok(three),
				failed('MOUNT_UNREACHABLE'),
				ok(oneSent),
			],
			'mail-replyset-part-send': [inbox],
			'mail-replyset-update': [failed('REPLYSET_CHANGED')],
		});
		// Cancel is offered once a read begun after the send shows the revision open (F7k re-check 21, rule 4).
		await view.retry();
		expect(view.canCancel).toBe(true);
		await view.cancelSend();
		expect(view.waiting).toBe(false);
		expect(view.canCancel).toBe(false);
		expect(undated(view.notice?.text)).toMatch(/confirming that question now sends nothing/);
		expect(view.notice?.offer).toBe('retry');
		// Retry reads Mail for how its replies went.
		const reads = named('mail-replyset-show').length;
		await view.retry();
		expect(named('mail-replyset-show')).toHaveLength(reads + 1);
		expect(undated(view.replies[0]?.facts[0])).toBe('Sent');
	});
});

describe('V9: an earlier question follows Mail (F7k re-check 12)', () => {
	it('recheck 91: an earlier question’s reply Mail shows being sent is said so, and read again on each refresh', async () => {
		const handing = replysetData(
			1,
			4,
			[{ reply: 1, state: 'sending', text: 'Yes.' }, ...written(2, 2)],
			{ state: 'sending' }
		);
		const { view, named, clock } = await sent([1], {
			'mail-replyset-part-preview': [
				ok(partPreview(1, 4, written(1))),
				ok(partPreview(1, 4, written(1, 2))),
			],
			'mail-replyset-part-send': [inbox, failed('CONFIRMATION_DECLINED')],
			// Read as it opens, then after each preview and each send (F7k re-check 29), then by the refresh.
			'mail-replyset-show': [ok(three), ok(three), ok(three), ok(three), ok(three), ok(handing)],
		});
		view.choose(2, true);
		await view.review();
		await view.send();
		await view.refresh();
		// Said from Mail's fresh read alone (the contract, 1): reply 1 is being sent, and locked (7).
		expect(undated(view.replies[0]?.facts[0])).toBe('Being sent');
		expect(view.replies[0]?.locked).toBe(true);
		expect(undated(view.outcome)).toBe(`${WAITING_TEXT}. Being sent`);
		expect(view.canCancel).toBe(false);
		// The read is fresh, but shows reply 1 being sent: the set is unsettled, so M45 reads it again within its budget
		// (F7k re-check 31, finding 200), and on each refresh.
		const reads = named('mail-replyset-show').length;
		for (let tick = 0; tick < 6; tick++) {
			clock.now += 60_000;
			await view.refresh();
		}
		expect(named('mail-replyset-show')).toHaveLength(reads + 6);
	});
});
