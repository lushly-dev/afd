/**
 * @fileoverview V9's notices about its changes (step F7k), apart from the view: a Save that met another writer's change,
 * and a Cancel that met a change it could not read; a lost Save's or Cancel's is `unknownWrite`'s (finding 303). None
 * says how a reply went:
 * that comes only from a read of Mail, dated by it (the contract in `replyset-sending.ts`; findings 156 and 165).
 */

import type { Explained } from './errors.js';
import { type Clock, datedNotice } from './replyset-outcome.js';

export const CANCELLED_TEXT = 'Send cancelled: confirming Loam’s question now sends nothing';
export const CHANGED_TEXT = 'This changed since you looked: check it and send again';
export const ASKING_TEXT = 'Confirm the send in Loam to send it';
/** Said of writing typed on an earlier copy of the set, made anew under its id since (finding 268). */
export const EARLIER_NOTE =
	'Mail has a new copy of this set since you typed this. Use your writing on the set as it is now, or discard it';
/** A reply a newer read of the list shows sent, before the set is read: its body is not shown (finding 142). */
export const UNREAD_BODY = 'Sent: its body is shown once the set is read again';

/**
 * A Save's conflict, said once the set shown is the newest accepted read (finding 147), as what Mail said when the Save's
 * answer arrived, at `at` (F7k re-check 44, finding 295).
 */
export const conflictNotice = (at: number, clock: Clock): Explained =>
	datedNotice(
		{ code: 'REPLYSET_CHANGED', offer: 'none' },
		at,
		clock,
		(when) =>
			`Mail said at ${when} that the set was changed elsewhere. Save again to replace that change with what you see here`
	);

/**
 * Cancel met a change it could not read: confirming the question sends nothing, and Mail is to be read again. Said as
 * what Mail said when Cancel's answer arrived, at `at` (finding 295).
 */
export const cancelUnreadNotice = (at: number, clock: Clock): Explained =>
	datedNotice(
		{ code: 'REPLYSET_CHANGED', offer: 'retry', tone: 'info' },
		at,
		clock,
		(when) =>
			`Mail said at ${when} that the set changed after Loam asked you, so confirming that question now sends nothing. Check again to see the set`
	);

/**
 * A Save refused because another set now has the id (`details.createdAt`), as after Mail's database was replaced, when
 * no read showed that set since: nothing was saved, and what is typed waits for the set read again (#4453).
 */
export const replacedNotice = (at: number, clock: Clock): Explained =>
	datedNotice(
		{ code: 'REPLYSET_CHANGED', offer: 'retry' },
		at,
		clock,
		(when) =>
			`Mail said at ${when} that another set now has this one's place, as after its data was restored, so nothing was saved. Check again to see the set`
	);
