/**
 * @fileoverview What a sign-in with an overlong id or email address is answered, by the server and by the page (phase 3
 * specification, 15; #5783). The package's `/person-refusal` entry.
 */

import { PERSON_EMAIL_MAX, PERSON_ID_MAX, personIdFits } from './person.js';

import {
	PERSON_EMAIL_TOO_LONG,
	PERSON_EMAIL_TOO_LONG_SUGGESTION,
	PERSON_ID_TOO_LONG,
	PERSON_ID_TOO_LONG_SUGGESTION,
} from './person-limits.js';

export {
	PERSON_EMAIL_TOO_LONG,
	PERSON_EMAIL_TOO_LONG_SUGGESTION,
	PERSON_ID_TOO_LONG,
	PERSON_ID_TOO_LONG_SUGGESTION,
};

export const PERSON_ID_TOO_LONG_MESSAGE = `The sign-in provider gave you an id of over ${PERSON_ID_MAX} characters, the most Loam takes`;

export const PERSON_EMAIL_TOO_LONG_MESSAGE = `The sign-in provider gave you an email address of over ${PERSON_EMAIL_MAX} characters, the most Loam takes`;

/** A sign-in may return a user, a refusal code, or only a redirect. */
export function personRefusal(user?: { id?: unknown; email?: unknown } | null, code?: string) {
	if ((typeof user?.id === 'string' && !personIdFits(user.id)) || code === PERSON_ID_TOO_LONG)
		return {
			code: PERSON_ID_TOO_LONG,
			message: PERSON_ID_TOO_LONG_MESSAGE,
			suggestion: PERSON_ID_TOO_LONG_SUGGESTION,
		};
	if (
		(typeof user?.email === 'string' && user.email.length > PERSON_EMAIL_MAX) ||
		code === PERSON_EMAIL_TOO_LONG
	)
		return {
			code: PERSON_EMAIL_TOO_LONG,
			message: PERSON_EMAIL_TOO_LONG_MESSAGE,
			suggestion: PERSON_EMAIL_TOO_LONG_SUGGESTION,
		};
	return undefined;
}

/**
 * Why the provider sent the person back from single sign-on with no session, when it is Loam's own refusal: by its code
 * in the page's address, in Loam's words and never the address's, which anyone could write.
 */
export const returnedRefusal = (query: URLSearchParams): string | undefined => {
	const refusal = personRefusal(null, query.get('error') ?? undefined);
	return refusal && `${refusal.message}. ${refusal.suggestion}`;
};

/** Why single sign-on came back with no session, whatever the provider's code: Loam's own refusal, or one sentence. */
export const returnedError = (query: URLSearchParams): string | undefined =>
	returnedRefusal(query) ??
	(query.has('error')
		? 'Single sign-on did not finish. Try again, or choose another way to sign in'
		: undefined);
