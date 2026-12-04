/**
 * @fileoverview What Loam's confirmation shows whole (the app's amendment, 5.3; plugin 6, D175; step F7i). The shell
 * asks a held call only when its preview's data is at most 200 JSON values, containers counted, and 64 KiB of
 * canonical JSON (`PREVIEW_VALUES_MAX` and `PREVIEW_MAX_BYTES` in the kernel's `mounted-approvals.ts`); past either it
 * asks nothing (`MOUNT_APPROVAL_UNAVAILABLE`). A draft's preview, `mail-draft-show`, is 42 values and 2 for each
 * recipient, so 79 recipients fit and 80 do not, though the engine allows 100; a long body can pass 64 KiB with any
 * number. Both are pinned against the engine's real output by `engine/tests/f7i_draft_fits_the_shell.rs`. The view
 * measures each preview it reads as the kernel will, and refuses Send in words before any call for one past either.
 */

import type { Explained } from './errors.js';

/** The kernel's ceilings, as `mounted-approvals.ts` gives them. */
export const PREVIEW_VALUES_MAX = 200;
export const PREVIEW_MAX_BYTES = 64 * 1024;

/** `mail-draft-show`'s values whatever its recipients, and each recipient's (its address and its basis). */
export const DRAFT_HEAD_VALUES = 42;
export const RECIPIENT_VALUES = 2;
/** The most recipients a draft may have for Loam to show its send whole: (200 − 42) / 2. */
export const MOST_CONFIRMED_RECIPIENTS = Math.floor(
	(PREVIEW_VALUES_MAX - DRAFT_HEAD_VALUES) / RECIPIENT_VALUES
);

/** How many values `value` holds, containers counted, as the kernel's `valuesIn` walks it, stopping past `limit`. */
export function valuesIn(value: unknown, limit = PREVIEW_VALUES_MAX): number {
	let count = 0;
	const stack: unknown[] = [value];
	while (stack.length > 0 && count <= limit) {
		const item = stack.pop();
		count += 1;
		if (typeof item === 'object' && item !== null) stack.push(...Object.values(item));
	}
	return count;
}

/** The bytes of `value`'s canonical JSON, as UTF-8: key order changes no length, so `JSON.stringify` measures it. */
export function bytesOf(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value ?? null) ?? 'null').length;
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
 * Why Loam could not show a draft's send to confirm it, in the person's words with the way forward, or null when its
 * preview fits both ceilings.
 */
export function pastCeiling(data: unknown): Explained | null {
	if (valuesIn(data) > PREVIEW_VALUES_MAX) {
		const n = recipientsIn(data);
		const over = Math.max(1, n - MOST_CONFIRMED_RECIPIENTS);
		return {
			code: 'PAST_CEILING',
			text: `Loam can show a send to at most ${MOST_CONFIRMED_RECIPIENTS} recipients to confirm it, and this draft has ${n}. Remove ${over} ${over === 1 ? 'recipient' : 'recipients'}, or send it at the terminal`,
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
