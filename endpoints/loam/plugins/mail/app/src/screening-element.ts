/**
 * @fileoverview V4's fields on the `mail-reply` element, apart from `elements.ts`: their names, made observable there,
 * their first values, and how they follow a `ScreeningView`. The element declares each field and calls these; the
 * template (`views-screening.ts`) reads them.
 */

import type { BlockedRow, ScreeningSender, ScreeningView, UnknownRow } from './screening.js';
import type { ScreeningSuggestion } from './views-screening.js';

/** V4's fields, as the element declares them. */
export interface ScreeningFields {
	screeningSenders: ScreeningSender[];
	screeningSuggestions: ScreeningSuggestion[];
	screeningBlocked: BlockedRow[];
	screeningBlockedNote: string;
	screeningSendersNote: string;
	screeningMail: UnknownRow[];
	screeningMailMore: boolean;
	screeningPreview: string[];
	screeningDecided: string[];
	screeningOutcome: string;
	screeningChosen: number;
	screeningLoading: boolean;
	screeningBusy: boolean;
}

/** V4's fields by name, each made observable on the element. */
export const SCREENING_FIELDS: ReadonlyArray<keyof ScreeningFields> = [
	'screeningSenders',
	'screeningSuggestions',
	'screeningBlocked',
	'screeningBlockedNote',
	'screeningSendersNote',
	'screeningMail',
	'screeningMailMore',
	'screeningPreview',
	'screeningDecided',
	'screeningOutcome',
	'screeningChosen',
	'screeningLoading',
	'screeningBusy',
];

/** V4's first values, before screening is read. */
export function resetScreening(host: ScreeningFields): void {
	host.screeningSenders = [];
	host.screeningSuggestions = [];
	host.screeningBlocked = [];
	host.screeningBlockedNote = '';
	host.screeningSendersNote = '';
	host.screeningMail = [];
	host.screeningMailMore = false;
	host.screeningPreview = [];
	host.screeningDecided = [];
	host.screeningOutcome = '';
	host.screeningChosen = 0;
	host.screeningLoading = false;
	host.screeningBusy = false;
}

/** Sets V4's fields from `view`; the view's notice is the element's to say. */
export function syncScreening(host: ScreeningFields, view: ScreeningView): void {
	host.screeningSenders = view.senders;
	host.screeningSuggestions = view.senders.flatMap((row) =>
		row.suggestions.map((each) => ({ ...each, senderLine: row.senderLine }))
	);
	host.screeningBlocked = view.blocked;
	host.screeningBlockedNote = view.blockedNote;
	host.screeningSendersNote = view.sendersNote;
	host.screeningMail = view.mail;
	host.screeningMailMore = view.mailMore;
	host.screeningPreview = view.preview;
	host.screeningDecided = view.decided;
	host.screeningOutcome = view.outcome;
	host.screeningChosen = view.chosen;
	host.screeningLoading = view.loading;
	host.screeningBusy = view.acting;
}
