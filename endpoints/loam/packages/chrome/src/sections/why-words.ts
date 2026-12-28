/** @fileoverview Why something asked of a document was not done, and what to do about it, in words for a person. */

import type { CommandResult } from '@lushly-dev/loam-sdk';

type Refusal = CommandResult<unknown>['error'];

/** What somebody else has done meanwhile: the kernel's own words for these are for an agent. */
const WORDS: Readonly<Record<string, string>> = {
	PROJECT_PART_NOT_FOUND: 'Somebody has removed that folder. Press New to make another.',
	PROJECT_ARCHIVED: 'The project is archived. Restore it on its page first.',
	DOCUMENT_TRASHED: 'It is in Trash. Restore it there first.',
	DOCUMENT_NOT_FOUND:
		'It was deleted, or is no longer open to you. Look for it on the Documents page.',
	SCOPE_MISMATCH: 'It is in another project now. Open that project to change it.',
	EDITOR_TAB_DIRTY: 'It has changes that are not saved. Save them where it is open first.',
};

/** What the kernel puts where an app says nothing of what to do (`rowError`): for whoever builds with it. */
const UNSAID = "Report this to the app's owner";

/** What it says itself needs no word before it that nothing was done, for the app may have done it (D271). */
const WHOLE = /^DOCUMENT_(OUTCOME_UNKNOWN|LIST_UNSAVED)$/;

/** Why it was refused, and what to do about it. A connected app's refusal is in the app's own words. */
export const whyWords = (error: Refusal): string => {
	const { code = '', message = 'it failed', suggestion } = error ?? {};
	const next =
		suggestion && suggestion !== UNSAID
			? `${/[.!?]$/.test(message) ? '' : '.'} ${suggestion}${WHOLE.test(code) ? '.' : ''}`
			: '';
	return WORDS[code] ?? `${message}${next}`;
};

/** `what` was not done, and why; or, where nobody knows whether it was, that alone. */
export const notDone = (what: string, error: Refusal): string =>
	WHOLE.test(error?.code ?? '')
		? whyWords(error)
		: `${what}${error?.code === 'DOCUMENT_REFUSED_BY_APP' ? '.' : ':'} ${whyWords(error)}`;
