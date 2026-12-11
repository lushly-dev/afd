/**
 * The fixed lists a review finding, its decision and a fix commit's `Found-by:` line are written
 * from (docs/features/complete/test-effectiveness/test-effectiveness.proposal.md, "A finding, the
 * checks on its state, and a decision"). One module, so `findings.mjs`, the `Found-by:` check and
 * the decision files cannot drift apart; `findings-lists.test.mjs` holds them to Botcore's copy in
 * endpoints/botcore/src/botcore/commands/gate_outcome/record.py, which reads what they write.
 */

/** The class of a defect: what kind of mistake it was. */
export const CLASSES = Object.freeze([
	'logic',
	'contract',
	'parity',
	'claim',
	'security',
	'concurrency',
	'interface',
	'other',
]);
/**
 * A reviewer's request for a test where behaviour is new. It is not a class: it is recorded and
 * counted apart from the findings, never as a defect, and takes no decision.
 */
export const MISSING_TEST = 'missing-test';
export const TEST_REQUESTS = Object.freeze([MISSING_TEST]);
/** The words a reviewer may end a finding's line with: a class, or a request for a test. */
export const FINDING_WORDS = Object.freeze([...CLASSES, ...TEST_REQUESTS]);
/** review-code's labels for a finding; PRAISE is not one. */
export const LABELS = Object.freeze(['blocker', 'improvement']);
/** What the session made of a finding. `declined` carries its reason. */
export const DISPOSITIONS = Object.freeze(['valid', 'overlap', 'noise', 'declined']);
/** What was done about a `valid` finding of a defect. */
export const DECISIONS = Object.freeze(['check-added', 'no-check', 'deferred', 'open']);
/** Why a `no-check` decision added no check. `covered` names the check that covers it. */
export const NO_CHECK_REASONS = Object.freeze(['covered', 'judgment', 'one-off']);
/** The proof's results, for a check added or a `covered` reason (lushly-dev/afd#3181). */
export const PROOF_RESULTS = Object.freeze([
	'failed-as-expected',
	'passed-without-the-change',
	'failed-otherwise',
	'could-not-replay',
	'timed-out',
]);
/** How a `Found-by:` line says a bug was found (lushly-dev/afd#3185). */
export const CHANNELS = Object.freeze(['review', 'check', 'daily', 'use', 'sweep', 'unknown']);
