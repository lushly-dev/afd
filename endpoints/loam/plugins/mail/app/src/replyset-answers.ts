/**
 * @fileoverview How V9 takes Mail's answers to its own changes (step F7k), apart from the view: a Save's or a Cancel's
 * (`mail-replyset-update`) and a preview's (`mail-replyset-part-preview`), each worked out from the answer alone, so
 * the view only applies what it says. Each is checked against the request it answers (`replyset-checks.ts`): one that
 * fails its check is a lost answer, which clears no draft, moves no base and lifts no fence (the contract, 8).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { partPastCeiling, shortenOne } from './ceiling.js';
import type { Explained } from './errors.js';
import { previewIn, type UpdateAsked, updatedIn } from './replyset-checks.js';
import type { PartPreview, ReplySetData } from './replyset-data.js';
import {
	answerLost,
	type Clock,
	explainSet,
	previewRefusal,
	REPLACED_PREVIEW,
	unknownWrite,
	unusablePreview,
} from './replyset-outcome.js';
import type { Dating } from './replyset-reads.js';

/** The earlier attempt a refusal for one of unknown outcome names, if it names one. */
export const attemptOf = (result: { error?: { details?: unknown } }): number | null => {
	const outbound = (result.error?.details as { outbound?: unknown } | undefined)?.outbound;
	return typeof outbound === 'number' ? outbound : null;
};

/**
 * When the set now under the id was made, as a refusal with `code` names it (`details.createdAt`), when that is another
 * copy than the one asked on (`createdAt`), as after Mail's database was replaced; null otherwise (#4453).
 */
export function madeAnew(
	result: CommandResult<unknown>,
	code: string,
	createdAt: unknown
): number | null {
	if (result.success || result.error?.code !== code || typeof createdAt !== 'number') return null;
	const now = (result.error?.details as { createdAt?: unknown } | undefined)?.createdAt;
	return typeof now === 'number' && now !== createdAt ? now : null;
}

/** What a Save's or a Cancel's answer says (the contract, 6). */
export interface UpdateAnswer {
	/** Its refusal, in the person's words. */
	said: Explained;
	/** The set it carries, or null when it failed or carries none that passes its check (finding 223). */
	set: ReplySetData | null;
	/**
	 * No answer V9 can use: its connection lost or its deadline passed after it was sent, or a success without the set
	 * asked for at the revision after the one asked at (findings 211, 218, 219 and 223).
	 */
	lost: boolean;
	/** Refused as changed elsewhere since it was typed on. */
	conflict: boolean;
	/**
	 * Refused because another set now has the id, made at another time than the one asked on (`details.createdAt`), as
	 * after Mail's database was replaced: its revision may not have moved (#4453).
	 */
	replaced: boolean;
	/** With `replaced`, when the set now under the id was made (`details.createdAt`); null otherwise. */
	made: number | null;
	/**
	 * A lost answer that came with a code that does not prove nothing was written: what who gave it said at its time, and
	 * that its outcome is not known (F7k re-check 45, finding 298). Null for any other answer.
	 */
	unknown: Explained | null;
}

/** What a Save or a Cancel of unknown outcome says to do next (finding 298). */
const AFTER_SAVE = 'Whether this was saved is not known. Saving again reports a conflict if it was';
const AFTER_CANCEL = 'Check again to see the set';

/** A Save's or a Cancel's (`cancel`) answer to `asked`, which arrived at `at`, worked out. */
export function updateAnswer(
	updated: CommandResult<unknown>,
	asked: UpdateAsked,
	at = 0,
	clock: Clock = String,
	cancel = false
): UpdateAnswer {
	const said = explainSet(updated, 'change');
	const set = updatedIn(updated, asked);
	const lost = answerLost(updated) || (updated.success && !set);
	const conflict = !updated.success && said.code === 'REPLYSET_CHANGED';
	const made = madeAnew(updated, 'REPLYSET_CHANGED', asked.createdAt);
	const replaced = conflict && made !== null;
	// Lost: no usable answer from Mail (303), or any other failure not proven unwritten, said as such, its outcome not
	// known, never "Not done" (findings 298 and 303).
	return {
		said,
		set,
		lost,
		conflict,
		replaced,
		made: replaced ? made : null,
		unknown: lost ? unknownWrite(updated, at, clock, cancel ? AFTER_CANCEL : AFTER_SAVE) : null,
	};
}

/**
 * A preview's answer: the preview to show, the revision it was read at and the ceiling it meets, or its refusal, with
 * the earlier attempt of unknown outcome it names (finding 114).
 */
export type PreviewAnswer =
	| { preview: PartPreview; revision: number; ceiling: Explained | null; at: number }
	| { preview: null; ceiling: Explained; attempt: number | null };

/**
 * A preview's answer to `asked`, worked out. A success that fails its check, of another set or revision or naming
 * other replies, is no preview: said as an answer V9 cannot use, so Send stays off and the set is read again (225). A
 * refusal naming another copy (`replaced`) says another set has the id, as a send's does (#4453, finding 56).
 */
export function previewAnswer(
	read: CommandResult<PartPreview>,
	asked: { replyset: number; revision: number; replies: readonly number[] },
	dating: Dating,
	replaced = false
): PreviewAnswer {
	const { replies } = asked;
	if (!read.success || !read.data) {
		// A success with nothing in it is an answer V9 cannot use, whatever code it carries (findings 225, 309 and 313).
		const ceiling: Explained = read.success
			? unusablePreview(dating, dating.now())
			: read.error?.code === 'PREVIEW_TOO_LARGE' && replies.length === 1
				? dating.said(read, {
						code: 'PREVIEW_TOO_LARGE',
						text: shortenOne(replies[0]),
						offer: 'shorten',
					})
				: replaced
					? dating.said(read, { ...explainSet(read, 'send'), text: REPLACED_PREVIEW })
					: previewRefusal(read, dating);
		const attempt =
			!read.success && read.error?.code === 'SEND_OUTCOME_UNKNOWN' ? attemptOf(read) : null;
		return { preview: null, ceiling, attempt };
	}
	const preview = previewIn(read.data, asked);
	const at = dating.now();
	if (!preview) return { preview: null, ceiling: unusablePreview(dating, at), attempt: null };
	return { preview, revision: preview.replyset.revision, ceiling: partPastCeiling(preview), at };
}
