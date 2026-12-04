/**
 * @fileoverview The one value the app keeps across sessions (the app's amendment, M46 and section 7): the stories'
 * cursor of `mail-story-changes`, so V5 can say what changed since the person last looked. Loam gives a native surface
 * no store (N5), so until it does the cursor lives in the browser's `localStorage`, under one key named for the
 * instance, as a per-viewer convenience. It is opaque engine data, the stories' epoch and a change's number, and holds
 * no content and no token (A-T3). Every read and write is wrapped: storage that throws, is missing or holds anything
 * but a cursor reads as none, which resets "since you last looked" to now without an error (A-T10). This file is the
 * only one in the app that touches browser storage; `test/token.test.ts` holds it to that.
 */

/** The key, named for the mounted instance `mail` whose stories the cursor reads, under the app's own id. */
export const STORIES_CURSOR_KEY = 'mailapp:mail:stories-cursor';

/** A cursor as `mail-story-changes` writes it: `<epoch>.<change>`. */
const CURSOR = /^\d{1,20}\.\d{1,20}$/;

export const isCursor = (value: unknown): value is string =>
	typeof value === 'string' && CURSOR.test(value);

/** Where the stories' cursor is kept: read gives null for none, and neither ever throws. */
export interface CursorStore {
	read(): string | null;
	write(cursor: string): void;
}

/** The part of the Web Storage API the cursor uses. */
export interface CursorStorage {
	getItem(key: string): string | null;
	setItem(key: string, value: string): void;
}

/**
 * The cursor kept in `localStorage`, or in `storage` when a test gives one. Reaching the storage is inside the wrap
 * too, since a browser that blocks site data throws on the property itself.
 */
export function storedCursor(storage?: () => CursorStorage | undefined): CursorStore {
	const reach = storage ?? (() => globalThis.localStorage as CursorStorage | undefined);
	return {
		read() {
			try {
				const value = reach()?.getItem(STORIES_CURSOR_KEY) ?? null;
				return isCursor(value) ? value : null;
			} catch {
				return null;
			}
		},
		write(cursor) {
			if (!isCursor(cursor)) return;
			try {
				reach()?.setItem(STORIES_CURSOR_KEY, cursor);
			} catch {
				// Not kept: the next session starts from its own now.
			}
		},
	};
}
