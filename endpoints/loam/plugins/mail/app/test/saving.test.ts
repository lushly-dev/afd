/**
 * Saving a message's file from the thread view (#6082): read whole a window at a time, given to Loam's `files.save` in
 * the click, one at a time, and stopped when the person says so or leaves. What Loam does with the file is its own.
 */

import type { CommandResult, FilesV1, SaveFileV1 } from '@lushly-dev/loam-sdk';
import { describe, expect, it } from 'vitest';
import { MailGate } from '../src/mail-gate.js';
import { type FileShown, Reading } from '../src/reading.js';
import { type Answer, failed, ok, scripted } from './scripted.js';

const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const FILE = Uint8Array.from({ length: 250 }, (_, at) => (at * 7) % 256);

/** The engine's answers for `file`, `step` bytes at a time. */
const windows =
	(file: Uint8Array, step: number, more: Record<string, unknown> = {}): Answer =>
	(input) => {
		const from = input.from as number;
		const next = Math.min(from + step, file.length);
		return ok({
			size: file.length,
			typeDiffers: false,
			bytesFrom: from,
			nextFrom: next < file.length ? next : null,
			content: { trust: 'content', bytes: base64(file.subarray(from, next)) },
			...more,
		});
	};

const LISTED = [
	{ place: '2', name: '../../run me.pdf', type: 'application/pdf', size: 240 },
	{ place: '3', name: '', type: 'message/rfc822', size: 12 },
];

/** Loam's `files`: keeps what it was given, and answers what the test says once the file is read. */
function host(answer: () => CommandResult<{ saved: boolean }> = () => given(true)) {
	const saved: Array<{ name: string; bytes: Uint8Array }> = [];
	const asked: string[] = [];
	const files: FilesV1 = {
		async save(file: SaveFileV1) {
			asked.push(file.name);
			const bytes = await file.read();
			saved.push({ name: file.name, bytes });
			return answer();
		},
	};
	return { files, saved, asked };
}
const given = (saved: boolean): CommandResult<{ saved: boolean }> => ({
	success: true,
	data: { saved },
});

async function opened(attachment: Answer[]) {
	const { client, named } = scripted({
		'mail-record-list': [ok({ records: [], nextCursor: null })],
		'mail-message-open': [
			(input) =>
				ok({
					message: 8,
					thread: 8,
					nextFrom: input.from === undefined ? 4 : null,
					content: { trust: 'content', text: 'Text', files: LISTED },
				}),
		],
		'mail-attachment-open': attachment,
	});
	const gate = new MailGate(client);
	/** Each note the person saw of the first file, in order. */
	const notes: string[] = [];
	const reading: Reading = new Reading(gate, () => {
		const note = reading.messages[0]?.opened?.files[0]?.note;
		if (note !== undefined && note !== notes.at(-1)) notes.push(note);
	});
	await reading.open(8, [
		{
			message: 8,
			date: 1,
			content: { trust: 'content', sender: { address: 'ada@example.com' }, subject: 'Hi' },
		},
	]);
	const file = (at = 0) => reading.messages[0]?.opened?.files[at] as FileShown;
	return { reading, notes, file, named };
}

const settled = async (file: () => FileShown) => {
	for (let turn = 0; turn < 200 && file().saving !== 'no'; turn++) await Promise.resolve();
	expect(file().saving).toBe('no');
};

describe('saving a file (#6082)', () => {
	it('gives Loam the whole file, read a window at a time, under the name its sender gave it', async () => {
		const { reading, notes, file, named } = await opened([windows(FILE, 60)]);
		const { files, saved, asked } = host();
		reading.saveFile(8, '2', files);
		// Loam is asked in the click, before anything is awaited, or it would refuse.
		expect(asked).toEqual(['../../run me.pdf']);
		expect(file().saving).toBe('reading');
		await settled(file);
		expect(saved).toEqual([{ name: '../../run me.pdf', bytes: FILE }]);
		expect(named('mail-attachment-open').map((call) => call.input)).toEqual(
			[0, 60, 120, 180, 240].map((from) => ({ message: 8, place: '2', from }))
		);
		expect(notes).toEqual([
			'',
			'Getting the file',
			'Getting the file: 20%',
			'Getting the file: 40%',
			'Getting the file: 70%',
			'Getting the file: 90%',
			'Getting the file: 100%',
			'Choose where to save it',
			'Saved',
		]);
	});

	it('says what the file is once the engine holds it, and names a message with no name', async () => {
		const { reading, file } = await opened([windows(FILE, 250, { typeDiffers: true })]);
		const { files, asked } = host(() => given(false));
		expect(file().line).toBe('../../run me.pdf, application/pdf, 240 B');
		reading.saveFile(8, '2', files);
		await settled(file);
		expect(file().line).toBe('../../run me.pdf, application/pdf, 250 B: not the type it claims');
		// The person cancelled Loam's question: nothing is said.
		expect(file()).toMatchObject({ note: '', failed: false });
		reading.saveFile(8, '3', files);
		expect(asked).toEqual(['../../run me.pdf', 'Message.eml']);
	});

	it('reads files asked for together one after another, each once', async () => {
		const { reading, file, named } = await opened([windows(FILE, 125)]);
		const { files, saved } = host();
		reading.saveFile(8, '2', files);
		reading.saveFile(8, '3', files);
		reading.saveFile(8, '2', files);
		await settled(() => file(1));
		expect(saved.map((each) => each.name)).toEqual(['../../run me.pdf', 'Message.eml']);
		expect(named('mail-attachment-open').map((call) => call.input.place)).toEqual([
			'2',
			'2',
			'3',
			'3',
		]);
	});

	it('stops when the person says so, and can be asked again', async () => {
		const { reading, file, named } = await opened([windows(FILE, 60)]);
		const { files, saved } = host();
		reading.saveFile(8, '2', files);
		reading.stopSaving(8, '2');
		expect(file()).toMatchObject({ saving: 'no', note: '' });
		reading.saveFile(8, '2', files);
		await settled(file);
		// The stopped one gave Loam nothing, and said nothing over the second.
		expect(saved).toHaveLength(1);
		expect(file().note).toBe('Saved');
		expect(named('mail-attachment-open')).toHaveLength(5);
	});

	it('gives up when the person leaves the thread', async () => {
		const { reading } = await opened([windows(FILE, 60)]);
		const { files, saved } = host();
		reading.saveFile(8, '2', files);
		reading.close();
		for (let turn = 0; turn < 50; turn++) await Promise.resolve();
		expect(saved).toEqual([]);
	});

	it('reads the next file at once when the one before is stopped, but never two at once', async () => {
		// The first file's provider never answers.
		const never = (() => new Promise(() => {})) as unknown as Answer;
		const { reading, file, named } = await opened([never, windows(FILE, 250)]);
		const { files, saved } = host();
		reading.saveFile(8, '2', files);
		reading.saveFile(8, '3', files);
		for (let turn = 0; turn < 50; turn++) await Promise.resolve();
		// Stopped while it waited, the second lets no third past the first.
		reading.stopSaving(8, '3');
		reading.saveFile(8, '3', files);
		for (let turn = 0; turn < 50; turn++) await Promise.resolve();
		expect(named('mail-attachment-open')).toHaveLength(1);
		reading.stopSaving(8, '2');
		await settled(() => file(1));
		expect(saved.map((each) => each.name)).toEqual(['Message.eml']);
	});

	it("keeps a file's save as the person reads on in the message", async () => {
		const { reading, file } = await opened([windows(FILE, 250)]);
		reading.saveFile(8, '2', host().files);
		await settled(file);
		await reading.read(8, true);
		expect(file().note).toBe('Saved');
	});

	it.each<[string, Answer, string]>([
		['a refusal of the engine', failed('PART_NOT_FOUND'), 'This file is no longer here'],
		[
			'a file over what Loam saves',
			windows(FILE, 60, { size: 64 * 1024 * 1024 + 1 }),
			"It is over 64 MB, the most Loam saves. Get it from your provider's own app",
		],
		[
			'a window out of its place',
			windows(FILE, 60, { bytesFrom: 3 }),
			"Mail couldn't do that: its engine did not give the whole file",
		],
		[
			'an empty window before the end',
			windows(FILE, 0),
			"Mail couldn't do that: its engine did not give the whole file",
		],
		[
			'an end before the end',
			windows(FILE, 60, { nextFrom: null }),
			"Mail couldn't do that: its engine did not give the whole file",
		],
		[
			'bytes that are not base64',
			windows(FILE, 60, { content: { bytes: '*' } }),
			"Mail couldn't do that",
		],
	])('saves nothing on %s, and says why', async (_, answer, why) => {
		const { reading, file } = await opened([answer]);
		const { files, saved } = host();
		reading.saveFile(8, '2', files);
		await settled(file);
		expect(saved).toEqual([]);
		expect(file()).toMatchObject({ note: `Not saved: ${why}`, failed: true });
	});

	it("says a refusal of Loam's in the person's words", async () => {
		const { reading, file } = await opened([windows(FILE, 250)]);
		const { files } = host(() => ({
			success: false,
			error: { code: 'FILE_SAVE_FAILED', message: 'No', suggestion: 'For the app alone' },
		}));
		reading.saveFile(8, '2', files);
		await settled(file);
		expect(file().note).toBe(
			'Not saved: It could not be written there. Choose another folder, or make room on the drive'
		);
	});
});
