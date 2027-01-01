/**
 * @fileoverview The web page's half of a native app's `context.files.save` (D275), in a chunk of its own that loads with
 * the first file a person saves. On the desktop the Rust host asks the person where (`file_save`); in a browser it is a
 * download. The name reaches the host as it came: the host makes it a plain file name, as a browser does.
 */

import type { CommandResult } from '@lushly-dev/afd-core';
import type { KernelPorts } from '@lushly-dev/loam-kernel';
import { type DesktopInvoke, FILE_MAX_BYTES } from './desktop-ipc.js';

type SaveFile = NonNullable<KernelPorts['saveFile']>;

export { FILE_MAX_BYTES };

const REFUSALS: Readonly<Record<string, readonly [message: string, suggestion: string]>> = {
	FILE_SAVE_NOT_ASKED: [
		'No click of the person asked for this file',
		"Call `files.save` as the person's click is handled, before anything is awaited",
	],
	FILE_TOO_LARGE: [
		`The file is over ${FILE_MAX_BYTES / (1024 * 1024)} MiB, the most Loam saves for an app`,
		'Give the person another way to the file, such as the place it came from',
	],
	FILE_SAVE_BUSY: [
		'The person is still being asked where another file goes',
		'Ask again once they have answered',
	],
	FILE_SAVE_FAILED: [
		'The file could not be written',
		'Ask the person to choose another folder, and check that the drive has room',
	],
	// The desktop refused the call itself, or could not be reached: another folder would not help.
	FILE_SAVE_UNAVAILABLE: [
		'Loam could not hand the file to what saves it',
		'Ask the person to reload Loam, then save the file again',
	],
};

function refused(code: string): CommandResult<{ saved: boolean }> {
	const known = Object.hasOwn(REFUSALS, code) ? code : 'FILE_SAVE_UNAVAILABLE';
	const [message, suggestion] = REFUSALS[known] as readonly [string, string];
	return { success: false, error: { code: known, message, suggestion } };
}

/** A name as a header takes it. A stranger may have written it, so a very long one keeps its start and its ending. */
function headerName(name: string): string {
	const short = name.length > 600 ? `${name.slice(0, 500)}${name.slice(-100)}` : name;
	return encodeURIComponent(short.toWellFormed());
}

/** A browser's download. Its type is plain bytes, so nothing is shown in Loam's own page in place of being saved. */
export function download(document: Document, name: string, bytes: Uint8Array | Blob): void {
	const url = URL.createObjectURL(
		new Blob([bytes as BlobPart], { type: 'application/octet-stream' })
	);
	const link = document.createElement('a');
	link.href = url;
	link.download = name;
	try {
		link.click();
	} finally {
		setTimeout(() => URL.revokeObjectURL(url), 60_000);
	}
}

/**
 * Gives the person `file`. `clicked`, whether a click of theirs was being handled as the app asked. `invoke`, the
 * desktop's; null in a browser.
 */
export async function saveFile(
	file: Parameters<SaveFile>[0],
	clicked: boolean,
	invoke: DesktopInvoke | null,
	document: Document
): Promise<CommandResult<{ saved: boolean }>> {
	if (!clicked) return refused('FILE_SAVE_NOT_ASKED');
	const name = String(file.name);
	const bytes = await file.read();
	if (invoke) return saveOnDesktop(invoke, name, bytes);
	if (bytes.byteLength > FILE_MAX_BYTES) return refused('FILE_TOO_LARGE');
	download(document, name, bytes);
	return { success: true, data: { saved: true } };
}

/** Native apps reach this after their click check. Mounted pages reach it only through the kernel's D277 checks. */
export async function saveOnDesktop(
	invoke: DesktopInvoke,
	name: string,
	bytes: Uint8Array,
	instance?: string
): Promise<CommandResult<{ saved: boolean }>> {
	if (bytes.byteLength > FILE_MAX_BYTES) return refused('FILE_TOO_LARGE');
	try {
		const saved = await invoke('file_save', bytes as unknown as Record<string, unknown>, {
			headers: {
				'Loam-File-Name': headerName(name),
				...(instance && { 'Loam-File-App': instance }),
			},
		});
		return typeof saved === 'boolean'
			? { success: true, data: { saved } }
			: refused('FILE_SAVE_UNAVAILABLE');
	} catch (cause) {
		return refused(typeof cause === 'string' ? cause : 'FILE_SAVE_UNAVAILABLE');
	}
}
