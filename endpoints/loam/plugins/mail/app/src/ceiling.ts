/**
 * @fileoverview What Loam's confirmation shows whole (the app's amendment, 5.3; plugin 6, D175; step F7i). The shell
 * asks a held call only when its preview's data is at most 200 JSON values, containers counted, and 64 KiB of
 * canonical JSON (`PREVIEW_VALUES_MAX` and `PREVIEW_MAX_BYTES` in the kernel's `mounted-approvals.ts`); past either it
 * asks nothing (`MOUNT_APPROVAL_UNAVAILABLE`). A draft's preview, `mail-draft-show`, is 42 values and 2 for each
 * recipient, plus a list and 6 per file when attached. Without files 79 recipients fit and 80 do not, though the engine allows 100; a long body can pass 64 KiB with any
 * number. Both are pinned against the engine's real output by `engine/tests/f7i_draft_fits_the_shell.rs`. The view
 * measures each preview it reads as the kernel will, and refuses Send in words before any call for one past either.
 * F7k measures a reply set's part send the same way: `mail-replyset-part-preview` is 11 values, 12 for each reply it
 * names and one for each recipient already sent to, so 15 named replies fit with none sent and 16 do not (E2, Q4 (b)).
 */

import { measurePreview, PREVIEW_LIMITS_V1 } from '@lushly-dev/loam-sdk';
import type { Explained } from './errors.js';

/** The kernel's ceilings, from `@lushly-dev/loam-sdk` (D175; Mail step F9, BR7). */
export const PREVIEW_VALUES_MAX = PREVIEW_LIMITS_V1.maxValues;
export const PREVIEW_MAX_BYTES = PREVIEW_LIMITS_V1.maxBytes;

/** `mail-draft-show`'s values whatever its recipients, and each recipient's (its address and its basis). */
export const DRAFT_HEAD_VALUES = 42;
export const RECIPIENT_VALUES = 2;
/** The most recipients a draft may have for Loam to show its send whole: (200 − 42) / 2. */
export const MOST_CONFIRMED_RECIPIENTS = Math.floor(
	(PREVIEW_VALUES_MAX - DRAFT_HEAD_VALUES) / RECIPIENT_VALUES
);

/** How many values `value` holds, containers counted, using the SDK's `measurePreview` (BR7). */
export function valuesIn(value: unknown, limit: number = PREVIEW_VALUES_MAX): number {
	return measurePreview(value, { maxValues: limit, maxBytes: PREVIEW_MAX_BYTES }).values;
}

/** The bytes of `value`'s canonical JSON, as UTF-8, using the SDK's `measurePreview` (BR7). */
export function bytesOf(value: unknown): number {
	return measurePreview(value, { maxValues: 0, maxBytes: PREVIEW_MAX_BYTES }).bytes;
}

/** How many recipients a draft's preview names, from its `content`. */
function recipientsIn(data: unknown): number {
	const content = (data as { content?: Record<string, unknown> } | null)?.content ?? {};
	return ['to', 'cc', 'bcc'].reduce((sum, key) => {
		const list = content[key];
		return sum + (Array.isArray(list) ? list.length : 0);
	}, 0);
}

/**
 * `mail-replyset-part-preview`'s values whatever it names (its head, `HEAD_VALUES` in the engine's
 * `replysets_preview.rs`), each reply it names (`PART_REPLY_VALUES`: the reply's 11 and its id) and each recipient
 * already sent to, one in `alreadySent` (the app's amendment, E2 and 5.3; step F7k).
 */
export const PART_HEAD_VALUES = 11;
export const PART_REPLY_VALUES = 12;
export const SENT_RECIPIENT_VALUES = 1;

/** The most replies one part send may name for Loam to show it whole, with `alreadySent` replies of the set sent. */
export function mostNamedReplies(alreadySent: number): number {
	return Math.max(
		0,
		Math.floor(
			(PREVIEW_VALUES_MAX - PART_HEAD_VALUES - alreadySent * SENT_RECIPIENT_VALUES) /
				PART_REPLY_VALUES
		)
	);
}

/** With none sent: (200 − 11) / 12, so 15 fit and 16 do not (203 values). */
export const MOST_NAMED_REPLIES = mostNamedReplies(0);

/** The named replies, the first's id, and the recipients already sent of a part preview, from its `replyset`. */
function partOf(data: unknown): { named: number; first: unknown; sent: number } {
	const set = (data as { replyset?: { replies?: unknown; content?: { alreadySent?: unknown } } })
		?.replyset;
	const replies = Array.isArray(set?.replies) ? (set.replies as Array<{ reply?: unknown }>) : [];
	return {
		named: replies.length,
		first: replies[0]?.reply,
		sent: Array.isArray(set?.content?.alreadySent) ? set.content.alreadySent.length : 0,
	};
}

/** The way forward for one reply too long for Loam to show whole: fewer cannot help, so shorten it (F7k). */
export const shortenOne = (reply: unknown, size = ''): string =>
	`${typeof reply === 'number' ? `Reply ${reply}` : 'This reply'} is too long for Loam to show whole to confirm it${size}. Shorten it or your shared text, then check again`;

/**
 * Why Loam could not show a part send of a reply set to confirm it, in the person's words with Q4 (b)'s way forward,
 * send fewer at a time, or null when its preview fits both ceilings.
 */
export function partPastCeiling(data: unknown): Explained | null {
	const { named, first, sent } = partOf(data);
	if (valuesIn(data) > PREVIEW_VALUES_MAX) {
		const most = mostNamedReplies(sent);
		// No count of replies already sent: the warning may outlive a fresh read of the set, so it says the limit alone
		// (F7k re-check 35, finding 235).
		return {
			code: 'PAST_CEILING',
			text: `Loam can show at most ${most} ${most === 1 ? 'reply' : 'replies'} of this set at once to confirm them, and you chose ${named}. Send fewer at a time: choose at most ${most}, then send the rest after`,
			offer: 'shorten',
		};
	}
	const bytes = bytesOf(data);
	if (bytes > PREVIEW_MAX_BYTES && named === 1)
		return {
			code: 'PAST_CEILING',
			text: shortenOne(first, ` (${Math.ceil(bytes / 1024)} KB, of at most 64 KB)`),
			offer: 'shorten',
		};
	if (bytes > PREVIEW_MAX_BYTES)
		return {
			code: 'PAST_CEILING',
			text: `These replies are too long for Loam to show whole to confirm them (${Math.ceil(bytes / 1024)} KB, of at most 64 KB). Send fewer at a time, then send the rest after`,
			offer: 'shorten',
		};
	return null;
}

/**
 * Why Loam could not show a draft's send to confirm it, in the person's words with the way forward, or null when its
 * preview fits both ceilings.
 */
export function pastCeiling(data: unknown): Explained | null {
	if (valuesIn(data) > PREVIEW_VALUES_MAX) {
		const n = recipientsIn(data);
		const files = (data as { content?: { files?: unknown[] } })?.content?.files;
		const fileValues = files?.length ? 1 + 6 * files.length : 0;
		const most = Math.max(
			0,
			Math.floor((PREVIEW_VALUES_MAX - DRAFT_HEAD_VALUES - fileValues) / RECIPIENT_VALUES)
		);
		const over = Math.max(1, n - most);
		return {
			code: 'PAST_CEILING',
			text: `Loam can show a send to at most ${most} recipients to confirm it, and this draft has ${n}. Remove ${over} ${over === 1 ? 'recipient' : 'recipients'}${fileValues ? ', remove a file' : ''}, or send it at the terminal`,
			offer: 'shorten',
		};
	}
	const bytes = bytesOf(data);
	if (bytes > PREVIEW_MAX_BYTES)
		return {
			code: 'PAST_CEILING',
			text: `This draft is too long for Loam to show whole to confirm it (${Math.ceil(bytes / 1024)} KB, of at most 64 KB). Shorten its text, or send it at the terminal`,
			offer: 'shorten',
		};
	return null;
}
