/**
 * A frame build's output folder, written whole or not at all (#4766). The renderer's and the copilot's
 * `build-frame.mjs` each used to empty their folder, write into it and read their own files back for the
 * module record; a second build in the same checkout that started meanwhile emptied it under the first, which then
 * failed on a missing `bootstrap.js`. Each build now writes into a folder of its own beside the output and swaps it
 * in when complete, so two builds never touch each other's files and the last one to finish wins.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * What a rename reports when another build's swap got between our two renames (`ENOTEMPTY` or `EEXIST`, and `EPERM`
 * on Windows), or, on Windows, when a scanner briefly holds a file in the folder (`EPERM`, `EACCES`, `EBUSY`).
 */
const TAKEN = new Set(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY']);
const ATTEMPTS = 20;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `write(dir)` on an empty staging folder beside `out` (hidden, so no host that copies `out` picks it up), then
 * swaps it in: the current `out` is renamed aside whole, never emptied in place, so a build that swapped in a moment
 * earlier loses no file to a half-finished removal. A failed `write` leaves `out` as it was and removes the staging
 * folder.
 */
export async function buildInto(out, write) {
	const staging = join(dirname(out), `.${basename(out)}-${process.pid}-${randomUUID()}`);
	await mkdir(staging, { recursive: true });
	try {
		await write(staging);
		for (let attempt = 1; ; attempt++) {
			const old = `${staging}-old-${attempt}`;
			try {
				await rename(out, old).catch((error) => {
					if (error?.code !== 'ENOENT') throw error;
				});
				await rename(staging, out);
				return;
			} catch (error) {
				if (!TAKEN.has(error?.code) || attempt >= ATTEMPTS) throw error;
				await pause(attempt * 10);
			} finally {
				// Best effort: the swap's outcome stands whether or not the folder it moved aside goes.
				await rm(old, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
					() => {}
				);
			}
		}
	} finally {
		await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(
			() => {}
		);
	}
}
