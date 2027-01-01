/**
 * @fileoverview Whose a failure's code is, so V9 says a refusal or a report in the name of who gave it (step F7k, re-checks
 * 42 and 43, findings 286, 291 and 292): Mail's engine, Loam (its kernel, mount or hosted relay), or neither known. A
 * code is matched exactly, never by its family. It is Mail's only when Mail's engine gives it and Loam does not, and
 * Loam's only when Loam gives it and Mail does not. One both give (`UNAUTHORIZED`, `OUTPUT_BUDGET_EXCEEDED`, the AFD
 * runtime's), or one neither is known to give, is said naming neither.
 */

import { LOAM_CODES } from '@lushly-dev/loam-sdk';

export { LOAM_CODES };

/** Codes listed one after another, split on white space. */
const codes = (list: string): ReadonlySet<string> => new Set(list.trim().split(/\s+/));

/**
 * The codes Mail's engine gives (`engine/src`): those it writes, of one word or more, and the AFD crate's `error_codes`
 * it names. `test/replysets-recheck42.test.ts` checks this list equals the engine's sources' (finding 297).
 */
export const MAIL_CODES = codes(`
	ACCOUNT_NOT_FOUND APPROVAL_REQUIRED COMMAND_EXECUTION_ERROR COMMAND_NOT_FOUND CONSENT_REQUIRED DRAFT_CHANGED
	DRAFT_NOT_FOUND DRAFT_TOO_LARGE FORBIDDEN HOST_NOT_ALLOWED INDEX_STALE INTERNAL_ERROR INVALID_INPUT INVALID_NONCE
	INVALID_REQUEST MAILBOX_NOT_FOUND MESSAGE_NOT_FOUND NOT_FOUND NOT_HELD ONE_COMMAND_PER_CALL
	OPERATION_NOT_FOUND ORIGIN_NOT_ALLOWED OUTBOUND_RECORD_FAILED OUTPUT_BUDGET_EXCEEDED PART_NOT_FOUND
	PASSAGE_NOT_FOUND PERSON_REQUIRED POLICY_LIMIT PREVIEW_CHANGED PREVIEW_TOO_LARGE PROPOSAL_NOT_OPEN
	PROVIDER_LIMIT PROVIDER_REFUSED PROVIDER_UNAVAILABLE RECIPIENT_CHANGED RECIPIENT_NOT_ALLOWED RECORD_NOT_FOUND REPLYSET_CHANGED
	REPLYSET_INCOMPLETE REPLYSET_NOT_FOUND REPLY_TOO_LARGE SCREENING_NOT_READY SELECTION_MISMATCH
	SELECTION_SPANS_ACCOUNTS SENDER_NOT_FOUND SEND_OUTCOME_UNKNOWN SENT_COPY_FAILED SERVER_STOPPED SIGN_IN_REQUIRED STORE_FAILED
	STORE_IN_USE STORE_NEWER STORY_NOT_FOUND THREAD_NOT_FOUND TOKEN_NOT_FOUND UNAUTHORIZED UNDO_NOT_POSSIBLE
	UNIT_NOT_OPEN UNSUBSCRIBE_NOT_AVAILABLE WORK_RUNNING WORK_STOPPED WRONG_ROUTE
`);

/** The AFD runtime's own codes, which Mail's engine and Loam's kernel each give: said naming neither. */
export const RUNTIME_CODES = codes(
	'COMMAND_EXECUTION_ERROR COMMAND_NOT_FOUND INTERNAL_ERROR VALIDATION_ERROR'
);

/** Who gave `code`: `'Mail'`, `'Loam'`, or null when it is both's or not known to be either's (findings 286, 291). */
export function whoGave(code: string): 'Mail' | 'Loam' | null {
	if (RUNTIME_CODES.has(code)) return null;
	const mail = MAIL_CODES.has(code);
	const loam = LOAM_CODES.has(code);
	if (mail === loam) return null;
	return mail ? 'Mail' : 'Loam';
}
