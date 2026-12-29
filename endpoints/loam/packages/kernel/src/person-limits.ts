/** Codes and suggestions shared with the account commands, which need no sign-in page messages. */
import { PERSON_EMAIL_MAX, PERSON_ID_MAX } from './person.js';

export const PERSON_EMAIL_TOO_LONG = 'PERSON_EMAIL_TOO_LONG';
export const PERSON_ID_TOO_LONG = 'PERSON_ID_TOO_LONG';
export const PERSON_ID_TOO_LONG_SUGGESTION = `Ask whoever runs the sign-in provider to give you an id of at most ${PERSON_ID_MAX} characters, then sign in again`;
export const PERSON_EMAIL_TOO_LONG_SUGGESTION = `Ask whoever runs the sign-in provider to give you an email address of at most ${PERSON_EMAIL_MAX} characters, then sign in again`;
