/** The picker supplies only a File. The engine checks space before the first slice is read. */
import type { CommandResult } from '@lushly-dev/loam-sdk';
import type { DraftData } from './drafts.js';
import type { MailClient } from './reply.js';

export const REMOVAL_CONFLICT =
	'The draft changed elsewhere. Saving or sending will replace that change with what you see here';

export interface DraftFile {
	name: string;
	size: number;
	type: string;
	typeDiffers: boolean;
	sha256: string;
}

// The kernel admits 256 KiB of JSON. Leave room around 240 KiB of base64.
const WINDOW = 180 * 1024;

export async function changeFile(
	client: MailClient,
	draft: number,
	revision: number,
	choice: File | string,
	current: () => boolean
): Promise<CommandResult<DraftData>> {
	if (typeof choice === 'string')
		return client.call<DraftData>('mail-draft-file-remove', { draft, revision, file: choice });
	const { name, type, size } = choice;
	const add = (from: number, bytes: string) =>
		client.call<DraftData & { resume?: { from: number; sha256: string } }>('mail-draft-file-add', {
			draft,
			revision,
			name,
			type,
			size,
			from,
			bytes,
		});
	let result = await add(0, '');
	const resume = result.data?.resume;
	if (result.success && resume && current()) {
		try {
			const prefix = await choice.slice(0, resume.from).arrayBuffer();
			const digest = await crypto.subtle.digest('SHA-256', prefix);
			const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join(
				''
			);
			if (hex !== resume.sha256)
				return {
					success: false,
					error: {
						code: 'FILE_CHANGED',
						message: 'The file changed after an interrupted upload. Rename it and choose it again.',
					},
				};
		} catch {
			return {
				success: false,
				error: {
					code: 'FILE_READ_FAILED',
					message: 'Mail could not check the unfinished file. Rename it and choose it again.',
				},
			};
		}
	}
	for (let from = resume?.from ?? 0; result.success && from < size; from += WINDOW) {
		if (!current())
			return {
				success: false,
				error: {
					code: 'INTERRUPTED',
					message: 'Attachment interrupted. Open the draft and try again.',
				},
			};
		let buffer: ArrayBuffer;
		try {
			buffer = await choice.slice(from, from + WINDOW).arrayBuffer();
		} catch {
			return {
				success: false,
				error: {
					code: 'FILE_READ_FAILED',
					message: 'Mail could not read that file. Choose it again.',
				},
			};
		}
		if (!current() || buffer.byteLength !== Math.min(size - from, WINDOW))
			return {
				success: false,
				error: {
					code: 'INTERRUPTED',
					message: 'Attachment interrupted. Open the draft and try again.',
				},
			};
		let binary = '';
		for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
		result = await add(from, btoa(binary));
	}
	return result;
}
