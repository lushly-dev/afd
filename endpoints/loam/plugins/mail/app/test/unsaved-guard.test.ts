// @vitest-environment happy-dom
/**
 * The "You have unsaved changes" guard of V2, V8 and V9 (#4338, found by Astra's F7k re-check 10, finding 75): writing not
 * saved is not thrown away when the person opens another thread, draft or reply set. They are asked, and Keep editing
 * keeps it where they are while Discard opens the other item; with nothing unsaved the other item opens unasked. Each
 * test renders the real `mail-reply` element in happy-dom, as the shell mounts it.
 */

import type { AppContextV1, CommandResult, EventV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { DETACHED, MailGate } from '../src/mail-gate.js';
import { clockOf } from '../src/replyset-words.js';
import type { HitRow } from '../src/search.js';
import { draftData } from './draft-fixtures.js';
import { partPreview, replysetData, written } from './replyset-fixtures.js';
import { type Answer, failed, listed, ok, scripted, statusOf } from './scripted.js';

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
async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
	for (let turn = 0; turn < 200; turn++) {
		const found = read();
		if (found !== null && found !== undefined && found !== false) return found;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}

/** A few turns of the event loop, for what must not happen. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

type Field = HTMLElement & { value?: string };

/**
 * The element as the shell mounts it, on `route`, its calls answered by `answers`, in `into` (the document's body, or a
 * shadow root as `LoamMount`'s); `routes` records each navigation.
 */
async function mount(
	route: string,
	answers: Record<string, Answer[]>,
	into: ParentNode = document.body,
	events?: AppContextV1['events']
) {
	const script = client(answers);
	if (!customElements.get('mail-reply'))
		await defineMailElements({ registry: customElements } as unknown as AppContextV1);
	const element = document.createElement('mail-reply') as MailReply;
	const routes: string[] = [];
	element.context = {
		client: script.client,
		navigate: async (path: string) => {
			routes.push(path);
		},
		...(events ? { events } : {}),
	} as unknown as AppContextV1;
	element.route = route;
	into.append(element);
	mounted.push(element);
	const field = (selector: string) =>
		element.shadowRoot?.querySelector(selector) as (Field & { disabled?: boolean }) | null;
	const question = () => field('.unsaved');
	return { ...script, element, field, question, routes };
}

/** Types `value` into `target` as the person's input event. */
function typeInto(target: Field, value: string): void {
	target.value = value;
	target.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}

/** Presses a button of the question. */
function press(button: HTMLElement | null): void {
	if (!button) throw new Error('no such button');
	button.click();
}

// V2: the reply on a thread, and another thread opened by its number.

const message = (id: number, subject: string) => ({
	message: id,
	date: id,
	content: {
		trust: 'content',
		sender: { name: null, address: `writer${id}@example.com` },
		subject,
		snippet: '…',
	},
});

const threads: Record<string, Answer[]> = {
	'mail-thread-open': [
		(input) =>
			ok({
				thread: input.thread,
				messages: [message(Number(input.thread) * 10, `Thread ${input.thread}`)],
				nextCursor: null,
			}),
	],
};

/** A draft's recipients and subject as V2's reply to thread 1 saves them, so Mail's answer holds what was saved. */
const ofThread1 = { to: ['writer10@example.com'], subject: 'Re: Thread 1' };

/** V2 on thread 1, its reply shown. */
async function onThread(extra: Record<string, Answer[]> = {}) {
	const shown = await mount('thread/1', { ...threads, ...extra });
	const body = await until(() => shown.field('.body'), 'the reply');
	await until(() => shown.field('.to')?.value === 'writer10@example.com', 'the reply to thread 1');
	const opened = () => shown.named('mail-thread-open').map((call) => call.input.thread);
	return { ...shown, body, opened };
}

describe('V2: another thread over a reply not saved (#4338)', () => {
	it('asks, and Keep editing stays on the thread with the reply as typed', async () => {
		const { element, field, question, body, opened, routes } = await onThread();
		typeInto(body, 'See you Thursday.');
		element.go('thread/2');
		const asked = await until(question, 'the question');
		expect(asked.getAttribute('role')).toBe('alertdialog');
		expect(field('#unsaved-title')?.textContent).toBe('You have unsaved changes');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in your reply to thread 1 is not saved. If you open thread 2, it is discarded.'
		);
		expect(field('.discard-writing')?.textContent?.trim()).toBe('Discard it and open thread 2');
		// Focus moves into the question, on Keep editing.
		await until(
			() => element.shadowRoot?.activeElement === field('.keep-editing'),
			'focus on Keep editing'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(opened()).toEqual([1]);
		expect(routes).not.toContain('thread/2');
		expect(element.view).toEqual({ view: 'thread', thread: 1 });
		expect(field('.body')?.value).toBe('See you Thursday.');
	});

	it('Escape in the question keeps editing too', async () => {
		const { element, field, question, body, opened } = await onThread();
		typeInto(body, 'See you Thursday.');
		element.go('thread/2');
		const asked = await until(question, 'the question');
		asked.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(opened()).toEqual([1]);
		expect(field('.body')?.value).toBe('See you Thursday.');
	});

	it('Discard opens the other thread, with a new reply', async () => {
		const { element, field, question, body, opened, routes } = await onThread();
		typeInto(body, 'See you Thursday.');
		element.go('thread/2');
		await until(question, 'the question');
		press(field('.discard-writing'));
		await until(() => field('.to')?.value === 'writer20@example.com', 'the reply to thread 2');
		expect(question()).toBeNull();
		expect(opened()).toEqual([1, 2]);
		expect(routes).toContain('thread/2');
		expect(field('.body')?.value).toBe('');
	});

	it('opens the other thread unasked when nothing is typed', async () => {
		const { element, field, question, opened } = await onThread();
		element.go('thread/2');
		await until(() => field('.to')?.value === 'writer20@example.com', 'the reply to thread 2');
		expect(question()).toBeNull();
		expect(opened()).toEqual([1, 2]);
	});
});

// V8: one draft, and another opened.

const drafts: Record<string, Answer[]> = {
	'mail-draft-show': [
		(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
	],
	'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
};

/** V8 on draft 3, mounted in `into`. */
async function onDraft(extra: Record<string, Answer[]> = {}, into?: ParentNode) {
	const shown = await mount('draft/3', { ...drafts, ...extra }, into);
	const body = await until(
		() =>
			shown.field('.draft-body')?.value === "Draft 3's text." ? shown.field('.draft-body') : null,
		'draft 3'
	);
	const read = () => shown.named('mail-draft-show').map((call) => call.input.draft);
	return { ...shown, body, read };
}

describe('V8: another draft over writing not saved (#4338)', () => {
	it('asks, and Keep editing keeps the writing, for another draft and for All drafts', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		element.go('draft/5');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open draft 5, it is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(read()).toEqual([3]);
		expect(field('.draft-body')?.value).toBe('A better note.');
		// V8 reads a draft again on opening it, so the list asks too.
		element.go('drafts');
		await until(question, 'the question for All drafts');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open all drafts, it is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(element.draftsMode).toBe('draft');
		expect(field('.draft-body')?.value).toBe('A better note.');
	});

	it('Discard opens the other draft as saved', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		element.go('draft/5');
		await until(question, 'the question');
		press(field('.discard-writing'));
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
		expect(question()).toBeNull();
		expect(read()).toEqual([3, 5]);
	});

	it('Discard opens All drafts, and the draft opened again is read as saved', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		element.go('drafts');
		await until(question, 'the question');
		press(field('.discard-writing'));
		await until(() => field('.new-message'), 'the list');
		expect(question()).toBeNull();
		element.go('draft/3');
		await until(() => read().length === 2, 'draft 3 read again');
		await until(() => field('.draft-body')?.value === "Draft 3's text.", "draft 3's saved text");
	});

	it('opens the other draft unasked when nothing is typed', async () => {
		const { element, field, question, read } = await onDraft();
		element.go('draft/5');
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
		expect(question()).toBeNull();
		expect(read()).toEqual([3, 5]);
	});
});

// V9: one reply set, and another opened (finding 75: set 1 typed in, set 2 opened, set 1's field back to its saved text).

const sets: Record<string, Answer[]> = {
	'mail-replyset-show': [(input) => ok(replysetData(Number(input.replyset), 4, written(3)))],
};

const replyThree = '.reply-text[label="Reply 3, as written"]';

/** V9 on set 1, its reply 3 shown. */
async function onSet() {
	const shown = await mount('replyset/1', sets);
	const reply = await until(
		() => (shown.field(replyThree)?.value === 'Yes.' ? shown.field(replyThree) : null),
		'reply 3'
	);
	const read = () => shown.named('mail-replyset-show').map((call) => call.input.replyset);
	return { ...shown, reply, read };
}

describe('V9: another reply set over writing not saved (#4338)', () => {
	it('asks, and Keep editing keeps the writing, there and on coming back from the list', async () => {
		const { element, field, question, reply, read } = await onSet();
		typeInto(reply, 'Draft three.');
		element.go('replyset/2');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is not saved. If you open reply set 2, it is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(read()).not.toContain(2);
		expect(field(replyThree)?.value).toBe('Draft three.');
		element.go('replysets');
		await until(() => !field(replyThree), 'the list');
		element.go('replyset/1');
		await until(() => field(replyThree), 'set 1 again');
		expect(field(replyThree)?.value).toBe('Draft three.');
	});

	it('Discard opens the other set, and set 1 shows its saved text again', async () => {
		const { element, field, question, reply, read } = await onSet();
		typeInto(reply, 'Draft three.');
		element.go('replyset/2');
		await until(question, 'the question');
		press(field('.discard-writing'));
		await until(() => element.replysetTitle === 'Reply set 2' && field(replyThree), 'set 2');
		await until(() => !question(), 'the question to close');
		expect(read()).toEqual([1, 2]);
		element.go('replyset/1');
		await until(() => element.replysetTitle === 'Reply set 1' && field(replyThree), 'set 1 again');
		await until(() => field(replyThree)?.value === 'Yes.', "set 1's saved text");
	});

	it('opens the other set unasked when nothing is typed', async () => {
		const { element, field, question, read } = await onSet();
		element.go('replyset/2');
		await until(() => element.replysetTitle === 'Reply set 2' && field(replyThree), 'set 2');
		expect(question()).toBeNull();
		expect(read()).toEqual([1, 2]);
	});
});

describe('a route set from outside (#4338)', () => {
	it('asks too, and Keep editing names the route shown again', async () => {
		const { element, field, question, body, opened, routes } = await onThread();
		typeInto(body, 'See you Thursday.');
		element.route = 'thread/2';
		await until(question, 'the question');
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(opened()).toEqual([1]);
		expect(routes.at(-1)).toBe('thread/1');
		expect(field('.body')?.value).toBe('See you Thursday.');
	});
});

// Review pass 1 (Astra): each finding, failing on the first pass's sources.

/** An answer held until the test gives it, as a slow call. */
function later() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const answer = () =>
		new Promise<CommandResult<unknown>>((resolve) => {
			give = resolve;
		}) as unknown as CommandResult<unknown>;
	return { answer, give: (result: CommandResult<unknown>) => give(result) };
}

const accounts = ok({ accounts: [{ account: 1, address: 'me@example.com' }] });

/** V8's list, and a new message opened from it (`opening` run just before), its account read when `ready`. */
async function onNewMessage(answers: Record<string, Answer[]>, ready = true, opening = () => {}) {
	const shown = await mount('drafts', {
		'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		...answers,
	});
	await until(() => shown.field('.new-message'), 'the list');
	opening();
	shown.element.newMessage();
	const body = await until(() => shown.field('.draft-body'), 'the new message');
	if (ready) await until(() => shown.element.draftFrom === 'From me@example.com', 'its account');
	return { ...shown, body };
}

/** Leaves V8's editor for All drafts, discarding what the guard asks about, if it asks. */
async function toList(shown: {
	element: MailReply;
	field: (s: string) => Field | null;
	question: () => Field | null;
}) {
	shown.element.go('drafts');
	await settle();
	if (shown.question()) press(shown.field('.discard-writing'));
	await until(() => shown.field('.new-message'), 'the list');
}

describe('review pass 1 (#4338)', () => {
	it('finding 1: Back to the draft shown drops the question, so no Discard is left to press', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		element.route = 'draft/5';
		await until(question, 'the question');
		element.route = 'draft/3';
		await until(() => !question(), 'the question to go');
		await settle();
		expect(field('.discard-writing')).toBeNull();
		expect(read()).toEqual([3]);
		expect(field('.draft-body')?.value).toBe('A better note.');
	});

	it('finding 2: a new message left for All drafts while its first Save runs is not kept to save again', async () => {
		const create = later();
		const shown = await onNewMessage({
			'mail-account-list': [accounts],
			'mail-draft-create': [create.answer],
		});
		typeInto(shown.body, 'Hello.');
		shown.element.saveDraft();
		await until(() => shown.named('mail-draft-create').length === 1, 'the save');
		// Since review pass 2 (finding 16), All drafts waits for the save, with no Discard, and opens once it is saved.
		shown.element.go('drafts');
		await until(shown.question, 'the open held');
		expect(shown.field('.discard-writing')).toBeNull();
		create.give(ok(draftData(7, 1, { body: 'Hello.' })));
		await until(() => shown.field('.new-message'), 'the list');
		shown.element.newMessage();
		await until(
			() => shown.element.draftFrom === 'From me@example.com',
			'a new message, its account read'
		);
		await settle();
		expect(shown.question()).toBeNull();
		expect(shown.field('.draft-body')?.value).toBe('');
		expect(shown.element.draftBody).toBe('');
	});

	it('finding 3: a draft discarded from the list opens again as discarded, read again', async () => {
		let state = 'open';
		const { element, field, question, body, read } = await onDraft({
			'mail-draft-show': [
				(input) =>
					ok(
						draftData(Number(input.draft), state === 'open' ? 1 : 2, {
							state,
							body: "Draft 3's text.",
						})
					),
			],
			'mail-draft-list': [ok({ drafts: [draftData(3, 1)], nextCursor: null })],
			'mail-draft-discard': [
				() => {
					state = 'discarded';
					return ok(draftData(3, 2, { state }));
				},
			],
		});
		typeInto(body, 'A better note.');
		await toList({ element, field, question });
		element.discardDraft(3);
		await until(() => state === 'discarded' && !element.draftsBusy, 'the discard');
		element.go('draft/3');
		await until(() => element.draftState === 'discarded', 'draft 3, discarded');
		expect(element.draftEditable).toBe(false);
		expect(read()).toEqual([3, 3]);
	});

	it('finding 4: a new message left before its account was read reads it again, so Save has one', async () => {
		const lookup = later();
		let holding = false; // The new message's lookup alone is slow.
		const answer = () => {
			if (!holding) return accounts;
			holding = false;
			return lookup.answer();
		};
		const create = { 'mail-draft-create': [ok(draftData(7, 1, { body: 'Hello.' }))] };
		const shown = await onNewMessage({ 'mail-account-list': [answer], ...create }, false, () => {
			holding = true;
		});
		typeInto(shown.body, 'Hello.');
		await toList(shown);
		lookup.give(accounts);
		await settle();
		shown.element.newMessage();
		await until(() => shown.element.draftFrom === 'From me@example.com', 'its account');
		typeInto(await until(() => shown.field('.draft-body'), 'the new message'), 'Hello.');
		shown.element.saveDraft();
		await until(() => shown.named('mail-draft-create').length === 1, 'the draft made');
		expect(shown.element.viewNotice).not.toContain('No account');
	});

	it('finding 5: Keep editing a new message over a route from outside names drafts again, list unread', async () => {
		const shown = await onNewMessage({ 'mail-account-list': [accounts] });
		typeInto(shown.body, 'Hello.');
		await settle();
		const lists = shown.named('mail-draft-list').length;
		shown.element.route = 'draft/5';
		await until(shown.question, 'the question');
		press(shown.field('.keep-editing'));
		await until(() => !shown.question(), 'the question to close');
		expect(shown.routes.at(-1)).toBe('drafts');
		shown.element.route = 'drafts'; // The shell's echo.
		await settle();
		expect(shown.question()).toBeNull();
		expect(shown.named('mail-draft-list')).toHaveLength(lists);
		expect(shown.element.draftsMode).toBe('new');
		expect(shown.field('.draft-body')?.value).toBe('Hello.');
	});

	it('finding 5: Keep editing after a reconnect names the thread shown again', async () => {
		const { element, field, question, body, opened, routes } = await onThread();
		typeInto(body, 'See you Thursday.');
		element.route = 'thread/2';
		await until(question, 'the question');
		element.remove();
		document.body.append(element);
		await until(question, 'the question, asked again');
		press(field('.keep-editing'));
		await until(() => routes.at(-1) === 'thread/1', 'thread 1 named again');
		await settle();
		expect(opened()).not.toContain(2);
		expect(field('.body')?.value).toBe('See you Thursday.');
	});

	it('finding 5: Keep editing after a local open replaced a route from outside names the draft shown', async () => {
		const { element, field, question, body, routes } = await onDraft();
		typeInto(body, 'A better note.');
		element.route = 'draft/5';
		await until(question, 'the question');
		element.go('draft/7');
		await until(
			() => field('#unsaved-text')?.textContent?.includes('draft 7'),
			'the question for draft 7'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		expect(routes.at(-1)).toBe('draft/3');
	});

	// Since review pass 9, typing the saved text back still asks: a false prompt, never lost writing.
	it('finding 6: a draft typed back to its saved text still asks, and keeps it', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
		await settle();
		expect(read()).toEqual([3]);
		expect(field('.draft-body')?.value).toBe("Draft 3's text.");
	});

	it('finding 6: a saved reply typed back to its saved text still asks, and keeps it', async () => {
		const { element, field, question, body, opened } = await onThread({
			'mail-draft-create': [ok(draftData(9, 1, { ...ofThread1, body: 'See you Thursday.' }))],
		});
		typeInto(body, 'See you Thursday.');
		element.save();
		await until(() => element.draftLine.startsWith('Draft saved'), 'the reply saved');
		typeInto(body, 'See you Friday.');
		typeInto(body, 'See you Thursday.');
		element.go('thread/2');
		await until(question, 'the question');
		await settle();
		expect(opened()).toEqual([1]);
		expect(field('.body')?.value).toBe('See you Thursday.');
	});

	it('finding 7: a Save that settles while asked opens the other draft, nothing now lost', async () => {
		const update = later();
		const { element, field, question, body } = await onDraft({
			'mail-draft-update': [update.answer],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		element.go('draft/5');
		await until(question, 'the question');
		update.give(ok(draftData(3, 2, { body: 'A better note.' })));
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
		expect(question()).toBeNull();
	});

	it('finding 8: a question replaced keeps focus going back to what asked first', async () => {
		const { element, field, question, body } = await onDraft();
		typeInto(body, 'A better note.');
		body.focus();
		expect(element.shadowRoot?.activeElement).toBe(body);
		element.route = 'draft/5';
		await until(
			() => element.shadowRoot?.activeElement === field('.keep-editing'),
			'focus on Keep editing'
		);
		element.route = 'draft/7';
		await until(
			() => field('#unsaved-text')?.textContent?.includes('draft 7'),
			'the question for draft 7'
		);
		await settle();
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await until(() => element.shadowRoot?.activeElement === body, 'focus back on the draft');
	});
});

// Review pass 2 (Astra): each finding, failing on the second pass's sources (`cb8e68ec9`).

const quiet = ok({ ...statusOf([1, 1]), outbound: { sending: 0, unknown: 0, unknownSends: [] } });

/**
 * V9 on set 1 whose reply 1 holds `typed` kept apart: its Save's answer lost, and the read after shows it sent, as
 * `sent` (`Yes.`, the text before the Save, unless given).
 */
async function onKeptApart(typed: string, extra: Record<string, Answer[]> = {}, sent = 'Yes.') {
	const mail: { now: CommandResult<unknown> } = { now: ok(replysetData(1, 4, written(3))) };
	const shown = await mount('replyset/1', {
		'mail-replyset-show': [
			(input) => (input.replyset === 2 ? ok(replysetData(2, 4, written(3))) : mail.now),
		],
		'mail-replyset-update': [failed('MOUNT_UNREACHABLE')],
		'mail-status': [quiet],
		...extra,
	});
	const replyOne = '.reply-text[label="Reply 1, as written"]';
	const reply = await until(
		() => (shown.field(replyOne)?.value === 'Yes.' ? shown.field(replyOne) : null),
		'reply 1'
	);
	typeInto(reply, typed);
	mail.now = ok(
		replysetData(1, 6, [{ reply: 1, state: 'sent', text: sent }, ...written(2, 2)], {
			state: 'partial',
		})
	);
	shown.element.saveReplysetReply(1);
	await until(
		() => shown.element.replysetUnsent.some((row) => row.text === typed),
		'the writing kept apart'
	);
	const read = () => shown.named('mail-replyset-show').map((call) => call.input.replyset);
	return { ...shown, read };
}

describe('review pass 2 (#4338)', () => {
	it('finding 9: a reconnect while V8 asks keeps the question and the writing, and reads nothing', async () => {
		const { element, field, question, body, read, routes } = await onDraft();
		typeInto(body, 'A better note.');
		element.route = 'draft/5';
		await until(question, 'the question');
		element.remove();
		document.body.append(element);
		await settle();
		await until(question, 'the question, asked again');
		expect(read()).toEqual([3]);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(read()).toEqual([3]);
		expect(routes.at(-1)).toBe('draft/3');
		expect(field('.draft-body')?.value).toBe('A better note.');
	});

	it('finding 10: after a conflict, V8 compares the writing with the revision read again', async () => {
		let revision = 1;
		const { element, field, question, body, named } = await onDraft({
			'mail-draft-show': [
				(input) =>
					ok(
						draftData(Number(input.draft), input.draft === 3 ? revision : 1, {
							body:
								input.draft === 3 && revision === 2
									? 'Changed elsewhere.'
									: `Draft ${input.draft}'s text.`,
						})
					),
			],
			'mail-draft-update': [
				() => {
					revision = 2;
					return failed('DRAFT_CHANGED');
				},
			],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		await until(() => named('mail-draft-show').length === 2 && !element.draftsBusy, 'the reread');
		// Revision 1's text typed back differs from revision 2's: opening another draft would lose it.
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open draft 5, it is discarded.'
		);
	});

	it('finding 11: an edit typed while V2 saves is asked about once the save settles', async () => {
		const update = later();
		const { element, field, question, body, opened } = await onThread({
			'mail-draft-create': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
			'mail-draft-update': [update.answer],
		});
		typeInto(body, 'A.');
		element.save();
		await until(() => element.draftLine.startsWith('Draft saved'), 'A saved');
		typeInto(body, 'B.');
		element.save();
		typeInto(body, 'A.');
		element.go('thread/2');
		await settle();
		expect(opened()).toEqual([1]);
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => field('.discard-writing'), 'the question, with Discard');
		await settle();
		expect(opened()).toEqual([1]);
		expect(question()).not.toBeNull();
		expect(field('.body')?.value).toBe('A.');
	});

	it('finding 12: an open asked during Send waits for the whole send, its confirmation included', async () => {
		const create = later();
		const sending = later();
		const { element, question, body, opened, named } = await onThread({
			'mail-draft-create': [create.answer],
			'mail-draft-show': [ok(draftData(9, 1, { ...ofThread1, body: 'See you Thursday.' }))],
			'mail-draft-send': [sending.answer],
		});
		typeInto(body, 'See you Thursday.');
		element.send();
		await until(() => named('mail-draft-create').length === 1, 'the save');
		element.go('thread/2');
		await until(question, 'the open held');
		create.give(ok(draftData(9, 1, { ...ofThread1, body: 'See you Thursday.' })));
		await until(() => named('mail-draft-send').length === 1, 'the send asked');
		expect(opened()).toEqual([1]);
		sending.give(ok({ draft: 9, revision: 1, state: 'sent' }));
		await until(() => opened().includes(2), 'thread 2, once the send settled');
		expect(question()).toBeNull();
	});

	it('finding 13: a new message saved while another draft is asked for does not move the route', async () => {
		const create = later();
		const shown = await onNewMessage({
			...drafts,
			'mail-account-list': [accounts],
			'mail-draft-create': [create.answer],
		});
		typeInto(shown.body, 'Hello.');
		shown.element.saveDraft();
		await until(() => shown.named('mail-draft-create').length === 1, 'the save');
		shown.element.route = 'draft/5';
		await until(shown.question, 'the question');
		create.give(ok(draftData(7, 1, { body: 'Hello.' })));
		await settle();
		// The shell echoes any route Mail names.
		if (shown.routes.includes('draft/7')) shown.element.route = 'draft/7';
		await until(() => shown.field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
		expect(shown.routes).not.toContain('draft/7');
		expect(shown.question()).toBeNull();
	});

	it('finding 14: New message cancels an open asked of before, so no Discard covers it', async () => {
		const { element, field, question, body } = await onThread({
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
			'mail-account-list': [accounts],
		});
		typeInto(body, 'See you Thursday.');
		element.go('drafts');
		await until(() => field('.new-message'), 'the list');
		element.go('thread/2');
		await until(question, 'the question');
		element.newMessage();
		typeInto(await until(() => field('.draft-body'), 'the new message'), 'Hello.');
		await settle();
		expect(question()).toBeNull();
		expect(field('.discard-writing')).toBeNull();
		expect(field('.draft-body')?.value).toBe('Hello.');
	});

	it('finding 15: V8 writing typed back to what was saved keeps the open asked (review pass 9)', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		element.go('draft/5');
		await until(question, 'the question');
		typeInto(body, "Draft 3's text.");
		await settle();
		expect(question()).not.toBeNull();
		expect(read()).toEqual([3]);
		expect(field('.draft-body')?.value).toBe("Draft 3's text.");
	});

	it('finding 15: V9 writing kept apart, discarded, lets the open asked go ahead', async () => {
		const { element, question, read } = await onKeptApart('Mine.');
		element.go('replyset/2');
		await until(question, 'the question');
		element.replysetAct('discardUnsent');
		await until(() => element.replysetTitle === 'Reply set 2', 'set 2');
		expect(question()).toBeNull();
		expect(read()).toContain(2);
	});

	it('finding 16: while a Save runs the question offers no Discard, and the draft opens once saved', async () => {
		const update = later();
		const { element, field, question, body } = await onDraft({
			'mail-draft-update': [update.answer],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		element.go('draft/5');
		await until(question, 'the question');
		expect(field('.discard-writing')).toBeNull();
		expect(field('#unsaved-text')?.textContent).toBe(
			'Waiting for Mail to finish with your writing in draft 3 before draft 5 opens.'
		);
		update.give(ok(draftData(3, 2, { body: 'A better note.' })));
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
		expect(question()).toBeNull();
	});

	it('finding 17: Keep editing gives focus back to a control outside Mail that asked', async () => {
		const { element, field, question, body } = await onDraft();
		typeInto(body, 'A better note.');
		const outside = document.createElement('button');
		document.body.append(outside);
		mounted.push(outside);
		outside.focus();
		expect(document.activeElement).toBe(outside);
		element.route = 'draft/5';
		await until(question, 'the question');
		await until(
			() => element.shadowRoot?.activeElement === field('.keep-editing'),
			'focus on Keep editing'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await until(() => document.activeElement === outside, 'focus back outside');
	});

	it('finding 18: writing V9 keeps apart once Mail sent its reply is asked about, and kept', async () => {
		const { element, field, question, read } = await onKeptApart('Mine.');
		element.go('replyset/2');
		await until(question, 'the question');
		// Since review pass 5 (finding 43), writing kept apart is said kept apart, never unsaved.
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is kept apart here. If you open reply set 2, the copy here is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(read()).not.toContain(2);
		expect(element.replysetUnsent.map((row) => row.text)).toEqual(['Mine.']);
	});
});

// Review pass 3 (Astra): each finding, failing on the third pass's sources (`0925c74fe`).

/** Takes the element out of the page and puts it back, as a host that moves its mount does. */
function reconnect(element: MailReply, into: ParentNode = document.body): void {
	element.remove();
	into.append(element);
}

describe('review pass 3 (#4338)', () => {
	it('finding 19: a reconnect keeps a local open of another draft asked, and reads nothing', async () => {
		const { element, field, question, body, read } = await onDraft();
		typeInto(body, 'A better note.');
		element.go('draft/5');
		await until(question, 'the question');
		reconnect(element);
		await settle();
		expect(read()).toEqual([3]);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open draft 5, it is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(read()).toEqual([3]);
		expect(field('.draft-body')?.value).toBe('A better note.');
	});

	it('finding 19: a reconnect keeps a new message asked about the draft it asked for', async () => {
		const shown = await onNewMessage({ ...drafts, 'mail-account-list': [accounts] });
		typeInto(shown.body, 'Hello.');
		shown.element.go('draft/5');
		await until(shown.question, 'the question');
		reconnect(shown.element);
		await settle();
		expect(shown.field('#unsaved-text')?.textContent).toBe(
			'Your writing in the new message is not saved. If you open draft 5, it is discarded.'
		);
		press(shown.field('.discard-writing'));
		await until(() => shown.field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
	});

	it('finding 20: a reconnect during a first Save takes the draft it made, so none is made twice', async () => {
		const create = later();
		const shown = await onNewMessage({
			...drafts,
			'mail-account-list': [accounts],
			'mail-draft-create': [create.answer],
		});
		typeInto(shown.body, 'Hello.');
		shown.element.saveDraft();
		await until(() => shown.named('mail-draft-create').length === 1, 'the save');
		shown.element.go('draft/5');
		await until(shown.question, 'the open held');
		reconnect(shown.element);
		await settle();
		create.give(ok(draftData(7, 1, { body: 'Hello.' })));
		await settle();
		// Asked again about writing Mail saved, the person would keep editing and save.
		if (shown.question()) press(shown.field('.keep-editing'));
		await settle();
		shown.element.saveDraft();
		await settle();
		expect(shown.named('mail-draft-create')).toHaveLength(1);
		await until(() => shown.field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
	});

	it('finding 21: a reconnect during a new message’s account lookup keeps its account for Save', async () => {
		const lookup = later();
		const shown = await onNewMessage(
			{
				...drafts,
				'mail-account-list': [lookup.answer],
				'mail-draft-create': [ok(draftData(7, 1, { body: 'Hello.' }))],
			},
			false
		);
		typeInto(shown.body, 'Hello.');
		shown.element.route = 'draft/5';
		await until(shown.question, 'the question');
		reconnect(shown.element);
		await settle();
		lookup.give(accounts);
		await until(shown.question, 'the question, still asked');
		press(shown.field('.keep-editing'));
		await until(() => !shown.question(), 'the question to close');
		shown.element.saveDraft();
		await settle();
		expect(shown.element.viewNotice).not.toContain('No account');
		expect(shown.named('mail-draft-create')).toHaveLength(1);
	});

	// Since review pass 9 only V9's writing typed back is let go, so V9 lets the open go here.
	it('finding 22: an open let go by typing back yields to a newer route from the shell', async () => {
		const { element, field, question, reply, read } = await onSet();
		typeInto(reply, 'Draft three.');
		element.route = 'replyset/2';
		await until(question, 'the question');
		typeInto(reply, 'Yes.');
		element.route = 'replyset/3';
		await settle();
		await settle();
		expect(element.view).toEqual({ view: 'replyset', replyset: 3 });
		expect(read()).not.toContain(2);
		await until(() => element.replysetTitle === 'Reply set 3' && field(replyThree), 'set 3');
	});

	it('finding 23: a Save settled while Mail is disconnected opens nothing until Mail is back', async () => {
		const create = later();
		const { element, question, body, opened, routes } = await onThread({
			'mail-draft-create': [create.answer],
		});
		typeInto(body, 'See you Thursday.');
		element.save();
		element.go('thread/2');
		await until(question, 'the open held');
		element.remove();
		create.give(ok(draftData(9, 1, { ...ofThread1, body: 'See you Thursday.' })));
		await settle();
		expect(routes).not.toContain('thread/2');
		expect(opened()).toEqual([1]);
		document.body.append(element);
		await until(() => opened().includes(2), 'thread 2, once Mail is back');
		expect(routes).toContain('thread/2');
	});

	it('finding 24: Keep editing gives focus back to a shell control outside the mount’s shadow root', async () => {
		const holder = document.createElement('div');
		document.body.append(holder);
		mounted.push(holder);
		const { element, field, question, body } = await onDraft(
			{},
			holder.attachShadow({ mode: 'open' })
		);
		typeInto(body, 'A better note.');
		const outside = document.createElement('button');
		document.body.append(outside);
		mounted.push(outside);
		outside.focus();
		expect(document.activeElement).toBe(outside);
		element.route = 'draft/5';
		await until(question, 'the question');
		await until(
			() => element.shadowRoot?.activeElement === field('.keep-editing'),
			'focus on Keep editing'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await until(() => document.activeElement === outside, 'focus back outside');
	});

	it('finding 25: a preview read for Send holds no open of another set', async () => {
		const preview = later();
		const shown = await mount('replyset/1', {
			...sets,
			'mail-replyset-part-preview': [preview.answer],
		});
		await until(() => shown.field(replyThree)?.value === 'Yes.', 'reply 3');
		previewPartOn(shown.element, [3]);
		await until(() => shown.named('mail-replyset-part-preview').length === 1, 'the preview');
		shown.element.go('replyset/2');
		await until(() => shown.element.replysetTitle === 'Reply set 2', 'set 2, unasked');
		expect(shown.question()).toBeNull();
	});
});

// Review pass 4 (Astra): each finding, failing on the fourth pass's sources (`14a6454f5`).

/** Dispatches `batch-review-preview` to `element` on the real kit path. */
function previewPartOn(element: MailReply, ids: number[], part = 1): void {
	const batch = element.replysetBatch;
	element.onBatchReviewPreview(
		new CustomEvent('batch-review-preview', {
			detail: { copy: batch?.copy ?? 0, revision: batch?.revision ?? 0, part, ids },
		})
	);
}

/** Dispatches `batch-review-act` to `element` on the real kit path. */
function actPartOn(element: MailReply, ids: number[], part = 1): void {
	const batch = element.replysetBatch;
	element.onBatchReviewAct(
		new CustomEvent('batch-review-act', {
			detail: { copy: batch?.copy ?? 0, revision: batch?.revision ?? 0, part, ids },
		})
	);
}

/** A proposed story as Mail opens it, and the calls that open it. */
const story = {
	story: 1,
	kind: 'stream',
	by: 'proposed',
	messages: 3,
	exceptions: 0,
	lastDate: 1_764_800_000_000,
	content: { trust: 'content', title: 'List 1', listId: 'list1.example.com' },
};
const stories: Record<string, Answer[]> = {
	'mail-story-open': [
		ok({ story, kindsShown: [], kindsCut: false, only: 'every', messages: [], nextCursor: null }),
	],
	'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: '1.1' })],
	'mail-story-list': [ok({ stories: [story], nextCursor: null })],
	'mail-status': [quiet],
};

/** A search hit chosen in V3, as the person ticks it. */
const hit = { message: 101, thread: 11, account: 1 } as HitRow;

/** Says the update of reply 3 to `text` as Mail would store it, at `revision`. */
const setWith = (revision: number, text: string) =>
	ok(replysetData(1, revision, [...written(2), { reply: 3, text, differs: true }]));

describe('review pass 4 (#4338)', () => {
	it('finding 26: after a V2 Save of unknown outcome, the reply read again is the saved baseline', async () => {
		const update = later();
		const { element, field, question, body, opened, named } = await onThread({
			'mail-draft-create': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
			'mail-draft-update': [update.answer],
			'mail-draft-show': [
				() =>
					ok(
						draftData(9, 2, {
							to: ['writer10@example.com'],
							subject: String(named('mail-draft-update')[0]?.input.subject),
							body: 'B.',
						})
					),
			],
		});
		typeInto(body, 'A.');
		element.save();
		await until(() => element.draftLine.startsWith('Draft saved'), 'A saved');
		typeInto(body, 'B.');
		element.save();
		typeInto(body, 'A.');
		element.go('thread/2');
		await settle();
		expect(opened()).toEqual([1]);
		update.give(failed('MOUNT_TIMEOUT'));
		await until(() => field('.discard-writing'), 'the question, with Discard');
		await settle();
		expect(named('mail-draft-show')).toHaveLength(1);
		expect(opened()).toEqual([1]);
		expect(question()).not.toBeNull();
		expect(field('.body')?.value).toBe('A.');
	});

	it('finding 26: with no read after a V2 Save of unknown outcome, the edit stays guarded', async () => {
		const update = later();
		const { element, field, question, body, opened } = await onThread({
			'mail-draft-create': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
			'mail-draft-update': [update.answer],
			'mail-draft-show': [failed('MOUNT_TIMEOUT')],
		});
		typeInto(body, 'A.');
		element.save();
		await until(() => element.draftLine.startsWith('Draft saved'), 'A saved');
		typeInto(body, 'B.');
		element.save();
		typeInto(body, 'A.');
		element.go('thread/2');
		await settle();
		update.give(failed('MOUNT_TIMEOUT'));
		await until(() => field('.discard-writing'), 'the question, with Discard');
		await settle();
		expect(opened()).toEqual([1]);
		expect(question()).not.toBeNull();
		// Since review pass 9, A typed after B was submitted is not what the lost Save carried: said not saved.
		expect(field('#unsaved-title')?.textContent).toBe('You have unsaved changes');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in your reply to thread 1 is not saved. If you open thread 2, it is discarded.'
		);
	});

	it('finding 26: with nothing typed after a V2 Save of unknown outcome, Mail may already have it', async () => {
		const { element, field, body, opened } = await onSavedReply({
			'mail-draft-update': [failed('MOUNT_TIMEOUT')],
			'mail-draft-show': [failed('MOUNT_TIMEOUT')],
		});
		typeInto(body, 'B.');
		await element.save();
		element.go('thread/2');
		await until(() => field('.discard-writing'), 'the question, with Discard');
		expect(opened()).toEqual([1]);
		expect(field('#unsaved-title')?.textContent).toBe('Your writing may not be saved');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Mail may already have saved your writing in your reply to thread 1, but that is not known. If you open thread 2, the copy here is discarded.'
		);
	});

	it('finding 27: after a V8 Save of unknown outcome, the draft read again is the saved baseline', async () => {
		let stored = "Draft 3's text.";
		let revision = 1;
		const { element, field, question, body, named } = await onDraft({
			'mail-draft-show': [
				(input) =>
					ok(
						draftData(Number(input.draft), input.draft === 3 ? revision : 1, {
							body: input.draft === 3 ? stored : `Draft ${input.draft}'s text.`,
						})
					),
			],
			'mail-draft-update': [
				(input) => {
					stored = String(input.body);
					revision = 2;
					return failed('MOUNT_TIMEOUT');
				},
			],
		});
		typeInto(body, 'B.');
		element.saveDraft();
		await until(() => named('mail-draft-update').length === 1 && !element.draftsBusy, 'the save');
		// The previous body typed back differs from what Mail now holds: opening another draft would lose it.
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
		expect(field('.draft-body')?.value).toBe("Draft 3's text.");
		expect(named('mail-draft-show').map((call) => call.input.draft)).not.toContain(5);
	});

	it('finding 28: the question names a thread reply and a new message the open would both erase', async () => {
		const { element, field, question, body } = await onThread({
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
			'mail-account-list': [accounts],
		});
		typeInto(body, 'See you Thursday.');
		element.go('drafts');
		await until(() => field('.new-message'), 'the list');
		element.newMessage();
		typeInto(await until(() => field('.draft-body'), 'the new message'), 'Hello.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in your reply to thread 1 and the new message is not saved. If you open thread 2, both are discarded.'
		);
		expect(field('.discard-writing')?.textContent?.trim()).toBe('Discard both and open thread 2');
	});

	// On V9, where writing typed back to Mail's text is let go, so the open queues (review follow-up, finding 102).
	it('finding 29, finding 102: a queued open checks the writing again as it runs, so a newer edit is asked about', async () => {
		const { element, field, question, reply, read } = await onSet();
		typeInto(reply, 'Draft three.');
		element.route = 'replyset/2';
		await until(question, 'the question');
		// Typed back to Mail's text, nothing is lost and the open queues; typed again before it runs, it is asked about.
		typeInto(reply, 'Yes.');
		typeInto(reply, 'Another three.');
		await settle();
		expect(read()).toEqual([1]);
		expect(element.replysetTitle).toBe('Reply set 1');
		expect(field(replyThree)?.value).toBe('Another three.');
		expect(question()).not.toBeNull();
		expect(field('.discard-writing')).not.toBeNull();
	});

	// Since review pass 9 only V9's writing typed back is let go, so V9 queues the open here.
	it('finding 29: a queued open waits while Mail is disconnected, and opens once it is back', async () => {
		const { element, field, question, reply, read, routes } = await onSet();
		typeInto(reply, 'Draft three.');
		element.go('replyset/2');
		await until(question, 'the question');
		typeInto(reply, 'Yes.');
		element.remove();
		await settle();
		expect(read()).toEqual([1]);
		expect(routes).not.toContain('replyset/2');
		document.body.append(element);
		await until(
			() => element.replysetTitle === 'Reply set 2' && field(replyThree),
			'set 2, once back'
		);
		expect(routes).toContain('replyset/2');
	});

	it('finding 30: a reply set made from Search yields to a newer open asked about', async () => {
		const create = later();
		const { element, field, question, body, routes, named } = await onThread({
			...sets,
			'mail-replyset-create': [create.answer],
		});
		typeInto(body, 'See you Thursday.');
		element.go('search');
		await until(() => element.view.view === 'search', 'search');
		element.chooseHit(hit, true);
		void element.startReplySet();
		await until(() => named('mail-replyset-create').length === 1, 'the create');
		element.go('thread/2');
		await until(question, 'the question');
		create.give(ok(replysetData(7, 1, written(3))));
		await settle();
		await settle();
		expect(question()).not.toBeNull();
		expect(field('#unsaved-text')?.textContent).toContain('If you open thread 2');
		expect(routes).not.toContain('replyset/7');
		expect(named('mail-replyset-show')).toHaveLength(0);
	});

	it('finding 30: a reply set made from Search while Mail is disconnected opens nothing', async () => {
		const create = later();
		const shown = await mount('search', { ...sets, 'mail-replyset-create': [create.answer] });
		await until(() => shown.element.view.view === 'search', 'search');
		shown.element.chooseHit(hit, true);
		void shown.element.startReplySet();
		await until(() => shown.named('mail-replyset-create').length === 1, 'the create');
		shown.element.remove();
		create.give(ok(replysetData(7, 1, written(3))));
		await settle();
		expect(shown.routes).not.toContain('replyset/7');
		expect(shown.named('mail-replyset-show')).toHaveLength(0);
	});

	it('finding 31: V9 says Mail may already have saved writing whose Save’s outcome is unknown', async () => {
		const mail: { now: CommandResult<unknown> } = { now: ok(replysetData(1, 4, written(3))) };
		const shown = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => (input.replyset === 2 ? ok(replysetData(2, 4, written(3))) : mail.now),
			],
			// Since review pass 6, a read that says what Mail holds settles the outcome: here the read after fails too.
			'mail-replyset-update': [
				() => {
					mail.now = failed('MOUNT_TIMEOUT');
					return failed('MOUNT_TIMEOUT');
				},
			],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (shown.field(replyThree)?.value === 'Yes.' ? shown.field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		shown.element.saveReplysetReply(3);
		await until(
			() => shown.named('mail-replyset-show').length === 2 && !shown.element.replysetBusy,
			'the read after the save'
		);
		shown.element.go('replyset/2');
		await until(shown.question, 'the question');
		const text = shown.field('#unsaved-text')?.textContent ?? '';
		expect(text).not.toContain('is not saved');
		expect(text).toBe(
			'Mail may already have saved your writing in reply set 1, but that is not known. If you open reply set 2, the copy here is discarded.'
		);
		expect(shown.field('.discard-writing')).not.toBeNull();
	});

	it('finding 32: a successful V9 Save lets another set open without waiting for the read after it', async () => {
		const after = later();
		let reads = 0;
		const shown = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => {
					if (input.replyset === 2) return ok(replysetData(2, 4, written(3)));
					reads++;
					return reads === 1 ? ok(replysetData(1, 4, written(3))) : after.answer();
				},
			],
			'mail-replyset-update': [setWith(5, 'Draft three.')],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (shown.field(replyThree)?.value === 'Yes.' ? shown.field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		shown.element.saveReplysetReply(3);
		await until(() => reads === 2, 'the read after the save');
		shown.element.go('replyset/2');
		await until(() => shown.element.replysetTitle === 'Reply set 2', 'set 2, not waiting');
		expect(shown.question()).toBeNull();
		after.give(setWith(5, 'Draft three.'));
	});

	it('finding 33: a preview begun while a question is asked keeps its Discard', async () => {
		const preview = later();
		const { element, field, named } = await onKeptApart('Mine.', {
			'mail-replyset-part-preview': [preview.answer],
		});
		element.go('replyset/2');
		await until(() => field('.discard-writing'), 'the question, with Discard');
		previewPartOn(element, [3]);
		await until(() => named('mail-replyset-part-preview').length === 1, 'the preview');
		await settle();
		expect(field('.discard-writing')).not.toBeNull();
		// Since review pass 5 (finding 43), the question about writing kept apart asks under its own title.
		expect(field('#unsaved-title')?.textContent).toBe('Your writing is kept apart');
	});

	it('sweep: a story dismissed while another thread is asked about keeps the question', async () => {
		const dismiss = later();
		const { element, question, body, routes, named } = await onThread({
			...stories,
			'mail-story-dismiss': [dismiss.answer],
		});
		typeInto(body, 'See you Thursday.');
		element.go('story/1');
		await until(() => element.storyCard, 'the story');
		void element.dismissOpenStory();
		await until(() => named('mail-story-dismiss').length === 1, 'the dismiss');
		element.go('thread/2');
		await until(question, 'the question');
		dismiss.give(ok({}));
		await settle();
		await settle();
		expect(question()).not.toBeNull();
		expect(routes).not.toContain('stories');
		expect(element.view).toEqual({ view: 'story', story: 1 });
	});
});

// Review pass 5 (Astra): each finding, failing on the fifth pass's sources (`33e9a4489`).

/** V2 on thread 1 whose reply was saved as draft 9 holding `A.`, with `extra` answering the calls after. */
async function onSavedReply(extra: Record<string, Answer[]> = {}) {
	const shown = await onThread({
		'mail-draft-create': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
		...extra,
	});
	typeInto(shown.body, 'A.');
	shown.element.save();
	await until(() => shown.element.draftLine.startsWith('Draft saved'), 'A saved');
	return shown;
}

/**
 * V9 on set 1 with reply 3 typed as `Draft three.` and saved, Mail's reads of set 1 after the first given by `after`,
 * and `extra` answering the other calls.
 */
async function onSetSaved(
	update: Answer,
	after: () => CommandResult<unknown>,
	extra: Record<string, Answer[]> = {}
) {
	let reads = 0;
	const shown = await mount('replyset/1', {
		'mail-replyset-show': [
			(input) => {
				if (input.replyset === 2) return ok(replysetData(2, 4, written(3)));
				reads++;
				return reads === 1 ? ok(replysetData(1, 4, written(3))) : after();
			},
		],
		'mail-replyset-update': [update],
		'mail-status': [quiet],
		...extra,
	});
	const reply = await until(
		() => (shown.field(replyThree)?.value === 'Yes.' ? shown.field(replyThree) : null),
		'reply 3'
	);
	typeInto(reply, 'Draft three.');
	shown.element.saveReplysetReply(3);
	await until(() => reads === 2, 'the read after the save');
	return { ...shown, reply };
}

describe('review pass 5 (#4338)', () => {
	it('finding 34: a V2 Save after a lost answer keeps the revision the reply was edited on', async () => {
		const { element, body, named } = await onSavedReply({
			'mail-draft-update': [failed('MOUNT_TIMEOUT')],
			// Another writer's change, read after the lost answer.
			'mail-draft-show': [ok(draftData(9, 2, { ...ofThread1, body: 'C.' }))],
		});
		typeInto(body, 'B.');
		element.save();
		await until(
			() => named('mail-draft-show').length === 1 && element.phase === 'ready',
			'the read after the lost answer'
		);
		element.save();
		await until(() => named('mail-draft-update').length === 2, 'the second save');
		expect(named('mail-draft-update')[1]?.input.revision).toBe(1);
	});

	it('finding 35: after a V8 conflict whose read failed, the edit stays guarded', async () => {
		const { element, field, question, body } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				failed('MOUNT_TIMEOUT'),
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
			'mail-draft-update': [failed('DRAFT_CHANGED')],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		await until(() => !element.draftsBusy && element.viewNotice !== '', 'the conflict');
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
		// Since review pass 9, V8 says nothing of what Mail holds: a conflict wrote nothing, so the writing is not saved.
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open draft 5, it is discarded.'
		);
	});

	it('finding 35: after a V2 conflict whose read failed, the edit stays guarded', async () => {
		const { element, question, body, opened, named } = await onSavedReply({
			'mail-draft-update': [failed('DRAFT_CHANGED')],
			'mail-draft-show': [failed('MOUNT_TIMEOUT')],
		});
		typeInto(body, 'B.');
		element.save();
		await until(
			() => named('mail-draft-show').length === 1 && element.phase === 'ready',
			'the failed read'
		);
		typeInto(body, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(opened()).toEqual([1]);
	});

	it('finding 36: while a new message’s first Save runs, the question offers no Discard of both', async () => {
		const create = later();
		const { element, field, question, body } = await onThread({
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
			'mail-account-list': [accounts],
			'mail-draft-create': [create.answer],
		});
		typeInto(body, 'See you Thursday.');
		element.go('drafts');
		await until(() => field('.new-message'), 'the list');
		element.newMessage();
		typeInto(await until(() => field('.draft-body'), 'the new message'), 'Hello.');
		await until(() => element.draftFrom === 'From me@example.com', 'its account');
		element.saveDraft();
		element.go('thread/2');
		await until(question, 'the question');
		expect(field('.discard-writing')).toBeNull();
		expect(field('#unsaved-text')?.textContent).toBe(
			'Waiting for Mail to finish with your writing in the new message before thread 2 opens.'
		);
		create.give(ok(draftData(7, 1, { to: [], body: 'Hello.' })));
		await until(() => field('.discard-writing'), 'the question, with Discard');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in your reply to thread 1 is not saved. If you open thread 2, it is discarded.'
		);
	});

	it('finding 37: a draft opened while its discard from the list runs opens once it settles', async () => {
		const discard = later();
		let state = 'open';
		const { element, field, question } = await mount('drafts', {
			'mail-draft-list': [ok({ drafts: [draftData(3, 1)], nextCursor: null })],
			'mail-draft-show': [
				(input) => ok(draftData(Number(input.draft), state === 'open' ? 1 : 2, { state })),
			],
			'mail-draft-discard': [discard.answer],
		});
		await until(() => field('.new-message') && !element.draftsLoading, 'the list');
		element.discardDraft(3);
		element.go('draft/3');
		await settle();
		expect(field('.discard-writing')).toBeNull();
		state = 'discarded';
		discard.give(ok(draftData(3, 2, { state })));
		await until(() => element.draftState === 'discarded', 'draft 3, discarded');
		expect(element.draftEditable).toBe(false);
		expect(question()).toBeNull();
	});

	it('finding 38: the shell’s late echo of Mail’s own move keeps the question asked since', async () => {
		const { element, field, question, body, opened } = await onThread();
		typeInto(body, 'See you Thursday.');
		element.go('search');
		await until(() => element.view.view === 'search', 'search');
		element.go('thread/2');
		await until(question, 'the question');
		element.route = 'search'; // The shell's echo of Mail's move to Search.
		await settle();
		expect(question()).not.toBeNull();
		press(field('.discard-writing'));
		await until(() => opened().includes(2), 'thread 2');
	});

	it('finding 39: opening the route shown again yields an older reply set’s open', async () => {
		const create = later();
		const shown = await mount('search', { ...sets, 'mail-replyset-create': [create.answer] });
		await until(() => shown.element.view.view === 'search', 'search');
		shown.element.chooseHit(hit, true);
		void shown.element.startReplySet();
		await until(() => shown.named('mail-replyset-create').length === 1, 'the create');
		shown.element.go('search');
		create.give(ok(replysetData(7, 1, written(3))));
		await settle();
		await settle();
		expect(shown.routes).not.toContain('replyset/7');
		expect(shown.element.view.view).toBe('search');
	});

	it('finding 40: a thread or reply set opened over V8 writing asks first', async () => {
		const { element, field, question, body, named } = await onDraft({ ...threads, ...sets });
		typeInto(body, 'A better note.');
		element.threadText = '2';
		element.openTyped();
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open thread 2, it is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		element.go('replyset/2');
		await until(question, 'the question for reply set 2');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open reply set 2, it is discarded.'
		);
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		await settle();
		expect(named('mail-thread-open')).toHaveLength(0);
		expect(named('mail-replyset-show')).toHaveLength(0);
		expect(field('.draft-body')?.value).toBe('A better note.');
	});

	it('finding 41: V2 recipients typed back to Mail’s own form of what was saved still ask (review pass 9)', async () => {
		const { element, field, question, body, opened } = await onThread({
			'mail-draft-create': [
				ok(
					draftData(9, 1, {
						to: ['ada@example.com', 'bob@example.com'],
						subject: 'Re: Thread 1',
						body: 'A.',
					})
				),
			],
		});
		typeInto(field('.to') as Field, 'ada@example.com; bob@example.com');
		typeInto(body, 'A.');
		element.save();
		await until(() => element.draftLine.startsWith('Draft saved'), 'saved');
		typeInto(field('.to') as Field, 'ada@example.com, bob@example.com');
		element.go('thread/2');
		await until(question, 'the question');
		await settle();
		expect(opened()).toEqual([1]);
		expect(field('.to')?.value).toBe('ada@example.com, bob@example.com');
	});

	it('finding 41: V8 recipients typed back to Mail’s own form of what was saved still ask (review pass 9)', async () => {
		const { element, field, question, read } = await onDraft({
			'mail-draft-update': [
				ok(
					draftData(3, 2, { to: ['ada@example.com', 'bob@example.com'], body: "Draft 3's text." })
				),
			],
		});
		typeInto(field('.draft-to') as Field, 'ada@example.com; bob@example.com');
		element.saveDraft();
		await until(() => element.draftSaveLine === 'Saved, at revision 2', 'saved');
		typeInto(field('.draft-to') as Field, 'ada@example.com, bob@example.com');
		element.go('draft/5');
		await until(question, 'the question');
		await settle();
		expect(read()).toEqual([3]);
		expect(field('.draft-to')?.value).toBe('ada@example.com, bob@example.com');
	});

	it('finding 42: a V9 Save whose answer was lost holds no open while only its read runs', async () => {
		const after = later();
		const { element, field } = await onSetSaved(
			() => failed('MOUNT_TIMEOUT'),
			() => after.answer()
		);
		element.go('replyset/2');
		await until(() => field('.discard-writing'), 'the question, with Discard');
		expect(field('#unsaved-title')?.textContent).toBe('Your writing may not be saved');
		after.give(ok(replysetData(1, 4, written(3))));
	});

	it('finding 43: V9 writing kept apart is not said unsaved when Mail sent that text', async () => {
		const { element, field, question } = await onKeptApart('Mine.', {}, 'Mine.');
		element.go('replyset/2');
		await until(question, 'the question');
		const text = field('#unsaved-text')?.textContent ?? '';
		expect(text).not.toContain('is not saved');
		expect(text).toBe(
			'Your writing in reply set 1 is kept apart here. If you open reply set 2, the copy here is discarded.'
		);
		expect(field('#unsaved-title')?.textContent).toBe('Your writing is kept apart');
		expect(field('.discard-writing')).not.toBeNull();
	});

	it('sweep: after a V9 conflict whose read failed, the edit stays guarded', async () => {
		const { element, field, question, reply } = await onSetSaved(failed('REPLYSET_CHANGED'), () =>
			failed('MOUNT_TIMEOUT')
		);
		await until(() => !element.replysetBusy, 'the conflict');
		typeInto(reply, 'Yes.');
		element.go('replyset/2');
		await until(question, 'the question');
		// Since review pass 6 (finding 51), what Mail holds is said not known, not that the writing is not saved.
		expect(field('#unsaved-text')?.textContent).toBe(
			'What Mail holds of your writing in reply set 1 is not known. If you open reply set 2, the copy here is discarded.'
		);
	});

	it('sweep: a V2 Save whose answer was lost holds no open while only its read runs', async () => {
		const after = later();
		const { element, field, body, named } = await onSavedReply({
			'mail-draft-update': [failed('MOUNT_TIMEOUT')],
			'mail-draft-show': [after.answer],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-show').length === 1, 'the read after the lost answer');
		element.go('thread/2');
		await until(() => field('.discard-writing'), 'the question, with Discard');
		expect(field('#unsaved-title')?.textContent).toBe('Your writing may not be saved');
		after.give(ok(draftData(9, 1, { ...ofThread1, body: 'A.' })));
	});

	// Since review pass 9, V8 reads nothing after a lost answer (that read served only the shared baseline).
	it('sweep: a V8 Save whose answer was lost holds no open once it is answered', async () => {
		const { element, field, body, named } = await onDraft({
			'mail-draft-update': [failed('MOUNT_TIMEOUT')],
		});
		typeInto(body, 'B.');
		element.saveDraft();
		await until(
			() => named('mail-draft-update').length === 1 && !element.draftsBusy,
			'the lost answer'
		);
		element.go('draft/5');
		await until(() => field('.discard-writing'), 'the question, with Discard');
		expect(field('#unsaved-title')?.textContent).toBe('Your writing may not be saved');
		expect(named('mail-draft-show').map((call) => call.input.draft)).toEqual([3]);
	});

	it('sweep: after a V2 Send met a change it could not read, the edit stays guarded', async () => {
		const { element, question, body, opened, named } = await onSavedReply({
			'mail-draft-show': [failed('DRAFT_CHANGED'), failed('MOUNT_TIMEOUT')],
		});
		element.send();
		await until(
			() => named('mail-draft-show').length === 2 && element.phase === 'ready',
			'the failed read'
		);
		typeInto(body, 'B.');
		typeInto(body, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(opened()).toEqual([1]);
	});

	it('sweep: after a V8 Send met a change it could not read, the edit stays guarded', async () => {
		const { element, question, body, named } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				failed('DRAFT_CHANGED'),
				failed('MOUNT_TIMEOUT'),
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
		});
		element.sendDraft();
		await until(
			() => named('mail-draft-show').length === 3 && !element.draftsBusy,
			'the failed read'
		);
		typeInto(body, 'Another note.');
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
	});

	it('sweep: a late echo of Mail’s earlier move ends on the route the shell names last', async () => {
		const { element, field } = await onThread({
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		});
		element.go('search');
		await until(() => element.view.view === 'search', 'search');
		element.go('drafts');
		await until(() => field('.new-message'), 'the list');
		// Since review pass 6 (finding 48), a route the shell names that is not Mail's newest move is a request: the shell
		// names its latest route after the late one, and Mail ends there.
		element.route = 'search'; // The shell's echo of the move to Search, arriving late.
		await settle();
		element.route = 'drafts'; // The shell's latest route.
		await until(() => field('.new-message'), 'the list again');
		expect(element.view.view).toBe('drafts');
	});
});

// Review pass 6 (Astra): each finding, failing on the sixth pass's sources (`0b3a7e3f8`).

describe('review pass 6 (#4338)', () => {
	it('finding 44: V2 holds an open while it reads the draft again after a conflict', async () => {
		const after = later();
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-update': [failed('DRAFT_CHANGED')],
			'mail-draft-show': [after.answer],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-show').length === 1, 'the read after the conflict');
		typeInto(body, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		after.give(ok(draftData(9, 2, { ...ofThread1, body: 'C.' })));
		await until(() => element.phase === 'ready', 'the read');
		await settle();
		expect(opened()).toEqual([1]);
		expect(field('.discard-writing')).not.toBeNull();
		expect(field('.body')?.value).toBe('A.');
	});

	it('finding 45: after a V9 Save and its read both time out, writing typed back stays guarded', async () => {
		const { element, field, question, reply, named } = await onSetSaved(
			failed('MOUNT_TIMEOUT'),
			() => failed('MOUNT_TIMEOUT')
		);
		await until(() => !element.replysetBusy, 'the read after the save');
		typeInto(reply, 'Yes.');
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		expect(field('#unsaved-text')?.textContent).toBe(
			'What Mail holds of your writing in reply set 1 is not known. If you open reply set 2, the copy here is discarded.'
		);
	});

	it('finding 46: a V9 read that succeeds while asked is compared with the writing before the open goes', async () => {
		let after = 0;
		const { element, field, question, reply, named } = await onSetSaved(
			failed('REPLYSET_CHANGED'),
			() => (++after === 1 ? failed('MOUNT_TIMEOUT') : setWith(5, 'Elsewhere.'))
		);
		await until(() => !element.replysetBusy, 'the conflict');
		typeInto(reply, 'Yes.');
		element.go('replyset/2');
		await until(question, 'the question');
		element.replysetAct('recheck');
		await until(() => after === 2 && !element.replysetBusy, 'the read again');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is not saved. If you open reply set 2, it is discarded.'
		);
	});

	it('finding 47: V2 compares its writing with what V8 saved of the same draft', async () => {
		const { element, field, question, body, opened } = await onSavedReply({
			'mail-draft-show': [
				(input) => ok(draftData(Number(input.draft), 1, { ...ofThread1, body: 'A.' })),
			],
			'mail-draft-update': [ok(draftData(9, 2, { ...ofThread1, body: 'B.' }))],
		});
		typeInto(body, 'X.'); // An edit left in V2.
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8');
		typeInto(field('.draft-body') as Field, 'B.');
		element.saveDraft();
		await until(() => element.draftSaveLine === 'Saved, at revision 2', 'B saved in V8');
		element.go('thread/1');
		await until(() => field('.body')?.value === 'X.', 'the reply, as left');
		typeInto(field('.body') as Field, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(opened()).not.toContain(2);
		// Since review pass 9, V2 consults no other view: the fields V8 saved, typed back, still ask.
		press(field('.keep-editing'));
		await until(() => !question(), 'the question to close');
		typeInto(field('.body') as Field, 'B.');
		element.go('thread/2');
		await until(question, 'the question again');
		await settle();
		expect(opened()).not.toContain(2);
		expect(field('.body')?.value).toBe('B.');
	});

	it('finding 48: after a quick round trip, the shell’s next request opens, not taken for an echo', async () => {
		const { element } = await onThread();
		element.go('search');
		await until(() => element.view.view === 'search', 'search');
		element.go('thread/1');
		await until(() => element.view.view === 'thread', 'thread 1 again');
		element.route = 'search'; // The person asks the shell for Search, before it echoed either move.
		await until(() => element.view.view === 'search', 'search, as the shell asked');
	});

	it('finding 49: a V8 Send lets another draft open without waiting for the read after it', async () => {
		const after = later();
		const { element, field, question, named } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				after.answer,
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
			'mail-draft-send': [ok({ draft: 3, revision: 1, state: 'sent' })],
		});
		element.sendDraft();
		await until(() => named('mail-draft-show').length === 3, 'the read after the send');
		element.go('draft/5');
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5, not waiting');
		expect(question()).toBeNull();
		after.give(ok(draftData(3, 2, { state: 'sent', body: "Draft 3's text." })));
	});

	it('finding 49: a V9 Send lets another set open without waiting for the read after it', async () => {
		const after = later();
		let reads = 0;
		const { element, field, question, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => {
					if (input.replyset === 2) return ok(replysetData(2, 4, written(3)));
					reads++;
					return reads <= 1 ? ok(replysetData(1, 4, written(3))) : after.answer();
				},
			],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [ok({ sent: 1 })],
			'mail-status': [quiet],
		});
		await until(() => field(replyThree)?.value === 'Yes.', 'set 1');
		previewPartOn(element, [1]);
		await until(
			() =>
				named('mail-replyset-part-preview').length === 1 &&
				element.replysetBatchPreviews.length === 1,
			'the preview'
		);
		actPartOn(element, [1]);
		await until(() => reads === 2, 'the read after the send');
		element.go('replyset/2');
		await until(() => element.replysetTitle === 'Reply set 2', 'set 2, not waiting');
		expect(question()).toBeNull();
		after.give(ok(replysetData(1, 5, written(3))));
	});

	it('finding 50: an untouched draft opened while another’s discard runs is left unwaiting', async () => {
		const discard = later();
		const { element, field, question } = await mount('drafts', {
			'mail-draft-list': [
				ok({ drafts: [draftData(3, 1), draftData(5, 1), draftData(7, 1)], nextCursor: null }),
			],
			'mail-draft-show': [
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
			'mail-draft-discard': [discard.answer],
		});
		await until(() => field('.new-message') && !element.draftsLoading, 'the list');
		element.discardDraft(3);
		element.go('draft/5');
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5');
		element.go('draft/7');
		await until(() => field('.draft-body')?.value === "Draft 7's text.", 'draft 7, unwaiting');
		expect(question()).toBeNull();
		discard.give(ok(draftData(3, 2, { state: 'discarded' })));
	});

	// Since review pass 9, V8 says nothing of what Mail holds: a conflict wrote nothing, so the writing is not saved.
	it('finding 51: after a V8 conflict whose read failed, the question says the writing is not saved', async () => {
		const { element, field, question, body } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				failed('MOUNT_TIMEOUT'),
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
			'mail-draft-update': [failed('DRAFT_CHANGED')],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		await until(() => !element.draftsBusy && element.viewNotice !== '', 'the conflict');
		element.go('draft/5');
		await until(question, 'the question');
		expect(field('#unsaved-title')?.textContent).toBe('You have unsaved changes');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open draft 5, it is discarded.'
		);
		expect(field('.discard-writing')?.textContent?.trim()).toBe('Discard it and open draft 5');
	});

	it('sweep: V8 compares its writing with what V2 saved of the same draft', async () => {
		const update = later();
		const { element, field, question, body, named } = await onSavedReply({
			'mail-draft-show': [
				(input) => ok(draftData(Number(input.draft), 1, { ...ofThread1, body: 'A.' })),
			],
			'mail-draft-update': [update.answer],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-update').length === 1, 'V2 saving B');
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8, read before the save');
		const draftBody = field('.draft-body') as Field;
		typeInto(draftBody, 'X.');
		typeInto(draftBody, 'A.');
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => element.phase === 'ready', 'B saved in V2');
		element.go('drafts');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 9 is not saved. If you open all drafts, it is discarded.'
		);
	});
});

// Review pass 7 (Astra): each finding, failing on the seventh pass's sources (`2164029ae`).

describe('review pass 7 (#4338)', () => {
	it('finding 52: late echoes of draft 3 → Search → draft 3 keep the question asked since, and the writing', async () => {
		const { element, field, question, read } = await onDraft();
		element.go('search');
		await until(() => element.view.view === 'search', 'search');
		element.go('draft/3');
		await until(() => read().length === 2 && !element.draftsLoading, 'draft 3 again');
		typeInto(field('.draft-body') as Field, 'A newer note.');
		element.go('draft/5');
		await until(question, 'the question');
		element.route = 'search'; // The shell's late echo of the move to Search.
		await settle();
		element.route = 'draft/3'; // Then of the move back to draft 3.
		await settle();
		expect(question()).not.toBeNull();
		expect(element.view).toEqual({ view: 'draft', draft: 3 });
		expect(field('.draft-body')?.value).toBe('A newer note.');
		expect(read()).toEqual([3, 3]);
	});

	it('finding 53: V8 opened while V2 saves the same draft keeps writing typed back guarded', async () => {
		const update = later();
		const { element, field, question, body, named } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
			'mail-draft-update': [update.answer],
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-update').length === 1, 'V2 saving B');
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8, read before the save');
		const draftBody = field('.draft-body') as Field;
		typeInto(draftBody, 'X.');
		typeInto(draftBody, 'A.');
		element.go('drafts');
		await until(question, 'the question');
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => element.phase === 'ready', 'B saved in V2');
		await settle();
		expect(named('mail-draft-list')).toHaveLength(0);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 9 is not saved. If you open all drafts, it is discarded.'
		);
	});

	it('finding 54: a late answer to V2’s save never replaces V8’s newer save of the same draft', async () => {
		const update = later();
		const { element, field, question, body, named } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 2, { ...ofThread1, body: 'B.' }))],
			'mail-draft-update': [update.answer, ok(draftData(9, 3, { ...ofThread1, body: 'C.' }))],
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-update').length === 1, 'V2 saving B');
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'B.', 'B, read in V8 at revision 2');
		typeInto(field('.draft-body') as Field, 'C.');
		element.saveDraft();
		await until(() => element.draftSaveLine === 'Saved, at revision 3', 'C saved in V8');
		typeInto(field('.draft-body') as Field, 'B.');
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => element.phase === 'ready', 'V2’s late answer');
		element.go('drafts');
		await until(question, 'the question');
		expect(named('mail-draft-list')).toHaveLength(0);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 9 is not saved. If you open all drafts, it is discarded.'
		);
	});

	it('finding 55: V2 compares its writing with what V8 read of the same draft', async () => {
		const { element, field, question, body, opened } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 2, { ...ofThread1, body: 'B.' }))],
		});
		typeInto(body, 'X.'); // An edit left in V2.
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'B.', 'another writer’s B, read in V8');
		element.go('thread/1');
		await until(() => field('.body')?.value === 'X.', 'the reply, as left');
		typeInto(field('.body') as Field, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(opened()).not.toContain(2);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in your reply to thread 1 is not saved. If you open thread 2, it is discarded.'
		);
	});

	it('finding 56: after V2’s Save finds the draft gone, writing typed back stays guarded', async () => {
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-update': [failed('DRAFT_NOT_FOUND')],
			'mail-draft-show': [failed('DRAFT_NOT_FOUND')],
		});
		typeInto(body, 'B.');
		element.save();
		await until(
			() => named('mail-draft-show').length === 1 && element.phase === 'ready',
			'the read after the refusal'
		);
		typeInto(body, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(opened()).not.toContain(2);
		expect(field('#unsaved-title')?.textContent).toBe('You have unsaved changes');
	});

	it('finding 56: after V8’s Save finds the draft gone, writing typed back stays guarded', async () => {
		const { element, field, question, body } = await onDraft({
			'mail-draft-update': [failed('DRAFT_NOT_FOUND')],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		await until(() => !element.draftsBusy && element.viewNotice !== '', 'the refusal');
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in draft 3 is not saved. If you open draft 5, it is discarded.'
		);
	});

	it('finding 57: a V8 Send whose check ends after Mail left the page asks nothing', async () => {
		const preview = later();
		const { element, named } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				preview.answer,
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
			'mail-draft-send': [ok({ draft: 3, revision: 1, state: 'sent' })],
		});
		element.sendDraft();
		await until(() => named('mail-draft-show').length === 2, 'the check before the send');
		element.remove();
		preview.give(ok(draftData(3, 1, { body: "Draft 3's text." })));
		await settle();
		expect(named('mail-draft-send')).toHaveLength(0);
	});

	it('finding 58: once a V9 read confirms the text on screen, Save sends nothing and review goes ahead', async () => {
		let after = 0;
		const { element, named } = await onSetSaved(
			failed('MOUNT_TIMEOUT'),
			() => (++after === 1 ? failed('MOUNT_TIMEOUT') : ok(replysetData(1, 4, written(3)))),
			{ 'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))] }
		);
		await until(() => !element.replysetBusy, 'the read after the save');
		const reply = await until(
			() => element.shadowRoot?.querySelector(replyThree) as Field,
			'reply 3'
		);
		typeInto(reply, 'Yes.');
		element.replysetAct('recheck');
		await until(() => after === 2 && !element.replysetBusy, 'the read again, confirming Yes.');
		await settle(); // Its answer taken.
		element.saveReplysetReply(3);
		await settle();
		expect(named('mail-replyset-update')).toHaveLength(1);
		previewPartOn(element, [1]);
		await until(() => named('mail-replyset-part-preview').length === 1, 'the send’s review');
	});

	it('finding 59: shared text kept apart once Mail sent the whole set is asked about', async () => {
		const mail: { now: CommandResult<unknown> } = { now: ok(replysetData(1, 4, written(3))) };
		const { element, field, question, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => (input.replyset === 2 ? ok(replysetData(2, 4, written(3))) : mail.now),
			],
			'mail-replyset-update': [failed('MOUNT_UNREACHABLE')],
			'mail-status': [quiet],
		});
		await until(() => field(replyThree)?.value === 'Yes.', 'set 1');
		element.typeReplysetShared('Tuesday');
		const sent = written(3).map((reply) => ({ ...reply, state: 'sent' }));
		mail.now = ok(replysetData(1, 6, sent, { sharedText: 'Tuesday' }));
		element.saveReplysetAnswers();
		await until(
			() => element.replysetUnsent.some((row) => row.text === 'Tuesday'),
			'the shared text kept apart'
		);
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is kept apart here. If you open reply set 2, the copy here is discarded.'
		);
	});

	it('finding 60: a thread left while its Send’s read runs holds no open from the next thread', async () => {
		const after = later();
		const { element, question, opened, named } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' })), after.answer],
			'mail-draft-send': [failed('DRAFT_CHANGED')],
		});
		element.send();
		await until(() => named('mail-draft-show').length === 2, 'the read after the send');
		element.go('thread/2');
		await until(() => opened().includes(2) && element.phase === 'ready', 'thread 2');
		element.go('thread/3');
		await until(() => opened().includes(3), 'thread 3, not waiting');
		expect(question()).toBeNull();
		after.give(ok(draftData(9, 1, { ...ofThread1, body: 'A.' })));
	});

	it('finding 61: V2 recipients typed as Mail stores them, domain lower case and once, still ask (review pass 9)', async () => {
		const { element, field, question, body, opened } = await onThread({
			'mail-draft-create': [
				ok(draftData(9, 1, { to: ['alice@example.com'], subject: 'Re: Thread 1', body: 'A.' })),
			],
		});
		typeInto(field('.to') as Field, 'alice@EXAMPLE.COM, alice@example.com');
		typeInto(body, 'A.');
		element.save();
		await until(() => element.draftLine.startsWith('Draft saved'), 'saved');
		typeInto(field('.to') as Field, 'alice@example.com');
		element.go('thread/2');
		await until(question, 'the question');
		await settle();
		expect(opened()).toEqual([1]);
		expect(field('.to')?.value).toBe('alice@example.com');
	});

	it('finding 61: V8 recipients typed as Mail stores them, domain lower case, still ask (review pass 9)', async () => {
		const { element, field, question, read } = await onDraft({
			'mail-draft-update': [
				ok(draftData(3, 2, { to: ['ada@example.com'], body: "Draft 3's text." })),
			],
		});
		typeInto(field('.draft-to') as Field, 'ada@EXAMPLE.COM');
		element.saveDraft();
		await until(() => element.draftSaveLine === 'Saved, at revision 2', 'saved');
		typeInto(field('.draft-to') as Field, 'ada@example.com');
		element.go('draft/5');
		await until(question, 'the question');
		await settle();
		expect(read()).toEqual([3]);
		expect(field('.draft-to')?.value).toBe('ada@example.com');
	});

	it('sweep: a V8 Send whose save runs as Mail leaves the page saves, and asks nothing', async () => {
		const update = later();
		const { element, body, named } = await onDraft({
			'mail-draft-update': [update.answer],
			'mail-draft-send': [ok({ draft: 3, revision: 2, state: 'sent' })],
		});
		typeInto(body, 'A better note.');
		element.sendDraft();
		await until(() => named('mail-draft-update').length === 1, 'the save before the send');
		element.remove();
		update.give(ok(draftData(3, 2, { body: 'A better note.' })));
		await until(() => element.draftSaveLine === 'Saved, at revision 2', 'the save, taken');
		await settle();
		expect(named('mail-draft-send')).toHaveLength(0);
	});

	it('sweep: a V2 Send whose check ends after Mail left the page asks nothing', async () => {
		const check = later();
		const { element, named } = await onSavedReply({
			'mail-draft-show': [check.answer],
			'mail-draft-send': [ok({ draft: 9, revision: 1, state: 'sent' })],
		});
		element.send();
		await until(() => named('mail-draft-show').length === 1, 'the check before the send');
		element.remove();
		check.give(ok(draftData(9, 1, { ...ofThread1, body: 'A.' })));
		await settle();
		expect(named('mail-draft-send')).toHaveLength(0);
	});
});

// Review pass 8 (Astra): each finding, failing on the seventh pass's sources (`1a5b060e3`).

describe('review pass 8 (#4338)', () => {
	it('finding 63: after a round trip the shell skipped, its request for an earlier draft is what Discard opens', async () => {
		const { element, field, question, read } = await onDraft();
		element.go('draft/5');
		await until(() => read().length === 2 && !element.draftsLoading, 'draft 5');
		element.go('draft/3');
		await until(() => read().length === 3 && !element.draftsLoading, 'draft 3 again');
		typeInto(field('.draft-body') as Field, 'A newer note.');
		element.go('draft/7');
		await until(question, 'the question');
		element.route = 'draft/5'; // The person asks the shell for draft 5, its echoes skipped before.
		await settle();
		press(field('.discard-writing'));
		await until(() => element.view.view === 'draft' && element.view.draft !== 3, 'another draft');
		expect(element.view).toEqual({ view: 'draft', draft: 5 });
	});

	it('finding 65: an older save Mail answered late never clears the doubt of a newer save', async () => {
		const update = later();
		const { element, field, question, body, named } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 2, { ...ofThread1, body: 'B.' }))],
			'mail-draft-update': [update.answer, failed('MOUNT_TIMEOUT')],
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-update').length === 1, 'V2 saving B');
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'B.', 'B, read in V8 at revision 2');
		typeInto(field('.draft-body') as Field, 'C.');
		element.saveDraft();
		// Since review pass 9, V8 reads nothing after its lost save.
		await until(
			() => named('mail-draft-update').length === 2 && !element.draftsBusy,
			'V8’s save, lost'
		);
		typeInto(field('.draft-body') as Field, 'B.');
		element.go('drafts');
		await until(question, 'the question');
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => element.phase === 'ready', 'V2’s late answer');
		await settle();
		expect(named('mail-draft-list')).toHaveLength(0);
		expect(question()).not.toBeNull();
	});

	it('finding 66: late echoes of two Search → draft 3 round trips keep the question asked since, and the writing', async () => {
		const { element, field, question, read } = await onDraft();
		for (const trip of [2, 3]) {
			element.go('search');
			await until(() => element.view.view === 'search', 'search');
			element.go('draft/3');
			await until(() => read().length === trip && !element.draftsLoading, 'draft 3 again');
		}
		typeInto(field('.draft-body') as Field, 'A newer note.');
		element.go('draft/5');
		await until(question, 'the question');
		for (const echo of ['search', 'draft/3', 'search', 'draft/3']) {
			element.route = echo; // The shell's late echoes of Mail's moves, in order.
			await settle();
		}
		expect(question()).not.toBeNull();
		expect(element.view).toEqual({ view: 'draft', draft: 3 });
		expect(field('.draft-body')?.value).toBe('A newer note.');
		expect(read()).toEqual([3, 3, 3]);
	});

	it('finding 67: after Send’s preview finds the draft gone, writing typed back stays guarded', async () => {
		const { element, question, body, named } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				failed('DRAFT_NOT_FOUND'),
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
		});
		element.sendDraft();
		await until(
			() => named('mail-draft-show').length === 2 && !element.draftsBusy,
			'the preview, refused'
		);
		typeInto(body, 'Another note.');
		typeInto(body, "Draft 3's text.");
		element.go('draft/5');
		await until(question, 'the question');
		expect(named('mail-draft-send')).toHaveLength(0);
	});

	it('finding 67: V2 compares its writing with what V8’s Send read again after V8 was left', async () => {
		const reread = later();
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-show': [
				ok(draftData(9, 1, { ...ofThread1, body: 'A.' })),
				ok(draftData(9, 1, { ...ofThread1, body: 'A.' })),
				reread.answer,
			],
			'mail-draft-send': [failed('DRAFT_CHANGED')],
		});
		typeInto(body, 'X.'); // An edit left in V2.
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8');
		element.sendDraft();
		await until(() => named('mail-draft-show').length === 3, 'the read after the refused send');
		element.go('thread/1');
		await until(() => field('.body')?.value === 'X.', 'the reply, as left');
		reread.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await settle();
		typeInto(field('.body') as Field, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		expect(opened()).not.toContain(2);
	});

	// Since review pass 9, V2 consults no other view: V8 finding the draft gone tells V2 nothing, and nothing was typed in
	// V2 since its save. V2's own read of a draft gone lets a saved reply go too, as on `main` (`Reply.#letGo`).
	it('finding 68: a reply shown as saved opens another thread unasked when V8 finds its draft gone', async () => {
		const { element, field, question, opened } = await onSavedReply({
			'mail-draft-show': [failed('DRAFT_NOT_FOUND')],
		});
		element.go('draft/9');
		await until(() => element.viewNotice !== '' && !element.draftsLoading, 'draft 9, gone');
		element.go('thread/1');
		await until(() => field('.body')?.value === 'A.', 'thread 1 again, A shown as saved');
		element.go('thread/2');
		await until(() => opened().includes(2), 'thread 2');
		expect(question()).toBeNull();
	});

	// Since review pass 9, a hold is the editor's own write: V2's save of the same draft holds no open from V8.
	it('finding 69: V8 asks about its writing while V2 saves the same draft, Discard offered', async () => {
		const update = later();
		const { element, field, question, body, named } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
			'mail-draft-update': [update.answer],
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-update').length === 1, 'V2 saving B');
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8, read before the save');
		typeInto(field('.draft-body') as Field, 'X.');
		element.go('drafts');
		await until(() => field('.discard-writing'), 'the question, with Discard');
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => element.phase === 'ready', 'B saved in V2');
		await settle();
		expect(question()).not.toBeNull();
		expect(named('mail-draft-list')).toHaveLength(0);
		expect(field('.draft-body')?.value).toBe('X.');
	});

	it('finding 70: a Send whose save failed holds no open while only its read runs', async () => {
		const reread = later();
		const { element, field, body, named, opened } = await onSavedReply({
			'mail-draft-update': [failed('DRAFT_CHANGED')],
			'mail-draft-show': [reread.answer],
		});
		typeInto(body, 'B.');
		element.send();
		await until(() => named('mail-draft-show').length === 1, 'the read after the refused save');
		element.go('thread/2');
		await until(() => field('.discard-writing'), 'Discard, offered at once');
		press(field('.discard-writing'));
		await until(() => opened().includes(2), 'thread 2');
		expect(named('mail-draft-send')).toHaveLength(0);
		reread.give(ok(draftData(9, 2, { ...ofThread1, body: 'C.' })));
	});
});

// Review pass 9 (Astra): each finding, failing on the eighth pass's sources (`e5e720bc2`). V2 and V8 now keep one dirty
// flag per editor instead of a baseline shared with each other, so findings 71, 72, 74, 75, 76 and 78 check the
// conservative outcome: the guard asks, and no writing is lost.

/** A list of reply sets showing set 1 at `revision`, as `mail-replyset-list` gives it. */
const setListed = (revision: number) =>
	ok({
		replysets: [
			{
				id: 1,
				revision,
				state: 'open',
				account: 1,
				story: null,
				totalReplies: 3,
				readyReplies: 3,
				sentReplies: 0,
				createdAt: 1_764_800_000_000,
				updatedAt: 1_764_800_000_000 + revision,
			},
		],
		nextCursor: null,
	});

describe('review pass 9 (#4338)', () => {
	it('finding 71: after a send, the untouched new reply opens another thread unasked, and the sent body typed asks', async () => {
		const sent = { ...ofThread1, body: 'See you Thursday.' };
		const { element, field, question, body, opened } = await onThread({
			'mail-draft-create': [ok(draftData(9, 1, sent))],
			'mail-draft-show': [ok(draftData(9, 1, sent))],
			'mail-draft-send': [ok({ draft: 9, revision: 1, state: 'sent' })],
		});
		typeInto(body, 'See you Thursday.');
		await element.send();
		await until(() => element.phase === 'sent', 'the reply sent');
		element.go('search');
		await until(() => element.view.view === 'search', 'search');
		element.go('thread/1');
		await until(() => opened().length === 2 && element.phase === 'ready', 'thread 1, a new reply');
		element.go('thread/2');
		await until(() => opened().includes(2), 'thread 2, unasked');
		expect(question()).toBeNull();
		element.go('thread/1');
		await until(() => opened().length === 4 && element.phase === 'ready', 'thread 1 again');
		typeInto(field('.body') as Field, 'See you Thursday.');
		element.go('thread/3');
		await until(question, 'the question');
		await settle();
		expect(opened()).not.toContain(3);
		expect(field('.body')?.value).toBe('See you Thursday.');
	});

	it('finding 72: V8 writing typed to what a lost save’s read showed still asks before All drafts', async () => {
		let reads = 0;
		const { element, field, question, body, named } = await onDraft({
			'mail-draft-show': [
				(input) =>
					ok(
						draftData(Number(input.draft), ++reads === 1 ? 1 : 2, {
							body: reads === 1 ? "Draft 3's text." : 'Elsewhere.',
						})
					),
			],
			'mail-draft-update': [failed('MOUNT_TIMEOUT')],
		});
		typeInto(body, 'A better note.');
		element.saveDraft();
		await until(
			() => named('mail-draft-update').length === 1 && !element.draftsBusy,
			'the lost save'
		);
		await settle();
		typeInto(body, 'Elsewhere.');
		element.go('drafts');
		await until(question, 'the question');
		await settle();
		expect(named('mail-draft-list')).toHaveLength(0);
		expect(field('.draft-body')?.value).toBe('Elsewhere.');
	});

	it('finding 73: Discard does nothing once the question it was pressed on is replaced, then names both', async () => {
		const { element, field, question, body, opened, named } = await onThread({ ...drafts });
		typeInto(body, 'See you Thursday.');
		element.go('draft/3');
		const draftBody = await until(
			() => (field('.draft-body')?.value === "Draft 3's text." ? field('.draft-body') : null),
			'draft 3'
		);
		typeInto(draftBody, 'A better note.');
		element.go('draft/5');
		await until(
			() => field('.discard-writing')?.textContent?.trim() === 'Discard it and open draft 5',
			'the question for draft 5'
		);
		element.route = 'thread/2'; // The shell asks for thread 2, and Discard is pressed before the next render.
		press(field('.discard-writing'));
		await until(
			() => field('.discard-writing')?.textContent?.trim() === 'Discard both and open thread 2',
			'the question for thread 2'
		);
		await settle();
		expect(question()).not.toBeNull();
		expect(opened()).toEqual([1]);
		expect(named('mail-draft-show').map((call) => call.input.draft)).toEqual([3]);
		expect(field('.draft-body')?.value).toBe('A better note.');
	});

	it('finding 74: a V2 save answered after V8 saved a newer revision leaves writing typed back asked about', async () => {
		const update = later();
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-show': [ok(draftData(9, 2, { ...ofThread1, body: 'B.' }))],
			'mail-draft-update': [update.answer, ok(draftData(9, 3, { ...ofThread1, body: 'C.' }))],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-update').length === 1, 'V2 saving B');
		typeInto(body, 'X.');
		typeInto(body, 'B.'); // Typed back while its save runs.
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'B.', 'B, read in V8 at revision 2');
		typeInto(field('.draft-body') as Field, 'C.');
		element.saveDraft();
		await until(() => element.draftSaveLine === 'Saved, at revision 3', 'C saved in V8');
		element.go('thread/1');
		update.give(ok(draftData(9, 2, { ...ofThread1, body: 'B.' })));
		await until(() => element.phase === 'ready', 'V2’s late answer');
		await until(() => field('.body')?.value === 'B.', 'the reply, as left');
		element.go('thread/2');
		await until(question, 'the question');
		await settle();
		expect(opened()).not.toContain(2);
		expect(field('.body')?.value).toBe('B.');
	});

	it('finding 75: after the list discards the draft with another writer’s body, V2 writing typed back asks', async () => {
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-list': [ok({ drafts: [draftData(9, 1, ofThread1)], nextCursor: null })],
			'mail-draft-discard': [ok(draftData(9, 3, { ...ofThread1, body: 'C.', state: 'discarded' }))],
		});
		typeInto(body, 'X.'); // An edit left in V2.
		element.go('drafts');
		await until(() => field('.new-message') && !element.draftsLoading, 'the list');
		element.discardDraft(9);
		await until(
			() => named('mail-draft-discard').length === 1 && !element.draftsBusy,
			'the discard'
		);
		element.go('thread/1');
		await until(() => field('.body')?.value === 'X.', 'the reply, as left');
		typeInto(field('.body') as Field, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		await settle();
		expect(opened()).not.toContain(2);
		expect(field('.body')?.value).toBe('A.');
	});

	it('finding 76: V8 left during a Send conflict’s read that times out leaves V2 writing typed back asked about', async () => {
		const reread = later();
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-show': [
				ok(draftData(9, 1, { ...ofThread1, body: 'A.' })),
				ok(draftData(9, 1, { ...ofThread1, body: 'A.' })),
				reread.answer,
			],
			'mail-draft-send': [failed('PREVIEW_CHANGED')],
		});
		typeInto(body, 'X.'); // An edit left in V2.
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8');
		element.sendDraft();
		await until(() => named('mail-draft-show').length === 3, 'the read after the refused send');
		element.go('thread/1');
		await until(() => field('.body')?.value === 'X.', 'the reply, as left');
		reread.give(failed('MOUNT_TIMEOUT'));
		await settle();
		typeInto(field('.body') as Field, 'A.');
		element.go('thread/2');
		await until(question, 'the question');
		await settle();
		expect(opened()).not.toContain(2);
		expect(field('.body')?.value).toBe('A.');
	});

	it('finding 77: V9 writing confirmed at a revision the list has since passed asks before another set', async () => {
		const { element, field, question, named } = await onSetSaved(
			failed('MOUNT_TIMEOUT'),
			() => setWith(5, 'Draft three.'),
			{ 'mail-replyset-list': [setListed(6)] }
		);
		await until(() => !element.replysetBusy, 'the read after the lost save');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list'
		);
		await settle();
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		// Said not known since review pass 10 (finding 84): the list proves no body.
		expect(field('#unsaved-text')?.textContent).toBe(
			'What Mail holds of your writing in reply set 1 is not known. If you open reply set 2, the copy here is discarded.'
		);
	});

	it('finding 78: V8 writing typed while V2 sends the same draft is asked about before All drafts', async () => {
		const preview = later();
		const sending = later();
		const { element, field, question, named } = await onSavedReply({
			'mail-draft-show': [preview.answer, ok(draftData(9, 1, { ...ofThread1, body: 'A.' }))],
			'mail-draft-send': [sending.answer],
			'mail-draft-list': [ok({ drafts: [], nextCursor: null })],
		});
		void element.send();
		await until(() => named('mail-draft-show').length === 1, 'V2’s preview');
		element.go('draft/9');
		await until(() => field('.draft-body')?.value === 'A.', 'draft 9 in V8');
		typeInto(field('.draft-body') as Field, 'X.');
		preview.give(ok(draftData(9, 1, { ...ofThread1, body: 'A.' })));
		await until(() => named('mail-draft-send').length === 1, 'V2’s send asked');
		element.go('drafts');
		await until(question, 'the question');
		await settle();
		expect(named('mail-draft-list')).toHaveLength(0);
		expect(field('.draft-body')?.value).toBe('X.');
		sending.give(ok({ draft: 9, revision: 1, state: 'sent' }));
	});

	it('finding 79: a V2 Send whose preview failed holds no open while only its read runs', async () => {
		const reread = later();
		const { element, question, opened, named } = await onSavedReply({
			'mail-draft-show': [failed('PREVIEW_CHANGED'), reread.answer],
		});
		void element.send();
		await until(() => named('mail-draft-show').length === 2, 'the read after the failed preview');
		element.go('thread/2');
		await until(() => opened().includes(2), 'thread 2, not waiting');
		expect(question()).toBeNull();
		reread.give(ok(draftData(9, 2, { ...ofThread1, body: 'C.' })));
	});

	it('finding 79: a V8 Send whose preview failed holds no open while only its read runs', async () => {
		const reread = later();
		const { element, field, question, named } = await onDraft({
			'mail-draft-show': [
				ok(draftData(3, 1, { body: "Draft 3's text." })),
				failed('PREVIEW_CHANGED'),
				reread.answer,
				(input) => ok(draftData(Number(input.draft), 1, { body: `Draft ${input.draft}'s text.` })),
			],
		});
		element.sendDraft();
		await until(() => named('mail-draft-show').length === 3, 'the read after the failed preview');
		element.go('draft/5');
		await until(() => field('.draft-body')?.value === "Draft 5's text.", 'draft 5, not waiting');
		expect(question()).toBeNull();
		reread.give(ok(draftData(3, 2, { body: "Draft 3's text." })));
	});

	it('finding 80: V9 writing kept beside a reply being sent is asked about before another set', async () => {
		const { element, field, question, named } = await onSetSaved(failed('MOUNT_TIMEOUT'), () =>
			ok(
				replysetData(1, 5, [
					...written(2),
					{ reply: 3, state: 'sending', text: 'Draft three.', differs: true },
				])
			)
		);
		await until(() => !element.replysetBusy, 'the read after the lost save');
		await until(
			() => element.replysetReplies.find((row) => row.reply === 3)?.hasKept,
			'the writing kept beside reply 3'
		);
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is kept apart here. If you open reply set 2, the copy here is discarded.'
		);
	});
});

// Review pass 10 (Astra): each finding, failing on the ninth pass's sources (`92ab12f1a`).

describe('review pass 10 (#4338)', () => {
	it('finding 81: a V2 Save whose read finds the draft sent keeps the writing and the open held', async () => {
		const reread = later();
		const { element, field, question, body, opened, named } = await onSavedReply({
			'mail-draft-update': [failed('DRAFT_CHANGED')],
			'mail-draft-show': [reread.answer],
		});
		typeInto(body, 'B.');
		element.save();
		await until(() => named('mail-draft-show').length === 1, 'the read after the refused save');
		element.go('thread/2');
		await until(() => field('.discard-writing'), 'the question');
		reread.give(ok(draftData(9, 2, { ...ofThread1, body: 'A.', state: 'sent' })));
		await until(() => element.phase === 'sent' || opened().includes(2), 'the read taken');
		await settle();
		expect(element.phase).toBe('sent');
		expect(question()).not.toBeNull();
		expect(opened()).not.toContain(2);
		expect(field('.body')?.value).toBe('B.');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in your reply to thread 1 is not saved. If you open thread 2, it is discarded.'
		);
	});

	it('finding 82: V9 writing typed back to an older read while the list is ahead asks before another set', async () => {
		const pending = later();
		let reads = 0;
		const { element, field, question, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => {
					if (input.replyset === 2) return ok(replysetData(2, 4, written(3)));
					reads++;
					return reads === 1 ? ok(replysetData(1, 4, written(3))) : pending.answer();
				},
			],
			'mail-replyset-list': [setListed(5)],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (field(replyThree)?.value === 'Yes.' ? field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list at revision 5'
		);
		element.go('replyset/1');
		await until(() => reads === 2 && field(replyThree), 'set 1 again, its read pending');
		typeInto(field(replyThree) as Field, 'Yes.');
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		expect(field(replyThree)?.value).toBe('Yes.');
		pending.give(ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'No.', differs: true }])));
	});

	it('finding 83: Discard pressed on the question for mailbox 1 does not open mailbox 2', async () => {
		const { element, field, question, body } = await onDraft();
		typeInto(body, 'A better note.');
		element.go('mailbox/1');
		await until(
			() => field('.discard-writing')?.textContent?.trim().startsWith('Discard it and open'),
			'the question for mailbox 1'
		);
		element.route = 'mailbox/2'; // The shell asks for mailbox 2, and Discard is pressed before the next render.
		press(field('.discard-writing'));
		await settle();
		expect(question()).not.toBeNull();
		expect(element.view).toEqual({ view: 'draft', draft: 3 });
		expect(field('.draft-body')?.value).toBe('A better note.');
		expect(field('.discard-writing')?.textContent?.trim()).toBe('Discard it and open mailbox 2');
	});

	it('finding 84: V9 writing on a set the list shows newer is said not known, not unsaved', async () => {
		const { element, field, question, named } = await mount('replyset/1', {
			...sets,
			'mail-replyset-list': [setListed(5)],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (field(replyThree)?.value === 'Yes.' ? field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list at revision 5'
		);
		element.go('replyset/2');
		await until(question, 'the question');
		expect(field('#unsaved-title')?.textContent).toBe('Your writing may not be saved');
		expect(field('#unsaved-text')?.textContent).toBe(
			'What Mail holds of your writing in reply set 1 is not known. If you open reply set 2, the copy here is discarded.'
		);
	});

	it('finding 85: a V9 taken out of the page after its Send reads nothing on the follow-up schedule', async () => {
		let reads = 0;
		const { element, field, question, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				() => {
					reads++;
					return ok(replysetData(1, 4, written(3)));
				},
			],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [failed('CONFIRMATION_DECLINED')],
			'mail-status': [quiet],
		});
		await until(() => field(replyThree)?.value === 'Yes.', 'set 1');
		previewPartOn(element, [1]);
		await until(
			() =>
				named('mail-replyset-part-preview').length === 1 &&
				element.replysetBatchPreviews.length === 1,
			'the preview'
		);
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			actPartOn(element, [1]);
			await vi.advanceTimersByTimeAsync(100);
			expect(named('mail-replyset-part-send')).toHaveLength(1);
			typeInto(field(replyThree) as Field, 'Draft three.');
			await vi.advanceTimersByTimeAsync(100);
			const before = reads;
			element.remove();
			await vi.advanceTimersByTimeAsync(31_000);
			expect(reads).toBe(before);
		} finally {
			vi.useRealTimers();
		}
		// Back in the page, the writing is still held: another set is asked about first.
		document.body.append(element);
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
	});
});

// Review pass 11 (Astra): each finding, failing on the tenth pass's sources (`f80af9c9f`).

/** Set 1's question 9, answered `answer` at its `revision`. */
const questionNine = (answer: string, revision: number) => ({
	id: 9,
	revision,
	replies: [1],
	question: 'Which day?',
	answer,
});

describe('review pass 11 (#4338)', () => {
	it('finding 87: an answer Mail confirmed while the list was open is shown on reopening, not the older one', async () => {
		const confirm = later();
		let reads = 0;
		const { element, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				() => {
					reads++;
					if (reads === 1)
						return ok(
							replysetData(1, 4, written(3), { questions: [questionNine('Thursday.', 1)] })
						);
					return reads === 2 ? confirm.answer() : failed('MOUNT_TIMEOUT');
				},
			],
			'mail-replyset-update': [failed('MOUNT_TIMEOUT')],
			'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
			'mail-status': [quiet],
		});
		await until(() => element.replysetQuestions[0]?.answer === 'Thursday.', 'question 9');
		element.typeReplysetAnswer(9, 'Friday.');
		element.saveReplysetAnswers();
		await until(() => reads === 2, 'the read after the save');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list'
		);
		confirm.give(ok(replysetData(1, 5, written(3), { questions: [questionNine('Friday.', 2)] })));
		await settle();
		element.go('replyset/1');
		await until(() => reads === 3 && !element.replysetLoading, 'set 1 again, its read timed out');
		await settle();
		expect(element.replysetQuestions[0]?.answer).toBe('Friday.');
		expect(element.replysetSaving.answers).toBe(false);
	});

	it('finding 88: a V9 Send holds an open of another set for its own set, while the editor reloads it', async () => {
		const sending = later();
		const reload = later();
		let ones = 0;
		const { element, field, question, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => {
					if (input.replyset !== 1) return ok(replysetData(Number(input.replyset), 4, written(3)));
					ones++;
					return ones === 2 ? reload.answer() : ok(replysetData(1, 4, written(3)));
				},
			],
			'mail-replyset-part-preview': [ok(partPreview(1, 4, written(1)))],
			'mail-replyset-part-send': [() => sending.answer()],
			'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
			'mail-status': [quiet],
		});
		await until(() => field(replyThree)?.value === 'Yes.', 'set 1');
		previewPartOn(element, [1]);
		await until(
			() =>
				named('mail-replyset-part-preview').length === 1 &&
				element.replysetBatchPreviews.length === 1,
			'the preview'
		);
		actPartOn(element, [1]);
		await until(() => named('mail-replyset-part-send').length === 1, 'the send asked');
		element.go('replysets');
		await until(() => !element.replysetLoading && !field(replyThree), 'the list');
		element.go('replyset/1');
		await until(() => ones === 2, 'set 1 again, its read pending');
		element.go('replyset/2');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Waiting for Mail to finish with your writing in reply set 1 before reply set 2 opens.'
		);
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		reload.give(ok(replysetData(1, 4, written(3))));
		sending.give(failed('CONFIRMATION_DECLINED'));
		await until(() => element.replysetTitle === 'Reply set 2' && field(replyThree), 'set 2');
		element.go('replyset/3');
		await until(() => element.replysetTitle === 'Reply set 3' && field(replyThree), 'set 3');
		expect(question()).toBeNull();
	});

	it('finding 89: V9 writing a read shows sent while the list is open is asked about before another set', async () => {
		const pending = later();
		const { element, field, question, named } = await onSetSaved(
			failed('MOUNT_TIMEOUT'),
			() => pending.answer(),
			{ 'mail-replyset-list': [ok({ replysets: [], nextCursor: null })] }
		);
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list'
		);
		pending.give(
			ok(replysetData(1, 5, [...written(2), { reply: 3, state: 'sent', text: 'Draft three.' }]))
		);
		await settle();
		element.go('replyset/2');
		await until(question, 'the question');
		await settle();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is kept apart here. If you open reply set 2, the copy here is discarded.'
		);
	});

	it('finding 90: a V9 preview answered after Mail left the page reads nothing until it is back', async () => {
		const previewed = later();
		const { element, field, named } = await mount('replyset/1', {
			...sets,
			'mail-replyset-part-preview': [() => previewed.answer()],
			'mail-status': [quiet],
		});
		await until(() => field(replyThree)?.value === 'Yes.', 'set 1');
		previewPartOn(element, [1]);
		await until(() => named('mail-replyset-part-preview').length === 1, 'the preview asked');
		const before = named('mail-replyset-show').length;
		element.remove();
		previewed.give(failed('PREVIEW_CHANGED', 'changed'));
		await settle();
		expect(named('mail-replyset-show')).toHaveLength(before);
		// Back in the page, the read after the preview goes, once.
		document.body.append(element);
		await until(() => named('mail-replyset-show').length === before + 1, 'the read on return');
		await settle();
		expect(named('mail-replyset-show')).toHaveLength(before + 1);
	});

	it('finding 91: a V2 thread whose records answer after Mail left the page reads no message body', async () => {
		const records = later();
		const { element, named } = await mount('thread/1', {
			...threads,
			'mail-record-list': [() => records.answer()],
			'mail-message-open': [
				(input) => ok({ message: input.message, text: 'Hello.', nextFrom: null, trust: 'content' }),
			],
		});
		await until(() => named('mail-record-list').length === 1, 'the records asked');
		element.remove();
		records.give(ok({ records: [], nextCursor: null }));
		await settle();
		expect(named('mail-message-open')).toHaveLength(0);
		// Back in the page, the body is read, once.
		document.body.append(element);
		await until(() => named('mail-message-open').length === 1, 'the body on return');
	});
});

// Review pass 12 (Astra): each finding, failing on the eleventh pass's sources (`b42999831`).

describe('review pass 12 (#4338)', () => {
	it('finding 92: an answer typed back to the one Mail confirmed is shown beside another reply typed', async () => {
		const confirm = later();
		let reads = 0;
		const { element, field, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				() => {
					reads++;
					if (reads === 1)
						return ok(
							replysetData(1, 4, written(3), { questions: [questionNine('Thursday.', 1)] })
						);
					return reads === 2 ? confirm.answer() : failed('MOUNT_TIMEOUT');
				},
			],
			'mail-replyset-update': [failed('MOUNT_TIMEOUT')],
			'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
			'mail-status': [quiet],
		});
		await until(() => element.replysetQuestions[0]?.answer === 'Thursday.', 'question 9');
		element.typeReplysetAnswer(9, 'Friday.');
		element.saveReplysetAnswers();
		await until(() => reads === 2, 'the read after the save');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list'
		);
		confirm.give(ok(replysetData(1, 5, written(3), { questions: [questionNine('Friday.', 2)] })));
		await settle();
		element.go('replyset/1');
		await until(() => reads === 3 && !element.replysetLoading, 'set 1 again, its read timed out');
		await settle();
		typeInto((await until(() => field(replyThree), 'reply 3')) as Field, 'Draft three.');
		element.typeReplysetAnswer(9, 'Monday.');
		element.typeReplysetAnswer(9, 'Friday.');
		await settle();
		expect(element.replysetQuestions[0]?.answer).toBe('Friday.');
		expect(element.replysetSaving.answers).toBe(false);
		// The other reply keeps its text and the revision it was typed on: the newest read, shown on reopening (96).
		expect(field(replyThree)?.value).toBe('Draft three.');
		element.saveReplysetReply(3);
		await until(() => named('mail-replyset-update').length === 2, 'the save of reply 3');
		expect(named('mail-replyset-update')[1]?.input).toMatchObject({
			reply: 3,
			revision: 5,
			text: 'Draft three.',
		});
	});

	it('finding 93: a V9 read held while Mail was out of the page is dated by when it went, not when it was asked', async () => {
		const previewed = later();
		const sent = written(3).map((reply) => ({ ...reply, state: 'sent' }));
		let delivered = false;
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			vi.setSystemTime(new Date(2026, 11, 7, 10, 0));
			const { element, field, named } = await mount('replyset/1', {
				'mail-replyset-show': [
					() => ok(delivered ? replysetData(1, 5, sent) : replysetData(1, 4, written(3))),
				],
				'mail-replyset-part-preview': [() => previewed.answer()],
				'mail-status': [quiet],
			});
			await until(() => field(replyThree)?.value === 'Yes.', 'set 1');
			expect(element.replysetOutcome).toContain(
				`Nothing sent yet · read started at ${clockOf(Date.now(), Date.now())}`
			);
			previewPartOn(element, [1]);
			await until(() => named('mail-replyset-part-preview').length === 1, 'the preview asked');
			const before = named('mail-replyset-show').length;
			element.remove();
			previewed.give(failed('PREVIEW_CHANGED', 'changed'));
			await settle();
			// Asked at 10:00 and held; every reply is delivered, and Mail is back at 11:00.
			delivered = true;
			vi.setSystemTime(new Date(2026, 11, 7, 11, 0));
			const back = Date.now();
			document.body.append(element);
			await until(() => named('mail-replyset-show').length === before + 1, 'the read on return');
			await until(() => element.replysetOutcome.includes('Every reply was sent'), 'the set sent');
			expect(element.replysetOutcome).toContain(
				`Every reply was sent · read started at ${clockOf(back, back)}`
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it('finding 95: a write begun while Mail is out of the page is refused unwritten, and Mail is not called', async () => {
		const calls: string[] = [];
		const gate = new MailGate({
			async call<T>(name: string): Promise<CommandResult<T>> {
				calls.push(name);
				return ok({}) as CommandResult<T>;
			},
		});
		gate.detach();
		const refused = await gate.call('mail-replyset-update', { replyset: 1, revision: 4 });
		expect(refused.success).toBe(false);
		expect(refused.error?.code).toBe(DETACHED);
		expect(refused.error?.code).toBe('MAIL_NOT_IN_PAGE');
		expect(calls).toHaveLength(0);
		// Back in the page, nothing refused is sent after all.
		gate.attach();
		await settle();
		expect(calls).toHaveLength(0);
	});
});

// Review pass 13 (Astra): each finding, failing on the twelfth pass's sources (`1cf8bf577`).

describe('review pass 13 (#4338)', () => {
	it('finding 96: a reply written elsewhere is shown, described and choosable from the same read', async () => {
		const pending = later();
		let reads = 0;
		const replies = (two: string | null) => [
			{ reply: 1, text: 'Yes.' },
			{ reply: 2, text: two },
			{ reply: 3, text: 'Yes.' },
		];
		const { element, field, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				() => {
					reads++;
					if (reads === 1) return ok(replysetData(1, 4, replies(null)));
					return reads === 2 ? pending.answer() : failed('MOUNT_TIMEOUT');
				},
			],
			'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (field(replyThree)?.value === 'Yes.' ? field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		element.go('replysets');
		await until(() => named('mail-replyset-list').length === 1, 'the list');
		element.go('replyset/1');
		await until(() => reads === 2, 'set 1 again, its read pending');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 2 && !element.replysetLoading,
			'the list again'
		);
		// Reply 2 written elsewhere, read while the list is open; the reopening's read then times out.
		pending.give(ok(replysetData(1, 5, replies('Newly written.'))));
		await settle();
		element.go('replyset/1');
		await until(() => reads === 3 && !element.replysetLoading, 'set 1 again, its read timed out');
		await settle();
		const two = element.replysetReplies.find((row) => row.reply === 2);
		expect(two?.text).toBe('Newly written.');
		expect(two?.facts).not.toContain('No text yet');
		expect(two?.written).toBe(true);
		expect(two?.choosable).toBe(true);
		// The other reply keeps what was typed on it.
		expect(element.replysetReplies.find((row) => row.reply === 3)?.text).toBe('Draft three.');
	});

	it('finding 97: an open held over V9 writing goes once a read in the background confirms that writing', async () => {
		const pending = later();
		let ones = 0;
		const { element, field, question, named } = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) => {
					if (input.replyset !== 1) return ok(replysetData(Number(input.replyset), 4, written(3)));
					ones++;
					return ones === 2 ? pending.answer() : ok(replysetData(1, 4, written(3)));
				},
			],
			'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (field(replyThree)?.value === 'Yes.' ? field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		element.go('replysets');
		await until(() => named('mail-replyset-list').length === 1, 'the list');
		element.go('replyset/1');
		await until(() => ones === 2, 'set 1 again, its read pending');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 2 && !element.replysetLoading,
			'the list again'
		);
		element.go('replyset/2');
		await until(question, 'the question');
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).not.toContain(2);
		// Mail confirms the writing exactly as typed: nothing would be lost, so set 2 opens.
		pending.give(ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Draft three.' }])));
		await until(() => element.replysetTitle === 'Reply set 2', 'set 2');
		expect(question()).toBeNull();
		expect(named('mail-replyset-show').map((call) => call.input.replyset)).toContain(2);
	});

	it('finding 98: a Discard pressed on one question is not the Discard of the question that replaces it', async () => {
		const { element, field, question, body, opened, named } = await onThread({ ...drafts });
		typeInto(body, 'See you Thursday.');
		element.go('draft/3');
		const draftBody = await until(
			() => (field('.draft-body')?.value === "Draft 3's text." ? field('.draft-body') : null),
			'draft 3'
		);
		typeInto(draftBody, 'A better note.');
		element.go('draft/5');
		const pressed = await until(
			() =>
				field('.discard-writing')?.textContent?.trim() === 'Discard it and open draft 5'
					? field('.discard-writing')
					: null,
			'the question for draft 5'
		);
		// The press begins on Discard for draft 5; the shell asks for thread 2 before it is released.
		pressed.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, composed: true }));
		element.route = 'thread/2';
		await until(
			() => field('.discard-writing')?.textContent?.trim() === 'Discard both and open thread 2',
			'the question for thread 2'
		);
		expect(field('.discard-writing')).not.toBe(pressed);
		expect(pressed.isConnected).toBe(false);
		// The release completes the press on the button it began on: nothing opens, and both writings stay.
		pressed.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }));
		press(pressed);
		await settle();
		expect(question()).not.toBeNull();
		expect(opened()).toEqual([1]);
		expect(named('mail-draft-show').map((call) => call.input.draft)).toEqual([3]);
		expect(field('.draft-body')?.value).toBe('A better note.');
	});
});

describe('review pass 14 (#4338)', () => {
	it('finding 99: V9 writing kept apart after a Save and its read time out, discarded, lets the open asked go', async () => {
		const sentRow = {
			id: 1,
			revision: 6,
			state: 'sent',
			account: 1,
			story: null,
			totalReplies: 3,
			readyReplies: 3,
			sentReplies: 3,
			createdAt: 1_764_800_000_000,
			updatedAt: 1_764_800_000_006,
		};
		const { element, question, named } = await onSetSaved(
			failed('MOUNT_TIMEOUT'),
			() => failed('MOUNT_TIMEOUT'),
			{ 'mail-replyset-list': [() => ok({ replysets: [sentRow], nextCursor: null })] }
		);
		await until(() => !element.replysetBusy, 'the read after the save');
		element.go('replysets');
		await until(
			() => named('mail-replyset-list').length === 1 && !element.replysetLoading,
			'the list'
		);
		await until(() => element.replysetUnsent.length === 1, 'the writing kept apart');
		element.go('replyset/2');
		await until(question, 'the question');
		// The last writing here is discarded: nothing is left to lose, so set 2 opens unasked again.
		element.replysetAct('discardUnsent');
		await until(() => element.replysetTitle === 'Reply set 2', 'set 2');
		expect(question()).toBeNull();
		expect(element.replysetUnsent).toEqual([]);
	});

	it('finding 100: a Discard replaced while it held focus gives focus to Keep editing', async () => {
		const pending = later();
		let ones = 0;
		const { element, field, question, named } = await mount('replyset/1', {
			...drafts,
			'mail-replyset-show': [
				(input) => {
					if (input.replyset !== 1) return ok(replysetData(Number(input.replyset), 4, written(3)));
					ones++;
					return ones === 2 ? pending.answer() : ok(replysetData(1, 4, written(3)));
				},
			],
			'mail-replyset-list': [ok({ replysets: [], nextCursor: null })],
			'mail-status': [quiet],
		});
		const reply = await until(
			() => (field(replyThree)?.value === 'Yes.' ? field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		element.go('replysets');
		await until(() => named('mail-replyset-list').length === 1, 'the list');
		element.go('replyset/1');
		await until(() => ones === 2, 'set 1 again, its read pending');
		element.go('draft/3');
		const draftBody = await until(
			() => (field('.draft-body')?.value === "Draft 3's text." ? field('.draft-body') : null),
			'draft 3'
		);
		typeInto(draftBody, 'A better note.');
		element.go('replyset/2');
		const first = await until(
			() =>
				field('.discard-writing')?.textContent?.trim().startsWith('Discard both')
					? field('.discard-writing')
					: null,
			'the question naming both'
		);
		first.focus();
		await until(
			() => element.shadowRoot?.activeElement?.closest('.discard-writing') != null,
			'focus on Discard'
		);
		// A read in the background confirms the reply set's writing: Discard now names the draft alone, a new button.
		pending.give(ok(replysetData(1, 5, [...written(2), { reply: 3, text: 'Draft three.' }])));
		await until(
			() =>
				question() !== null &&
				!field('.discard-writing')?.textContent?.trim().startsWith('Discard both') &&
				field('.discard-writing') !== null,
			'the question naming the draft alone'
		);
		await until(
			() => element.shadowRoot?.activeElement === field('.keep-editing'),
			'focus on Keep editing'
		);
	});
});

// Follow-ups of the review of #4338 (#4631): each failing on `1b2f3f8f0`, except `finding 1:`, which fails on `f41483651`.

describe('review follow-ups (#4631)', () => {
	it('finding 101: after a list discard answers, an open asked while the list is read again goes at once', async () => {
		const reread = later();
		let lists = 0;
		const { element, field, question, named } = await mount('drafts', {
			'mail-draft-list': [
				(input) => {
					if (input.discarded) return ok({ drafts: [], nextCursor: null });
					lists++;
					return lists === 1
						? ok({ drafts: [draftData(3, 1)], nextCursor: null })
						: reread.answer();
				},
			],
			'mail-draft-show': [
				(input) =>
					ok(draftData(Number(input.draft), 2, { state: 'discarded', body: "Draft 3's text." })),
			],
			'mail-draft-discard': [ok(draftData(3, 2, { state: 'discarded' }))],
		});
		await until(() => field('.new-message') && !element.draftsLoading, 'the list');
		element.discardDraft(3);
		await until(() => lists === 2, 'the list read again after the discard');
		// The discard is answered; only the list's read is pending. Draft 3, then Search, open unwaiting.
		element.go('draft/3');
		await until(() => element.draftState === 'discarded', 'draft 3, discarded');
		element.go('search');
		await until(() => element.view.view === 'search', 'search, not waiting');
		expect(question()).toBeNull();
		expect(named('mail-draft-discard')).toHaveLength(1);
		reread.give(ok({ drafts: [], nextCursor: null }));
	});

	it('finding 2: V9’s reply field after a reattach shows the draft the guard holds, and another set is still asked about', async () => {
		// The read asked while out of the page is held until the field is checked, so no newer read or time redraws the
		// rows in its place (pass 1, finding 2).
		const held = later();
		let shows = 0;
		const shown = await mount('replyset/1', {
			'mail-replyset-show': [
				(input) =>
					++shows === 1 ? ok(replysetData(Number(input.replyset), 4, written(3))) : held.answer(),
			],
		});
		const { element, field, question } = shown;
		const read = () => shown.named('mail-replyset-show').map((call) => call.input.replyset);
		const reply = await until(
			() => (field(replyThree)?.value === 'Yes.' ? field(replyThree) : null),
			'reply 3'
		);
		typeInto(reply, 'Draft three.');
		element.remove();
		element.replysetAct('recheck'); // A read asked while out of the page goes through the gate on reattach.
		await settle();
		expect(read()).toEqual([1]);
		document.body.append(element);
		await until(() => read().length === 2, 'the read on reattach');
		await settle();
		expect(field(replyThree)?.value).toBe('Draft three.');
		held.give(ok(replysetData(1, 4, written(3))));
		await settle();
		expect(field(replyThree)?.value).toBe('Draft three.');
		element.go('replyset/2');
		await until(question, 'the question');
		expect(field('#unsaved-text')?.textContent).toBe(
			'Your writing in reply set 1 is not saved. If you open reply set 2, it is discarded.'
		);
		expect(read()).not.toContain(2);
	});

	it('finding 1: a keystroke made just after a reattach stays in V9’s reply field', async () => {
		const { element, field, reply } = await onSet();
		typeInto(reply, 'Draft three.');
		element.remove();
		document.body.append(element);
		const back = field(replyThree);
		if (!back) throw new Error('no reply field after the reattach');
		typeInto(back, 'Draft three, more.');
		await settle();
		expect(field(replyThree)?.value).toBe('Draft three, more.');
		expect(element.replysetSaving.replies).toEqual([3]);
	});
});

// Chosen mail that leaves a list, search or story on refresh (#6734).

/** A scripted `events` grant: each `trigger` raises one `mount-mutated` event so M45 refreshes the view. */
function mutationEvents() {
	let seq = 0;
	let pending = false;
	const events: NonNullable<AppContextV1['events']> = {
		async list(options) {
			if (!options?.since) return { cursor: `e${seq}`, events: [], hasMore: false };
			if (!pending) return { cursor: `e${seq}`, events: [], hasMore: false };
			pending = false;
			seq++;
			return {
				cursor: `e${seq}`,
				events: [{ kind: 'mount-mutated', subject: {} } as EventV1],
				hasMore: false,
			};
		},
	};
	return {
		events,
		trigger(element: MailReply) {
			pending = true;
			element.eventsChanged();
		},
	};
}

describe('chosen mail pruned when it leaves on refresh (#6734)', () => {
	it('drops a chosen thread that leaves the inbox on refresh, keeps the rest, and updates count and Move targets', async () => {
		const { events, trigger } = mutationEvents();
		let refreshed = false;
		const { element, named } = await mount(
			'inbox',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [
					ok({
						accounts: [
							{ account: 1, address: 'one@example.com' },
							{ account: 2, address: 'two@example.com' },
						],
					}),
				],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-thread-list': [
					(input) => {
						if (input.mailbox === 10)
							return ok({ mailbox: 10, threads: [listed(1, 200)], nextCursor: null });
						return ok({
							mailbox: 20,
							threads: refreshed ? [] : [listed(2, 100)],
							nextCursor: null,
						});
					},
				],
				'mail-thread-open': [
					(input) =>
						ok({
							thread: input.thread,
							messages: [{ message: Number(input.thread) * 10, account: Number(input.thread) }],
							nextCursor: null,
						}),
				],
				'mail-archive': [
					ok({ operation: 99, command: 'mail-archive', state: 'done', messages: 1 }),
				],
			},
			document.body,
			events
		);
		await until(() => element.rows.length === 2 && !element.listLoading, 'both inbox threads');
		const row1 = element.rows.find((row) => row.thread === 1);
		const row2 = element.rows.find((row) => row.thread === 2);
		if (!row1 || !row2) throw new Error('expected both inbox rows');
		element.chooseThread(row1, true);
		element.chooseThread(row2, true);
		expect(element.choiceLine).toBe('2 chosen');
		expect(element.moveTargets).toEqual([]);

		refreshed = true;
		trigger(element);
		await until(() => element.rows.length === 1 && !element.listLoading, 'refreshed inbox');

		expect(element.chosen.map((pick) => pick.key)).toEqual(['t1:1']);
		expect(element.choiceLine).toBe('1 chosen');
		expect(element.moveTargets.map((target) => target.mailbox)).toEqual([10, 11]);

		await element.change('archive');
		expect(named('mail-archive')).toEqual([
			{ name: 'mail-archive', input: { messages: [10], account: 1 } },
		]);
	});

	it('drops a chosen search hit that leaves on refresh, keeps the rest, and updates count and Move targets', async () => {
		const { events, trigger } = mutationEvents();
		let refreshed = false;
		const { element, named } = await mount(
			'search',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [ok({ accounts: [] })],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-search': [
					() =>
						ok({
							hits: refreshed
								? [{ message: 101, thread: 1, account: 1, date: 200 }]
								: [
										{ message: 101, thread: 1, account: 1, date: 200 },
										{ message: 202, thread: 2, account: 2, date: 100 },
									],
							nextCursor: null,
						}),
				],
				'mail-archive': [
					ok({ operation: 99, command: 'mail-archive', state: 'done', messages: 1 }),
				],
			},
			document.body,
			events
		);
		await until(() => element.mailboxes.length === 4, 'mailboxes loaded');
		element.typeQuery('invoice');
		element.runSearch();
		await until(() => element.hits.length === 2 && !element.searchLoading, 'both search hits');
		const [hit1, hit2] = element.hits;
		if (!hit1 || !hit2) throw new Error('expected both search hits');
		element.chooseHit(hit1, true);
		element.chooseHit(hit2, true);
		expect(element.choiceLine).toBe('2 chosen');
		expect(element.moveTargets).toEqual([]);

		refreshed = true;
		trigger(element);
		await until(() => element.hits.length === 1 && !element.searchLoading, 'refreshed search');

		expect(element.chosen.map((pick) => pick.key)).toEqual(['m101']);
		expect(element.choiceLine).toBe('1 chosen');
		expect(element.moveTargets.map((target) => target.mailbox)).toEqual([10, 11]);

		await element.change('archive');
		expect(named('mail-archive')).toEqual([
			{ name: 'mail-archive', input: { messages: [101], account: 1 } },
		]);
	});

	it('drops a chosen story message that leaves on refresh, keeps the rest, and updates count and Move targets', async () => {
		const { events, trigger } = mutationEvents();
		let refreshed = false;
		const storyBody = (messages: Array<{ message: number; thread: number; account: number }>) => ({
			story: { story: 1, by: 'list', messages: messages.length, lastDate: 200 },
			messages,
			nextCursor: null,
		});
		const { element, named } = await mount(
			'story/1',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [ok({ accounts: [] })],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [
					() =>
						ok({
							changes: refreshed ? [{ story: 1, state: 'current' }] : [],
							reset: false,
							more: false,
							nextCursor: refreshed ? 's2' : 's1',
						}),
				],
				'mail-story-open': [
					() =>
						ok(
							storyBody(
								refreshed
									? [{ message: 301, thread: 31, account: 1 }]
									: [
											{ message: 301, thread: 31, account: 1 },
											{ message: 302, thread: 32, account: 2 },
										]
							)
						),
				],
				'mail-archive': [
					ok({ operation: 99, command: 'mail-archive', state: 'done', messages: 1 }),
				],
			},
			document.body,
			events
		);
		await until(
			() =>
				element.storyMembers.length === 2 &&
				element.mailboxes.length === 4 &&
				!element.storiesLoading,
			'story members and mailboxes'
		);
		const [member1, member2] = element.storyMembers;
		if (!member1 || !member2) throw new Error('expected both story members');
		element.chooseMember(member1, true);
		element.chooseMember(member2, true);
		expect(element.choiceLine).toBe('2 chosen');
		expect(element.moveTargets).toEqual([]);

		refreshed = true;
		trigger(element);
		await until(() => element.storyMembers.length === 1, 'refreshed story');

		expect(element.chosen.map((pick) => pick.key)).toEqual(['m301']);
		expect(element.choiceLine).toBe('1 chosen');
		expect(element.moveTargets.map((target) => target.mailbox)).toEqual([10, 11]);

		await element.change('archive');
		expect(named('mail-archive')).toEqual([
			{ name: 'mail-archive', input: { messages: [301], account: 1 } },
		]);
	});

	it('keeps the choice while a list is loading or when a refresh fails, and prunes once a later refresh succeeds', async () => {
		const held = later();
		let calls = 0;
		const { element } = await mount('inbox', {
			'mail-status': [ok(statusOf([1, 10, 11]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'one@example.com' }] })],
			'mail-policy-show': [ok({})],
			'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
			'mail-thread-list': [
				() => {
					calls++;
					if (calls === 1) return ok({ mailbox: 10, threads: [listed(1, 200)], nextCursor: null });
					if (calls === 2) return held.answer();
					return ok({ mailbox: 10, threads: [], nextCursor: null });
				},
			],
		});
		await until(() => element.rows.length === 1 && !element.listLoading, 'initial inbox');
		const [row] = element.rows;
		if (!row) throw new Error('expected inbox row');
		element.chooseThread(row, true);
		expect(element.choiceLine).toBe('1 chosen');

		// Retry reopens the list: rows clear while loading, and the choice stays.
		element.retry();
		await until(
			() => calls === 2 && element.listLoading && element.rows.length === 0,
			'retry in flight with empty rows'
		);
		expect(element.chosen.map((pick) => pick.key)).toEqual(['t1:1']);
		expect(element.choiceLine).toBe('1 chosen');

		// When the read fails with rows still empty, the choice still stays.
		held.give(failed('MOUNT_UNREACHABLE'));
		await until(() => !element.listLoading, 'failed retry settled');
		expect(element.rows).toEqual([]);
		expect(element.chosen.map((pick) => pick.key)).toEqual(['t1:1']);
		expect(element.choiceLine).toBe('1 chosen');

		// Once a later read succeeds without the thread, it is dropped.
		element.retry();
		await until(() => calls === 3 && !element.listLoading, 'succeeded retry');
		expect(element.chosen).toEqual([]);
		expect(element.choiceLine).toBe('Choose threads to change them');
		expect(element.moveTargets).toEqual([]);
	});

	it('keeps "All of these" selection across a refresh as before', async () => {
		const { events, trigger } = mutationEvents();
		let calls = 0;
		const { element, named } = await mount(
			'inbox',
			{
				'mail-status': [ok(statusOf([1, 10, 11]))],
				'mail-account-list': [ok({ accounts: [{ account: 1, address: 'one@example.com' }] })],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-thread-list': [
					() => {
						calls++;
						return ok({
							mailbox: 10,
							threads: calls === 1 ? [listed(1, 200), listed(2, 100)] : [listed(1, 200)],
							nextCursor: null,
						});
					},
				],
				'mail-selection-create': [ok({ selection: 42, count: 5 })],
				'mail-archive': [
					ok({ operation: 99, command: 'mail-archive', state: 'done', messages: 5 }),
				],
			},
			document.body,
			events
		);
		await until(() => element.rows.length === 2 && !element.listLoading, 'initial inbox');
		await element.chooseAll();
		expect(element.chosenAll).toBe(5);
		expect(element.choiceLine).toBe('All 5 messages here are chosen');

		trigger(element);
		await until(() => calls === 2 && !element.listLoading, 'refreshed inbox');
		expect(element.chosenAll).toBe(5);
		expect(element.choiceLine).toBe('All 5 messages here are chosen');

		await element.change('archive');
		expect(named('mail-archive')).toEqual([
			{ name: 'mail-archive', input: { selection: 42, expectedCount: 5 } },
		]);
	});

	it('keeps chosen story messages when a refresh fails, and prunes once a later refresh succeeds', async () => {
		const { events, trigger } = mutationEvents();
		let step = 0;
		const { element } = await mount(
			'story/1',
			{
				'mail-status': [ok(statusOf([1, 10, 11]))],
				'mail-account-list': [ok({ accounts: [] })],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [
					() =>
						ok({
							changes: step > 0 ? [{ story: 1, state: 'current' }] : [],
							reset: false,
							more: false,
							nextCursor: `s${step + 1}`,
						}),
				],
				'mail-story-open': [
					() => {
						if (step === 1) return failed('MOUNT_UNREACHABLE');
						const messages = step === 0 ? [{ message: 301, thread: 31, account: 1 }] : [];
						return ok({
							story: { story: 1, by: 'list', messages: messages.length, lastDate: 200 },
							messages,
							nextCursor: null,
						});
					},
				],
			},
			document.body,
			events
		);
		await until(
			() => element.storyMembers.length === 1 && !element.storiesLoading,
			'initial story member'
		);
		const [member] = element.storyMembers;
		if (!member) throw new Error('expected story member');
		element.chooseMember(member, true);
		expect(element.choiceLine).toBe('1 chosen');

		// A failed refresh does not clear the choice.
		step = 1;
		trigger(element);
		await until(() => element.viewNotice.startsWith('Not done:'), 'failed story refresh');
		expect(element.chosen.map((pick) => pick.key)).toEqual(['m301']);
		expect(element.choiceLine).toBe('1 chosen');

		// A subsequent successful refresh drops the missing member.
		step = 2;
		trigger(element);
		await until(() => element.storyMembers.length === 0, 'succeeded story refresh');
		expect(element.chosen).toEqual([]);
		expect(element.choiceLine).toBe('Choose messages to change them');
	});

	it('prunes vanished threads from a refreshed account even when another account fails on refresh', async () => {
		const { events, trigger } = mutationEvents();
		let refreshed = false;
		const { element, named } = await mount(
			'inbox',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [
					ok({
						accounts: [
							{ account: 1, address: 'one@example.com' },
							{ account: 2, address: 'two@example.com' },
						],
					}),
				],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-thread-list': [
					(input) => {
						if (input.mailbox === 10)
							return ok({
								mailbox: 10,
								threads: refreshed ? [] : [listed(1, 200)],
								nextCursor: null,
							});
						if (refreshed) return failed('MOUNT_UNREACHABLE');
						return ok({ mailbox: 20, threads: [listed(2, 100)], nextCursor: null });
					},
				],
				'mail-thread-open': [
					(input) =>
						ok({
							thread: input.thread,
							messages: [{ message: Number(input.thread) * 10, account: Number(input.thread) }],
							nextCursor: null,
						}),
				],
				'mail-trash': [ok({ operation: 99, command: 'mail-trash', state: 'done', messages: 1 })],
			},
			document.body,
			events
		);
		await until(() => element.rows.length === 2 && !element.listLoading, 'both inbox threads');
		const row1 = element.rows.find((row) => row.thread === 1);
		const row2 = element.rows.find((row) => row.thread === 2);
		if (!row1 || !row2) throw new Error('expected both inbox rows');
		element.chooseThread(row1, true);
		element.chooseThread(row2, true);

		refreshed = true;
		trigger(element);
		await until(() => element.rows.length === 1 && !element.listLoading, 'partial inbox refresh');

		expect(element.chosen.map((pick) => pick.key)).toEqual(['t2:2']);
		expect(element.choiceLine).toBe('1 chosen');
		expect(element.moveTargets.map((target) => target.mailbox)).toEqual([20, 21]);

		await element.change('trash');
		expect(named('mail-trash')).toEqual([
			{ name: 'mail-trash', input: { messages: [20], account: 2 } },
		]);
	});

	it('aborts an in-flight action when a refresh prunes a chosen thread, and preserves surviving picks', async () => {
		const { events, trigger } = mutationEvents();
		const openHeld = later();
		let refreshed = false;
		const { element, named } = await mount(
			'inbox',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [
					ok({
						accounts: [
							{ account: 1, address: 'one@example.com' },
							{ account: 2, address: 'two@example.com' },
						],
					}),
				],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-thread-list': [
					(input) => {
						if (input.mailbox === 10)
							return ok({
								mailbox: 10,
								threads: refreshed ? [] : [listed(1, 200)],
								nextCursor: null,
							});
						return ok({ mailbox: 20, threads: [listed(2, 100)], nextCursor: null });
					},
				],
				'mail-thread-open': [
					(input) =>
						input.thread === 1
							? openHeld.answer()
							: ok({ thread: 2, messages: [{ message: 20, account: 2 }], nextCursor: null }),
				],
				'mail-trash': [ok({ operation: 99, command: 'mail-trash', state: 'done', messages: 1 })],
			},
			document.body,
			events
		);
		await until(() => element.rows.length === 2 && !element.listLoading, 'both inbox threads');
		const row1 = element.rows.find((row) => row.thread === 1);
		const row2 = element.rows.find((row) => row.thread === 2);
		if (!row1 || !row2) throw new Error('expected both inbox rows');
		element.chooseThread(row1, true);
		element.chooseThread(row2, true);

		const acting = element.change('trash');
		await until(() => named('mail-thread-open').length === 1, 'thread read in flight');

		refreshed = true;
		trigger(element);
		await until(() => element.rows.length === 1 && !element.listLoading, 'refreshed inbox');
		expect(element.chosen.map((pick) => pick.key)).toEqual(['t2:2']);

		openHeld.give(ok({ thread: 1, messages: [{ message: 10, account: 1 }], nextCursor: null }));
		await acting;

		expect(named('mail-trash')).toEqual([]);
		expect(element.chosen.map((pick) => pick.key)).toEqual(['t2:2']);
		expect(element.choiceLine).toBe('1 chosen');
		expect(element.moveTargets.map((target) => target.mailbox)).toEqual([20, 21]);
	});

	it('drops a chosen search hit when its account attribution changes on refresh', async () => {
		const { events, trigger } = mutationEvents();
		let refreshed = false;
		const { element } = await mount(
			'search',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [ok({ accounts: [] })],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-search': [
					() =>
						ok({
							hits: [{ message: 101, thread: 1, account: refreshed ? 2 : 1, date: 200 }],
							nextCursor: null,
						}),
				],
			},
			document.body,
			events
		);
		await until(() => element.mailboxes.length === 4, 'mailboxes loaded');
		element.typeQuery('invoice');
		element.runSearch();
		await until(() => element.hits.length === 1 && !element.searchLoading, 'initial search hit');
		const [hit] = element.hits;
		if (!hit) throw new Error('expected search hit');
		element.chooseHit(hit, true);
		expect(element.choiceLine).toBe('1 chosen');

		refreshed = true;
		trigger(element);
		await until(() => element.hits[0]?.account === 2 && !element.searchLoading, 'reattributed hit');

		expect(element.chosen).toEqual([]);
		expect(element.choiceLine).toBe('Choose messages to change them');
		expect(element.moveTargets).toEqual([]);
	});

	it('preserves an unrelated story-list failure notice when a reset story member refresh succeeds', async () => {
		const { events, trigger } = mutationEvents();
		let refreshed = false;
		const { element } = await mount(
			'story/1',
			{
				'mail-status': [ok(statusOf([1, 10, 11]))],
				'mail-account-list': [ok({ accounts: [] })],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [
					() =>
						ok({
							changes: [],
							reset: refreshed,
							more: false,
							nextCursor: refreshed ? 's2' : 's1',
						}),
				],
				'mail-story-list': [() => failed('MOUNT_UNREACHABLE')],
				'mail-story-open': [
					() =>
						ok({
							story: { story: 1, by: 'list', messages: refreshed ? 0 : 1, lastDate: 200 },
							messages: refreshed ? [] : [{ message: 301, thread: 31, account: 1 }],
							nextCursor: null,
						}),
				],
			},
			document.body,
			events
		);
		await until(
			() => element.storyMembers.length === 1 && !element.storiesLoading,
			'initial story member'
		);
		const [member] = element.storyMembers;
		if (!member) throw new Error('expected story member');
		element.chooseMember(member, true);

		refreshed = true;
		trigger(element);
		await until(() => element.storyMembers.length === 0, 'refreshed story after reset');

		expect(element.chosen).toEqual([]);
		expect(element.viewNotice).toContain('Not done:');
		expect(element.canRetry).toBe(true);
	});
});

// Action results belonging to the view and choice where they began (#6782).

describe('action results belong to the view where they began (#6782)', () => {
	it('keeps a choice made in Search while an archive from the inbox finishes, and clears it when archived in place', async () => {
		const archive = later();
		const { element, named } = await mount('inbox', {
			'mail-status': [ok(statusOf([1, 10, 11]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'one@example.com' }] })],
			'mail-policy-show': [ok({})],
			'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
			'mail-thread-list': [ok({ mailbox: 10, threads: [listed(1, 200)], nextCursor: null })],
			'mail-thread-open': [
				ok({ thread: 1, messages: [{ message: 10, account: 1 }], nextCursor: null }),
			],
			'mail-archive': [
				archive.answer,
				ok({ operation: 100, command: 'mail-archive', state: 'done', messages: 1 }),
			],
			'mail-search': [
				ok({
					hits: [{ message: 201, thread: 2, account: 1, date: 200 }],
					nextCursor: null,
				}),
			],
		});
		await until(() => element.rows.length === 1 && !element.listLoading, 'inbox thread');
		const [row] = element.rows;
		if (!row) throw new Error('expected inbox row');
		element.chooseThread(row, true);
		expect(element.choiceLine).toBe('1 chosen');

		const archiving = element.change('archive');
		await until(() => named('mail-archive').length === 1, 'archive in flight');

		element.go('search');
		await until(() => element.view.view === 'search', 'search view');
		element.typeQuery('invoice');
		element.runSearch();
		await until(() => element.hits.length === 1 && !element.searchLoading, 'search hit');
		const [hit] = element.hits;
		if (!hit) throw new Error('expected search hit');
		element.chooseHit(hit, true);
		expect(element.chosen.map((pick) => pick.key)).toEqual(['m201']);
		expect(element.choiceLine).toBe('1 chosen');

		archive.give(ok({ operation: 99, command: 'mail-archive', state: 'done', messages: 1 }));
		await archiving;

		expect(element.chosen.map((pick) => pick.key)).toEqual(['m201']);
		expect(element.choiceLine).toBe('1 chosen');
		expect(element.moveTargets.map((target) => target.mailbox)).toEqual([10, 11]);

		// Acting on the choice while staying on Search still clears it.
		await element.change('archive');
		expect(named('mail-archive')).toEqual([
			{ name: 'mail-archive', input: { messages: [10], account: 1 } },
			{ name: 'mail-archive', input: { messages: [201], account: 1 } },
		]);
		expect(element.chosen).toEqual([]);
		expect(element.choiceLine).toBe('Choose messages to change them');
	});

	it('keeps a new choice made in the same list while an archive finishes', async () => {
		const archive = later();
		const { element, named } = await mount('inbox', {
			'mail-status': [ok(statusOf([1, 10, 11]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'one@example.com' }] })],
			'mail-policy-show': [ok({})],
			'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
			'mail-thread-list': [
				ok({ mailbox: 10, threads: [listed(1, 200), listed(2, 100)], nextCursor: null }),
			],
			'mail-thread-open': [
				ok({ thread: 1, messages: [{ message: 10, account: 1 }], nextCursor: null }),
			],
			'mail-archive': [archive.answer],
		});
		await until(() => element.rows.length === 2 && !element.listLoading, 'both inbox threads');
		const row1 = element.rows.find((row) => row.thread === 1);
		const row2 = element.rows.find((row) => row.thread === 2);
		if (!row1 || !row2) throw new Error('expected both inbox rows');
		element.chooseThread(row1, true);

		const archiving = element.change('archive');
		await until(() => named('mail-archive').length === 1, 'archive in flight');

		element.chooseThread(row1, false);
		element.chooseThread(row2, true);
		expect(element.chosen.map((pick) => pick.key)).toEqual(['t2:1']);

		archive.give(ok({ operation: 99, command: 'mail-archive', state: 'done', messages: 1 }));
		await archiving;

		expect(element.chosen.map((pick) => pick.key)).toEqual(['t2:1']);
		expect(element.choiceLine).toBe('1 chosen');
	});

	it('still clears remaining acted-on picks when a refresh prunes another pick mid-change', async () => {
		const { events, trigger } = mutationEvents();
		const secondMark = later();
		let refreshed = false;
		const { element, named } = await mount(
			'inbox',
			{
				'mail-status': [ok(statusOf([1, 10, 11], [2, 20, 21]))],
				'mail-account-list': [
					ok({
						accounts: [
							{ account: 1, address: 'one@example.com' },
							{ account: 2, address: 'two@example.com' },
						],
					}),
				],
				'mail-policy-show': [ok({})],
				'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
				'mail-thread-list': [
					(input) => {
						if (input.mailbox === 10)
							return ok({
								mailbox: 10,
								threads: refreshed ? [] : [listed(1, 200)],
								nextCursor: null,
							});
						return ok({ mailbox: 20, threads: [listed(2, 100)], nextCursor: null });
					},
				],
				'mail-thread-open': [
					(input) =>
						ok({
							thread: input.thread,
							messages: [{ message: Number(input.thread) * 10, account: Number(input.thread) }],
							nextCursor: null,
						}),
				],
				'mail-mark': [
					ok({ operation: 98, command: 'mail-mark', state: 'done', messages: 1 }),
					secondMark.answer,
				],
			},
			document.body,
			events
		);
		await until(() => element.rows.length === 2 && !element.listLoading, 'both inbox threads');
		const row1 = element.rows.find((row) => row.thread === 1);
		const row2 = element.rows.find((row) => row.thread === 2);
		if (!row1 || !row2) throw new Error('expected both inbox rows');
		element.chooseThread(row1, true);
		element.chooseThread(row2, true);

		const marking = element.change('read');
		await until(() => named('mail-mark').length === 2, 'second account mark in flight');

		refreshed = true;
		trigger(element);
		await until(() => element.rows.length === 1 && !element.listLoading, 'refreshed inbox');
		expect(element.chosen.map((pick) => pick.key)).toEqual(['t2:2']);

		secondMark.give(ok({ operation: 99, command: 'mail-mark', state: 'done', messages: 1 }));
		await marking;

		expect(element.chosen).toEqual([]);
		expect(element.choiceLine).toBe('Choose threads to change them');
		expect(element.moveTargets).toEqual([]);
	});

	it('does not show a failed start of a reply set on another view, but still shows it when staying on the story', async () => {
		const first = later();
		const second = later();
		const { element, named } = await mount('story/1', {
			'mail-status': [ok(statusOf([1, 10, 11]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'one@example.com' }] })],
			'mail-policy-show': [ok({})],
			'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
			'mail-story-open': [
				ok({
					story: { story: 1, by: 'list', messages: 1, lastDate: 200 },
					messages: [{ message: 301, thread: 31, account: 1 }],
					nextCursor: null,
				}),
			],
			'mail-thread-list': [ok({ mailbox: 10, threads: [listed(1, 200)], nextCursor: null })],
			'mail-replyset-create': [first.answer, second.answer],
		});
		await until(() => element.storyCard !== null && !element.storiesLoading, 'story loaded');

		const starting = element.startReplySet();
		await until(() => named('mail-replyset-create').length === 1, 'reply set create in flight');

		element.go('inbox');
		await until(() => element.view.view === 'inbox' && !element.listLoading, 'inbox loaded');
		expect(element.viewNotice).toBe('');

		first.give(failed('MOUNT_UNREACHABLE'));
		await starting;

		expect(element.view.view).toBe('inbox');
		expect(element.viewNotice).toBe('');
		expect(element.viewTone).toBe('info');
		expect(element.canRetry).toBe(false);

		// Staying on the story still surfaces a failure.
		element.go('story/1');
		await until(() => element.storyCard !== null && !element.storiesLoading, 'story reloaded');
		const retrying = element.startReplySet();
		await until(() => named('mail-replyset-create').length === 2, 'second create in flight');
		second.give(failed('MOUNT_UNREACHABLE'));
		await retrying;
		expect(element.view.view).toBe('story');
		expect(element.viewNotice).not.toBe('');
	});

	it('does not show a failed start of a reply set after leaving and returning to the same story', async () => {
		const create = later();
		const { element, named } = await mount('story/1', {
			'mail-status': [ok(statusOf([1, 10, 11]))],
			'mail-account-list': [ok({ accounts: [{ account: 1, address: 'one@example.com' }] })],
			'mail-policy-show': [ok({})],
			'mail-story-changes': [ok({ changes: [], reset: false, more: false, nextCursor: 's1' })],
			'mail-story-open': [
				ok({
					story: { story: 1, by: 'list', messages: 1, lastDate: 200 },
					messages: [{ message: 301, thread: 31, account: 1 }],
					nextCursor: null,
				}),
			],
			'mail-thread-list': [ok({ mailbox: 10, threads: [listed(1, 200)], nextCursor: null })],
			'mail-replyset-create': [create.answer],
		});
		await until(() => element.storyCard !== null && !element.storiesLoading, 'story loaded');

		const starting = element.startReplySet();
		await until(() => named('mail-replyset-create').length === 1, 'reply set create in flight');

		element.go('inbox');
		await until(() => element.view.view === 'inbox' && !element.listLoading, 'inbox loaded');
		element.go('story/1');
		await until(() => element.storyCard !== null && !element.storiesLoading, 'story reloaded');

		create.give(failed('MOUNT_UNREACHABLE'));
		await starting;

		expect(element.view.view).toBe('story');
		expect(element.viewNotice).toBe('');
		expect(element.viewTone).toBe('info');
	});
});
