// @vitest-environment happy-dom
/**
 * Saving a message's file (#6082) in the real `mail-reply` element, as the shell mounts it: leaving the thread or Mail
 * while a file is still being read asks the person nothing afterwards, and Save keeps its place and says its file.
 * How a file is read is `saving.test.ts`'s.
 */

import type { AppContextV1, CommandResult, SaveFileV1 } from '@lushly-dev/loam-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { defineMailElements, type MailReply } from '../src/elements.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

let element: MailReply | undefined;
afterEach(() => element?.remove());

async function until<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
	for (let turn = 0; turn < 200; turn++) {
		const found = read();
		if (found) return found;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error(`timed out waiting for ${what}`);
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** An answer held until the test gives it, as a slow call. */
function later() {
	let give: (result: CommandResult<unknown>) => void = () => {};
	const held = new Promise<CommandResult<unknown>>((resolve) => {
		give = resolve;
	});
	return { answer: (() => held) as unknown as Answer, give };
}

const threadOf = (thread: unknown) =>
	ok({
		thread,
		messages: [
			{
				message: Number(thread) * 10,
				date: 1,
				content: { trust: 'content', sender: { address: 'ada@example.com' }, subject: 'Hi' },
			},
		],
		nextCursor: null,
	});

/** The whole file, three bytes, in one window: the last there is. */
const window = ok({
	size: 3,
	typeDiffers: false,
	bytesFrom: 0,
	nextFrom: null,
	content: { trust: 'content', bytes: btoa('a,b') },
});

/** Thread 1's message, its two files listed; `asked` is the name of each file Loam asks the person where to save. */
async function onFiles(attachment: Answer, thread: Answer = (input) => threadOf(input.thread)) {
	const answers: Record<string, Answer[]> = {
		'mail-thread-open': [(input) => (input.thread === 1 ? threadOf(1) : asResult(thread, input))],
		'mail-record-list': [ok({ records: [], nextCursor: null })],
		'mail-message-open': [
			(input) =>
				ok({
					message: input.message,
					nextFrom: null,
					content: {
						trust: 'content',
						text: 'Text',
						files: [
							{ place: '2', name: 'a.csv', type: 'text/csv', size: 3 },
							{ place: '3', name: 'b.csv', type: 'text/csv', size: 3 },
						],
					},
				}),
		],
		'mail-attachment-open': [attachment],
	};
	const script = scripted(answers);
	const asked: string[] = [];
	if (!customElements.get('mail-reply'))
		await defineMailElements({ registry: customElements } as unknown as AppContextV1);
	element = document.createElement('mail-reply') as MailReply;
	element.context = {
		client: {
			call: async (name: string, input?: unknown) =>
				name in answers ? script.client.call(name, input) : failed('NOT_SCRIPTED'),
		},
		navigate: async () => {},
		files: {
			async save(file: SaveFileV1) {
				await file.read();
				asked.push(file.name);
				return { success: true, data: { saved: true } };
			},
		},
	} as unknown as AppContextV1;
	element.route = 'thread/1';
	document.body.append(element);
	const buttons = () => [
		...(element?.shadowRoot?.querySelectorAll<HTMLElement>('.file violet-button') ?? []),
	];
	await until(() => buttons().length === 2, 'the files');
	const note = (at = 0) =>
		element?.shadowRoot?.querySelectorAll('.file [role="status"]')[at]?.textContent;
	return { ...script, element, asked, buttons, note };
}
const asResult = (answer: Answer, input: Record<string, unknown>) =>
	typeof answer === 'function' ? answer(input) : answer;

describe('saving a file, on the page (#6082)', () => {
	it('asks nothing once the person left Mail, though the last read was under way', async () => {
		const read = later();
		const { element, asked, buttons, note, named } = await onFiles(read.answer);
		buttons()[0]?.click();
		await until(() => named('mail-attachment-open').length === 1, 'the read');
		element.remove();
		read.give(window);
		await settle();
		expect(asked).toEqual([]);
		// Back in Mail, the person sees why there is no file, and may save it.
		document.body.append(element);
		await until(() => note() === 'Not saved: you left before it was read', 'the note');
		buttons()[0]?.click();
		await until(() => note() === 'Saved', 'the file saved');
		expect(asked).toEqual(['a.csv']);
	});

	it('asks nothing once the person opened another thread, however slowly that one comes', async () => {
		const read = later();
		const next = later();
		const { element, asked, buttons, named } = await onFiles(read.answer, next.answer);
		buttons()[0]?.click();
		await until(() => named('mail-attachment-open').length === 1, 'the read');
		element.go('thread/2');
		await until(() => named('mail-thread-open').length === 2, 'the other thread');
		read.give(window);
		await settle();
		expect(asked).toEqual([]);
		next.give(threadOf(2));
	});

	it('keeps one button in its place, which says what it does to which file', async () => {
		const read = later();
		const { buttons, note } = await onFiles(read.answer);
		// `violet-button` is said by its property: an `aria-label` on it goes unheard.
		const said = () => buttons().map((each) => [each.textContent?.trim(), each.ariaLabel]);
		const save = [
			['Save', 'Save file 1 of message 10'],
			['Save', 'Save file 2 of message 10'],
		];
		const [button] = buttons();
		await settle();
		expect(said()).toEqual(save);
		button?.click();
		await settle();
		expect(said()).toEqual([['Stop', 'Stop saving file 1 of message 10'], save[1]]);
		read.give(window);
		await until(() => note() === 'Saved', 'the file saved');
		await settle();
		// The same button: one taken away would take the keyboard's place on the page with it.
		expect(buttons()[0]).toBe(button);
		expect(said()).toEqual(save);
	});
});
