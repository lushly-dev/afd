/**
 * @fileoverview What a sign-in with an id over `PERSON_ID_MAX` is answered, by the server and by the page (phase 3
 * specification, 15; #5783). The package's `/person-refusal` entry.
 */

import { PERSON_ID_MAX } from './person.js';

export const PERSON_ID_TOO_LONG = 'PERSON_ID_TOO_LONG';
export const PERSON_ID_TOO_LONG_MESSAGE = `The sign-in provider gave you an id of over ${PERSON_ID_MAX} characters, the most Loam takes`;
export const PERSON_ID_TOO_LONG_SUGGESTION = `Ask whoever runs the sign-in provider to give you an id of at most ${PERSON_ID_MAX} characters, then sign in again`;

/**
 * Why the provider sent the person back from single sign-on with no session, when it is Loam's own refusal: by its code
 * in the page's address, in Loam's words and never the address's, which anyone could write.
 */
export const returnedRefusal = (query: URLSearchParams): string | undefined =>
	query.get('error') === PERSON_ID_TOO_LONG
		? `${PERSON_ID_TOO_LONG_MESSAGE}. ${PERSON_ID_TOO_LONG_SUGGESTION}`
		: undefined;

/** Why single sign-on came back with no session, whatever the provider's code: Loam's own refusal, or one sentence. */
export const returnedError = (query: URLSearchParams): string | undefined =>
	returnedRefusal(query) ??
	(query.has('error')
		? 'Single sign-on did not finish. Try again, or choose another way to sign in'
		: undefined);
