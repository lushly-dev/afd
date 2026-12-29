/**
 * @fileoverview A refusal in the person's words (the app's amendment, section 8; M47). The app words each outcome from
 * its code and, for a defect or a code it does not know, the engine's or Loam's message. It never shows a refusal's
 * suggestion: the engine writes those for an agent or its terminal. A retryable outcome offers Retry; nothing that
 * sends is retried.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { DETACHED } from './mail-gate.js';

/** What the call was, so one code can be worded for it. */
export type Doing =
	| 'read'
	| 'save'
	| 'send'
	| 'unsubscribe'
	| 'approve'
	| 'change'
	| 'suggest'
	| 'undo'
	| 'dismiss'
	| 'decide';

/** What the view offers after the words. */
export type Offer =
	| 'none'
	| 'retry'
	| 'reread'
	| 'back'
	| 'waiting'
	| 'ask-again'
	| 'outbound'
	| 'reselect'
	| 'operation'
	| 'terminal'
	| 'copilot'
	| 'shorten'
	| 'replysets';

export interface Explained {
	code: string;
	text: string;
	offer: Offer;
	/** `info` for a view's own note that is no failure (nothing found, no inbox yet); a refusal has none. */
	tone?: 'info';
	/** When the answer it says arrived, for a notice dated by it (V9, F7k re-check 44). */
	at?: number;
}

const NOT_FOUND: Record<string, string> = {
	MESSAGE_NOT_FOUND: 'This message is no longer here',
	THREAD_NOT_FOUND: 'This thread is no longer here',
	MAILBOX_NOT_FOUND: 'This mailbox is no longer here',
	STORY_NOT_FOUND: 'This story is no longer here',
	OPERATION_NOT_FOUND: 'This change is no longer here',
	DRAFT_NOT_FOUND: 'This draft is no longer here',
	REPLYSET_NOT_FOUND: 'This reply set is no longer here',
	RECORD_NOT_FOUND: 'This record is no longer here',
	SENDER_NOT_FOUND: 'This sender is no longer here',
	ACCOUNT_NOT_FOUND: 'This account is no longer here',
	PART_NOT_FOUND: 'This file is no longer here',
};

const RETRY: Record<string, string> = {
	SCREENING_NOT_READY: 'Mail is still sorting new messages',
	NOT_HELD: 'The message is still being fetched',
	WORK_RUNNING: 'This is still running',
	PROVIDER_UNAVAILABLE: "Your mail provider can't be reached",
	PROVIDER_LIMIT: 'Your mail provider asked to wait',
};

const CHANGED = new Set([
	'PREVIEW_CHANGED',
	'MOUNT_PREVIEW_CHANGED',
	'DRAFT_CHANGED',
	'REPLYSET_CHANGED',
]);

/** Why a file was not saved (#6082), Loam's own refusals among them. The view says "Not saved" before each. */
const SAVE: Record<string, string> = {
	FILE_TOO_LARGE: "It is over 64 MB, the most Loam saves. Get it from your provider's own app",
	FILE_SAVE_BUSY: 'Loam is still asking where another file goes; answer that first',
	FILE_SAVE_FAILED:
		'It could not be written there. Choose another folder, or make room on the drive',
	NOT_HELD: 'Your mail provider did not give this file',
	MOUNT_TIMEOUT: 'Getting it from your mail provider took too long',
	FILE_SAVE_UNAVAILABLE: 'Loam could not do it. Reload Loam, then save it again',
};

/** "Not sent", "Not approved", "Not unsubscribed": nothing was done. */
function declined(doing: Doing): string {
	if (doing === 'send') return 'Not sent';
	if (doing === 'unsubscribe') return 'Not unsubscribed';
	if (doing === 'approve') return 'Not approved';
	if (doing === 'decide') return 'Nothing was decided';
	return 'Not done';
}

/** Why `mail-operation-undo` said `INVALID_INPUT`, read from `mail-operation-show` and the proposals list. */
export type UndoRefusal = 'undone' | 'stopped' | 'waiting';

/** What `explain` says of a code it has no words for: V9 says it only of a code Mail's engine gives (F7k, finding 286). */
export const COULD_NOT = "Mail couldn't do that";

/**
 * A failed result in the person's words, with what the view offers. `undo` says, for an `INVALID_INPUT` from
 * `mail-operation-undo`, what the view read about the operation.
 */
export function explain(
	result: Pick<CommandResult<unknown>, 'error'>,
	doing: Doing = 'read',
	undo?: UndoRefusal
): Explained {
	const code = result.error?.code ?? 'UNKNOWN';
	const message = (result.error?.message ?? '').trim();
	const withMessage = (text: string) => (message ? `${text}: ${message}` : text);
	const said = (text: string, offer: Offer): Explained => ({ code, text, offer });

	const save = doing === 'save' ? SAVE[code] : undefined;
	if (save) return said(save, 'none');
	if (code === 'CONFIRMATION_DECLINED') return said(declined(doing), 'none');
	if (code === 'CONFIRMATION_PENDING') {
		const details = result.error?.details as Record<string, unknown> | undefined;
		return details?.notification
			? said('Waiting for your answer in the inbox', 'waiting')
			: said('Answer it in Loam', 'reread');
	}
	if (code === 'CONFIRMATION_EXPIRED')
		return said('The question expired before you answered', 'ask-again');
	if (code === 'OVERLAY_MODAL_BUSY')
		return said('Loam is asking you something else; answer that first', 'ask-again');
	if (code === 'HUMAN_REQUIRED') return said('Sign in to Loam to confirm this', 'none');
	// Refused by the element's gate before it reached Loam: Mail was out of the page (#4338, review pass 11).
	if (code === DETACHED) return said(`${declined(doing)}: Mail was closed before it began`, 'none');
	if (CHANGED.has(code)) return said('This changed since you looked', 'reread');
	if (code === 'MOUNT_APPROVAL_UNAVAILABLE')
		return said("Loam can't show all of this to confirm it", 'shorten');
	if (code === 'MOUNT_UNREACHABLE')
		return doing === 'send' || doing === 'unsubscribe'
			? said('Whether it went is not known', 'outbound')
			: said("Mail's engine isn't answering", 'retry');
	if (code === 'CALL_NOT_GRANTED') return said("This Loam doesn't let Mail do that", 'none');
	if (code === 'POLICY_LIMIT')
		return doing === 'suggest'
			? said('Twenty suggestions are already waiting', 'waiting')
			: said('Five changes are already waiting for your approval', 'waiting');
	if (code === 'SELECTION_MISMATCH') return said(withMessage('These messages changed'), 'reselect');
	const retry = RETRY[code];
	if (retry) return said(retry, 'retry');
	if (code === 'PROPOSAL_NOT_OPEN')
		return said('This was already approved, dismissed or it expired', 'reread');
	if (code === 'INVALID_INPUT' && doing === 'undo' && undo) {
		if (undo === 'undone') return said('Already undone', 'none');
		if (undo === 'stopped') return said('Finish this first: it stopped part-way', 'operation');
		return said('An undo of this is waiting for your approval', 'waiting');
	}
	const gone = NOT_FOUND[code];
	if (gone) return said(gone, 'back');
	if (code === 'FORBIDDEN' && doing === 'dismiss')
		return said('Only the agent that proposed this, or you at the terminal, can remove it', 'none');
	if (code === 'SEND_OUTCOME_UNKNOWN')
		return said('Whether it went is not known. Check your sent mail', 'outbound');
	if (code === 'UNSUBSCRIBE_NOT_AVAILABLE')
		return said('Unsubscribe is not offered for this message', 'none');
	if (code === 'UNDO_NOT_POSSIBLE')
		return said('Your provider no longer has some of these messages', 'none');
	if (code === 'PREVIEW_TOO_LARGE') return said('This is too long to send as one', 'shorten');
	if (code === 'REPLYSET_INCOMPLETE') return said('Some replies have no text yet', 'copilot');
	if (code === 'RECIPIENT_CHANGED')
		return said("A reply is no longer addressed to its message's sender", 'none');
	if (code === 'SIGN_IN_REQUIRED')
		return said("Your provider refused this account's password", 'terminal');
	// A defect of the app (SELECTION_SPANS_ACCOUNTS, VALIDATION_ERROR, any other INVALID_INPUT), or a code this app
	// does not know: the engine's or Loam's own message, and Retry only when the result says it may help.
	const retryable = (result.error as { retryable?: boolean } | undefined)?.retryable === true;
	return said(withMessage(COULD_NOT), retryable ? 'retry' : 'none');
}
