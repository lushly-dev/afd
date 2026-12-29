/**
 * A-T8, errors (the app's amendment, section 8; M47): each code gives its words and its action, the fallback
 * included, and no engine suggestion is ever shown.
 */

import { describe, expect, it } from 'vitest';
import { type Doing, explain, type Offer, type UndoRefusal } from '../src/errors.js';

const SUGGESTION = 'Run mail-draft-send at a terminal';

const refused = (code: string, extra: Record<string, unknown> = {}) => ({
	error: { code, message: 'The engine said so', suggestion: SUGGESTION, ...extra },
});

/** Section 8's table: the code, what was being done, and the words and action the person gets. */
const TABLE: Array<[string, Doing, string, Offer, Record<string, unknown>?, UndoRefusal?]> = [
	[
		'FILE_TOO_LARGE',
		'save',
		"It is over 64 MB, the most Loam saves. Get it from your provider's own app",
		'none',
	],
	[
		'FILE_SAVE_BUSY',
		'save',
		'Loam is still asking where another file goes; answer that first',
		'none',
	],
	[
		'FILE_SAVE_UNAVAILABLE',
		'save',
		'Loam could not do it. Reload Loam, then save it again',
		'none',
	],
	[
		'FILE_SAVE_FAILED',
		'save',
		'It could not be written there. Choose another folder, or make room on the drive',
		'none',
	],
	['NOT_HELD', 'save', 'Your mail provider did not give this file', 'none'],
	['MOUNT_TIMEOUT', 'save', 'Getting it from your mail provider took too long', 'none'],
	['PART_NOT_FOUND', 'save', 'This file is no longer here', 'back'],
	['CONFIRMATION_DECLINED', 'send', 'Not sent', 'none'],
	['CONFIRMATION_DECLINED', 'approve', 'Not approved', 'none'],
	['CONFIRMATION_DECLINED', 'unsubscribe', 'Not unsubscribed', 'none'],
	[
		'CONFIRMATION_PENDING',
		'send',
		'Waiting for your answer in the inbox',
		'waiting',
		{ details: { notification: 'n1' } },
	],
	['CONFIRMATION_PENDING', 'send', 'Answer it in Loam', 'reread', { details: { overlay: 'o1' } }],
	['CONFIRMATION_PENDING', 'approve', 'Answer it in Loam', 'reread'],
	['CONFIRMATION_EXPIRED', 'send', 'The question expired before you answered', 'ask-again'],
	[
		'OVERLAY_MODAL_BUSY',
		'send',
		'Loam is asking you something else; answer that first',
		'ask-again',
	],
	['HUMAN_REQUIRED', 'send', 'Sign in to Loam to confirm this', 'none'],
	['PREVIEW_CHANGED', 'send', 'This changed since you looked', 'reread'],
	['MOUNT_PREVIEW_CHANGED', 'approve', 'This changed since you looked', 'reread'],
	['DRAFT_CHANGED', 'send', 'This changed since you looked', 'reread'],
	['REPLYSET_CHANGED', 'send', 'This changed since you looked', 'reread'],
	['MOUNT_APPROVAL_UNAVAILABLE', 'send', "Loam can't show all of this to confirm it", 'shorten'],
	['MOUNT_UNREACHABLE', 'send', 'Whether it went is not known', 'outbound'],
	['MOUNT_UNREACHABLE', 'unsubscribe', 'Whether it went is not known', 'outbound'],
	['MOUNT_UNREACHABLE', 'read', "Mail's engine isn't answering", 'retry'],
	['CALL_NOT_GRANTED', 'read', "This Loam doesn't let Mail do that", 'none'],
	['POLICY_LIMIT', 'change', 'Five changes are already waiting for your approval', 'waiting'],
	['POLICY_LIMIT', 'suggest', 'Twenty suggestions are already waiting', 'waiting'],
	['SELECTION_MISMATCH', 'change', 'These messages changed: The engine said so', 'reselect'],
	['SCREENING_NOT_READY', 'read', 'Mail is still sorting new messages', 'retry'],
	['NOT_HELD', 'read', 'The message is still being fetched', 'retry'],
	['WORK_RUNNING', 'change', 'This is still running', 'retry'],
	['PROVIDER_UNAVAILABLE', 'read', "Your mail provider can't be reached", 'retry'],
	['PROVIDER_LIMIT', 'read', 'Your mail provider asked to wait', 'retry'],
	['PROPOSAL_NOT_OPEN', 'approve', 'This was already approved, dismissed or it expired', 'reread'],
	['INVALID_INPUT', 'undo', 'Already undone', 'none', {}, 'undone'],
	['INVALID_INPUT', 'undo', 'Finish this first: it stopped part-way', 'operation', {}, 'stopped'],
	[
		'INVALID_INPUT',
		'undo',
		'An undo of this is waiting for your approval',
		'waiting',
		{},
		'waiting',
	],
	['MESSAGE_NOT_FOUND', 'read', 'This message is no longer here', 'back'],
	['THREAD_NOT_FOUND', 'read', 'This thread is no longer here', 'back'],
	['MAILBOX_NOT_FOUND', 'read', 'This mailbox is no longer here', 'back'],
	['STORY_NOT_FOUND', 'read', 'This story is no longer here', 'back'],
	['OPERATION_NOT_FOUND', 'read', 'This change is no longer here', 'back'],
	['DRAFT_NOT_FOUND', 'read', 'This draft is no longer here', 'back'],
	['REPLYSET_NOT_FOUND', 'read', 'This reply set is no longer here', 'back'],
	['RECORD_NOT_FOUND', 'dismiss', 'This record is no longer here', 'back'],
	['SENDER_NOT_FOUND', 'read', 'This sender is no longer here', 'back'],
	['ACCOUNT_NOT_FOUND', 'read', 'This account is no longer here', 'back'],
	[
		'FORBIDDEN',
		'dismiss',
		'Only the agent that proposed this, or you at the terminal, can remove it',
		'none',
	],
	[
		'SEND_OUTCOME_UNKNOWN',
		'send',
		'Whether it went is not known. Check your sent mail',
		'outbound',
	],
	[
		'UNSUBSCRIBE_NOT_AVAILABLE',
		'unsubscribe',
		'Unsubscribe is not offered for this message',
		'none',
	],
	['UNDO_NOT_POSSIBLE', 'undo', 'Your provider no longer has some of these messages', 'none'],
	['PREVIEW_TOO_LARGE', 'send', 'This is too long to send as one', 'shorten'],
	['REPLYSET_INCOMPLETE', 'send', 'Some replies have no text yet', 'copilot'],
	['RECIPIENT_CHANGED', 'send', "A reply is no longer addressed to its message's sender", 'none'],
	['SIGN_IN_REQUIRED', 'read', "Your provider refused this account's password", 'terminal'],
	// A defect of the app: the engine's message, and nothing more.
	['SELECTION_SPANS_ACCOUNTS', 'change', "Mail couldn't do that: The engine said so", 'none'],
	['VALIDATION_ERROR', 'read', "Mail couldn't do that: The engine said so", 'none'],
	['INVALID_INPUT', 'read', "Mail couldn't do that: The engine said so", 'none'],
	// The fallback: Retry only when the result says so.
	['SOMETHING_NEW', 'read', "Mail couldn't do that: The engine said so", 'none'],
	[
		'SOMETHING_NEW',
		'read',
		"Mail couldn't do that: The engine said so",
		'retry',
		{ retryable: true },
	],
];

describe('A-T8: errors as the person sees them', () => {
	it.each(TABLE)('%s while %s: "%s", offering %s', (code, doing, text, offer, extra, undo) => {
		const explained = explain(refused(code, extra), doing, undo);
		expect(explained).toEqual({ code, text, offer });
		expect(explained.text).not.toContain(SUGGESTION);
	});

	it('covers every code of section 8', () => {
		const section8 = [
			'CONFIRMATION_DECLINED',
			'CONFIRMATION_PENDING',
			'CONFIRMATION_EXPIRED',
			'OVERLAY_MODAL_BUSY',
			'HUMAN_REQUIRED',
			'PREVIEW_CHANGED',
			'MOUNT_PREVIEW_CHANGED',
			'DRAFT_CHANGED',
			'REPLYSET_CHANGED',
			'MOUNT_APPROVAL_UNAVAILABLE',
			'MOUNT_UNREACHABLE',
			'CALL_NOT_GRANTED',
			'POLICY_LIMIT',
			'SELECTION_MISMATCH',
			'SCREENING_NOT_READY',
			'NOT_HELD',
			'WORK_RUNNING',
			'PROVIDER_UNAVAILABLE',
			'PROVIDER_LIMIT',
			'PROPOSAL_NOT_OPEN',
			'INVALID_INPUT',
			'MESSAGE_NOT_FOUND',
			'THREAD_NOT_FOUND',
			'MAILBOX_NOT_FOUND',
			'STORY_NOT_FOUND',
			'OPERATION_NOT_FOUND',
			'DRAFT_NOT_FOUND',
			'REPLYSET_NOT_FOUND',
			'RECORD_NOT_FOUND',
			'SENDER_NOT_FOUND',
			'ACCOUNT_NOT_FOUND',
			'FORBIDDEN',
			'SEND_OUTCOME_UNKNOWN',
			'UNSUBSCRIBE_NOT_AVAILABLE',
			'UNDO_NOT_POSSIBLE',
			'PREVIEW_TOO_LARGE',
			'REPLYSET_INCOMPLETE',
			'RECIPIENT_CHANGED',
			'SIGN_IN_REQUIRED',
			'SELECTION_SPANS_ACCOUNTS',
			'VALIDATION_ERROR',
		];
		const tested = new Set(TABLE.map(([code]) => code));
		expect(section8.filter((code) => !tested.has(code))).toEqual([]);
	});

	it('words a result with no error at all', () => {
		expect(explain({}, 'read')).toEqual({
			code: 'UNKNOWN',
			text: "Mail couldn't do that",
			offer: 'none',
		});
	});
});
