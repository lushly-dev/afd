/** The amendment's grant (5.1) as F7a to F7k build it, and what it must never hold, for the manifest's tests. */

/** The reads of the amendment's 5.1 that the engine has today, E3's preview and E1's list. */
export const READS = [
	'mail-status',
	'mail-account-list',
	'mail-message-list',
	'mail-thread-list',
	'mail-thread-open',
	'mail-message-open',
	'mail-attachment-open',
	'mail-search',
	'mail-sender-list',
	'mail-sender-show',
	'mail-story-list',
	'mail-story-open',
	'mail-story-changes',
	'mail-policy-show',
	'mail-operation-list',
	'mail-operation-show',
	'mail-record-list',
	'mail-draft-list',
	'mail-draft-show',
	'mail-unsubscribe-show',
	'mail-replyset-show',
	'mail-replyset-preview',
	'mail-sender-screen-batch-show',
	'mail-replyset-list',
];

/**
 * The reads for the app alone (5.2), which the copilot is not given: a message's HTML (E5) and the preview of a part
 * of a reply set's send (E2).
 */
export const APP_READS = ['mail-message-render', 'mail-replyset-part-preview'];

/**
 * F7c's changes of 4.1, Undo/Resume/Cancel, F7e's dismissals/withdrawals, and F7i's snooze, settling a send of
 * unknown outcome (E7) and putting drafts aside, and F7k's starting a reply set and writing in it: for the app alone
 * (5.2, M49). Neither reply-set command was named before, so as store writes the copilot had neither (A11).
 */
export const CHANGES = [
	'mail-selection-create',
	'mail-archive',
	'mail-label',
	'mail-mark',
	'mail-trash',
	'mail-operation-undo',
	'mail-operation-resume',
	'mail-operation-cancel',
	'mail-operation-dismiss',
	'mail-sender-dismiss',
	'mail-record-withdraw',
	'mail-story-dismiss',
	'mail-thread-snooze',
	'mail-outbound-settle',
	'mail-draft-file-add',
	'mail-draft-file-remove',
	'mail-draft-discard',
	'mail-draft-restore',
	'mail-replyset-create',
	'mail-replyset-update',
];

/**
 * F6's reply: the copilot drafts too (5.2). The send, F7c's approval in place and F7g's unsubscribe are held for a
 * person (5.3), and the copilot may ask for each.
 */
export const WRITES = ['mail-draft-create', 'mail-draft-update'];
export const HELD = ['mail-draft-send', 'mail-operation-approve', 'mail-unsubscribe'];

/**
 * Held for a person and the app's alone (5.2, Q1 (c)): F7g's sender decisions in a batch, which the copilot is not
 * given (M49, A11), with its preview.
 */
export const DECISIONS = ['mail-sender-screen-batch'];

/** Held for a person and the app's alone (5.2, E2, Q4 (b)): F7k's send of part of a reply set, with its preview. */
export const PART_SENDS = ['mail-replyset-part-send'];

/**
 * Commands the grant never names (3.1, 5.1, A-T1): the terminal's (accounts, tokens, the policy, rebuilds, a sender
 * decision by address), the unit composer's, agents' proposals, and the whole set's send, which the copilot and
 * the terminal make: the app sends part of a set, always naming `replies` (E2, A-T11).
 */
export const NEVER = [
	'mail-account-add',
	'mail-account-remove',
	'mail-token-create',
	'mail-token-list',
	'mail-token-revoke',
	'mail-policy-set',
	'mail-rebuild',
	'mail-sender-screen',
	'mail-replyset-next',
	'mail-replyset-submit',
	'mail-record-propose',
	'mail-story-propose',
	'mail-replyset-send',
];
