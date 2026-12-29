/**
 * @fileoverview How long a person's id, email address and name may be, held where they are read from the sign-in provider, on the
 * server and in the page, never in each command that shows one (phase 3 specification, 3.2; #5783). Its own module and
 * the package's `/person` entry, so first paint takes these few lines without the kernel's root graph; the refusal's
 * words are `person-refusal.ts`'s, which first paint does not need.
 */

/** The longest id: a command's own input takes no longer one, counted as `z.maxLength` counts, in UTF-16 units. */
export const PERSON_ID_MAX = 256;
/** The same limit as a workspace invitation and account recovery. */
export const PERSON_EMAIL_MAX = 320;
/** The longest name, counted the same way. */
export const PERSON_NAME_MAX = 200;

/** Whether Loam takes a person of this id. One it does not is refused: shortened, two people could become one. */
export const personIdFits = (id: string): boolean => id.length <= PERSON_ID_MAX;

/** A name as Loam keeps it: at most its first 200 characters, the last left out when the cut falls inside it. */
export const personName = (name: string): string =>
	name.length > PERSON_NAME_MAX
		? name.slice(0, PERSON_NAME_MAX).replace(/[\uD800-\uDBFF]$/, '')
		: name;
