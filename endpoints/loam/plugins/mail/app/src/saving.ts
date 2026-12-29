/**
 * @fileoverview A message's file, read whole for the person to save (#6082; the app's amendment, 3.2). The engine gives
 * a file's bytes a window at a time (`mail-attachment-open`), fetching the file from the provider first when it holds
 * the message in parts. Its name and type are a stranger's words: Loam makes the name a plain file name, and the
 * type is only shown.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { COULD_NOT, type Explained, explain } from './errors.js';
import type { MailClient } from './reply.js';

/** The most bytes Loam saves for an app (`SaveFileV1`), so no more is read. */
export const FILE_MOST = 64 * 1024 * 1024;

/** `mail-attachment-open`'s result, the fields the app reads. */
export interface FileWindow {
	size?: number;
	typeDiffers?: boolean;
	bytesFrom?: number;
	nextFrom?: number | null;
	content?: { trust?: string; bytes?: string };
}

/** A read that did not finish: why, or nothing when the person stopped it. */
export class NotRead extends Error {
	constructor(readonly why: Explained | null) {
		super(why?.text ?? 'Stopped');
	}
}

const refusal = (error: { code: string; message: string }): NotRead =>
	new NotRead(explain({ error } as CommandResult<unknown>, 'save'));

/**
 * The file at `place` of `message`, whole. After each window, `told` has it and how many of the file's bytes are read.
 * `going` says whether the file is still wanted.
 */
export async function readFile(
	client: MailClient,
	message: number,
	place: string,
	going: () => boolean,
	told: (window: FileWindow, read: number) => void
): Promise<Uint8Array> {
	let file: Uint8Array | undefined;
	let from = 0;
	for (;;) {
		if (!going()) throw new NotRead(null);
		const answer = await client.call<FileWindow>('mail-attachment-open', { message, place, from });
		if (!going()) throw new NotRead(null);
		if (!answer.success || !answer.data) throw new NotRead(explain(answer, 'save'));
		const window = answer.data;
		const size = window.size ?? -1;
		if (size > FILE_MOST) throw refusal({ code: 'FILE_TOO_LARGE', message: '' });
		const bytes = atob(window.content?.bytes ?? '');
		const next = from + bytes.length;
		file ??= new Uint8Array(Math.max(size, 0));
		// A window out of its place would save a damaged file that looks whole.
		if (
			file.length !== size ||
			window.bytesFrom !== from ||
			next > size ||
			(window.nextFrom ?? size) !== next ||
			(next === from && next !== size)
		)
			throw refusal({ code: 'UNKNOWN', message: 'its engine did not give the whole file' });
		for (let at = 0; at < bytes.length; at++) file[from + at] = bytes.charCodeAt(at);
		told(window, next);
		if (next === size) return file;
		from = next;
	}
}

/** Why a save failed that this module did not end itself. */
export const failedSave = (cause: unknown): Explained | null =>
	cause instanceof NotRead ? cause.why : { code: 'UNKNOWN', text: COULD_NOT, offer: 'none' };
