/**
 * @fileoverview V8's fields on the `mail-reply` element (step F7i), apart from `elements.ts`: their names, made
 * observable there, and how they follow a `DraftsView`. The element declares each field; the template
 * (`views-writing.ts`) reads them.
 */

import type { DraftRow, DraftsMode, DraftsView, RecipientLine, SendingAccount } from './drafts.js';
import { oneLine } from './text.js';

/** V8's fields, as the element declares them. */
export interface DraftFields {
	draftsMode: DraftsMode;
	draftRows: DraftRow[];
	discardedRows: DraftRow[];
	draftsMore: boolean;
	discardedMore: boolean;
	draftTitle: string;
	draftTo: string;
	draftCc: string;
	draftBcc: string;
	draftSubject: string;
	draftBody: string;
	draftFiles: import('./draft-files.js').DraftFile[];
	draftRecipients: RecipientLine[];
	draftFrom: string;
	draftSaveLine: string;
	draftState: string;
	draftEditable: boolean;
	draftOutcome: string;
	draftCeiling: string;
	draftReplyTo: string;
	draftAccounts: SendingAccount[];
	draftsLoading: boolean;
	draftsBusy: boolean;
}

/** V8's fields by name, each made observable on the element. */
export const DRAFT_FIELDS: ReadonlyArray<keyof DraftFields> = [
	'draftsMode',
	'draftRows',
	'discardedRows',
	'draftsMore',
	'discardedMore',
	'draftTitle',
	'draftTo',
	'draftCc',
	'draftBcc',
	'draftSubject',
	'draftBody',
	'draftFiles',
	'draftRecipients',
	'draftFrom',
	'draftSaveLine',
	'draftState',
	'draftEditable',
	'draftOutcome',
	'draftCeiling',
	'draftReplyTo',
	'draftAccounts',
	'draftsLoading',
	'draftsBusy',
];

/** Sets V8's fields from `view`; the view's notice is the element's to say. */
export function syncDrafts(host: DraftFields, view: DraftsView): void {
	host.draftsMode = view.mode;
	host.draftRows = view.drafts;
	host.discardedRows = view.discarded;
	host.draftsMore = view.draftsMore;
	host.discardedMore = view.discardedMore;
	// Assigned only when they differ, so what the person is typing is never written back under the caret.
	if (host.draftTo !== view.to) host.draftTo = view.to;
	if (host.draftCc !== view.cc) host.draftCc = view.cc;
	if (host.draftBcc !== view.bcc) host.draftBcc = view.bcc;
	if (host.draftSubject !== view.subject) host.draftSubject = view.subject;
	if (host.draftBody !== view.body) host.draftBody = view.body;
	host.draftRecipients = view.recipients;
	host.draftReplyTo = view.replyTo;
	const shown = view.draft;
	const [only, ...others] = view.accounts;
	host.draftTitle = view.mode === 'new' ? 'New message' : shown ? `Draft ${shown.draft}` : 'Draft';
	host.draftFrom =
		view.mode === 'new'
			? only && others.length === 0
				? `From ${only.address}`
				: ''
			: shown?.from
				? `From ${oneLine(shown.from)}`
				: '';
	host.draftSaveLine =
		view.mode === 'new'
			? 'Not saved yet'
			: !shown
				? ''
				: view.saved
					? `Saved, at revision ${shown.revision}`
					: (shown.state === 'open' && view.replacementWarning) || 'Changed since it was saved';
	host.draftFiles = shown?.content.files ?? [];
	host.draftState = view.mode === 'new' ? 'new' : (shown?.state ?? '');
	host.draftEditable = view.editable;
	host.draftOutcome = view.outcome;
	host.draftCeiling = view.ceiling?.text ?? '';
	host.draftAccounts = view.accounts;
	host.draftsLoading = view.loading;
	host.draftsBusy = view.acting;
}
