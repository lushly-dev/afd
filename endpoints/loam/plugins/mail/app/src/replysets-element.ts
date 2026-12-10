/**
 * @fileoverview V9's fields on the `mail-reply` element (step F7k), apart from `elements.ts`: their names, made
 * observable there, their first values, and how they follow a `ReplySetsView`. The element declares each field and
 * calls these; the template (`views-replysets.ts`) reads them.
 */

import type { BatchOutcomeV1, BatchPreviewV1, BatchV1 } from '@lushly-dev/loam-sdk';
import type {
	QuestionRow,
	ReplyRow,
	ReplySetRow,
	ReplySetsMode,
	ReplySetsView,
	Saving,
	UnsentRow,
} from './replysets.js';

/** V9's fields, as the element declares them. */
export interface ReplySetFields {
	replysetsMode: ReplySetsMode;
	replysetRows: ReplySetRow[];
	replysetsMore: boolean;
	replysetTitle: string;
	replysetAbout: string[];
	replysetState: string;
	replysetQuestions: QuestionRow[];
	replysetShared: string;
	replysetReplies: ReplyRow[];
	replysetUnsent: UnsentRow[];
	replysetUnsentNote: string;
	/** Whether the writing kept apart was typed on an earlier copy of the set, to use or discard (finding 268). */
	replysetEarlier: boolean;
	/** Whether that writing can be used on a set read now: never with none read (#4453, finding 31). */
	replysetCanUseEarlier: boolean;
	/** Whether a successful read showed the list empty (finding 271). */
	replysetEmpty: boolean;
	replysetOutcome: string;
	replysetCanRecheck: boolean;
	replysetCanCancel: boolean;
	replysetCancelText: string;
	replysetSaving: Saving;
	replysetLoading: boolean;
	replysetBusy: boolean;
	replysetBatch: BatchV1 | null;
	replysetBatchHeading: string;
	replysetStaleAt: number | null;
	replysetBatchBlocked: string | null;
	replysetBatchPreviews: readonly BatchPreviewV1[];
	replysetBatchOutcomes: readonly BatchOutcomeV1[];
}

/** V9's fields by name, each made observable on the element. */
export const REPLYSET_FIELDS: ReadonlyArray<keyof ReplySetFields> = [
	'replysetsMode',
	'replysetRows',
	'replysetsMore',
	'replysetTitle',
	'replysetAbout',
	'replysetState',
	'replysetQuestions',
	'replysetShared',
	'replysetReplies',
	'replysetUnsent',
	'replysetUnsentNote',
	'replysetEarlier',
	'replysetCanUseEarlier',
	'replysetEmpty',
	'replysetOutcome',
	'replysetCanRecheck',
	'replysetCanCancel',
	'replysetCancelText',
	'replysetSaving',
	'replysetLoading',
	'replysetBusy',
	'replysetBatch',
	'replysetBatchHeading',
	'replysetStaleAt',
	'replysetBatchBlocked',
	'replysetBatchPreviews',
	'replysetBatchOutcomes',
];

/** V9's first values, before any set is read. */
export function resetReplysets(host: ReplySetFields): void {
	host.replysetsMode = 'list';
	host.replysetRows = [];
	host.replysetsMore = false;
	host.replysetTitle = '';
	host.replysetAbout = [];
	host.replysetState = '';
	host.replysetQuestions = [];
	host.replysetShared = '';
	host.replysetReplies = [];
	host.replysetUnsent = [];
	host.replysetUnsentNote = '';
	host.replysetEarlier = false;
	host.replysetCanUseEarlier = false;
	host.replysetEmpty = false;
	host.replysetOutcome = '';
	host.replysetCanRecheck = false;
	host.replysetCanCancel = false;
	host.replysetCancelText = 'Cancel this send';
	host.replysetSaving = { answers: false, replies: [], note: '' };
	host.replysetLoading = false;
	host.replysetBusy = false;
	host.replysetBatch = null;
	host.replysetBatchHeading = 'Review replies';
	host.replysetStaleAt = null;
	host.replysetBatchBlocked = null;
	host.replysetBatchPreviews = [];
	host.replysetBatchOutcomes = [];
}

/**
 * Takes what V9 shows into the element's fields, and returns the shape of the rows taken. The rows are taken again only
 * when what they show apart from typing changed (`rowsKey`, which each opening of the set moves), so a keystroke never
 * replaces the field it was typed in, a save that clears an edit shows the saved value escaped, and an editor built anew
 * shows the drafts kept (finding 86).
 */
export function syncReplysets(host: ReplySetFields, view: ReplySetsView, shape: string): string {
	const set = view.set;
	host.replysetsMode = view.mode;
	host.replysetRows = view.rows;
	host.replysetsMore = view.more;
	host.replysetTitle = set ? `Reply set ${set.id}` : 'Reply set';
	host.replysetState = view.state;
	host.replysetAbout = view.about;
	const taken = view.rowsKey;
	if (taken !== shape) {
		host.replysetQuestions = view.questions;
		host.replysetReplies = view.replies;
		// The shared text is set again with the rows, so a value pasted as saved shows as shown (finding 18).
		host.replysetShared = '';
	}
	if (host.replysetShared !== view.shared) host.replysetShared = view.shared;
	host.replysetUnsent = view.unsent;
	host.replysetUnsentNote = view.unsentNote;
	host.replysetEarlier = view.earlier;
	host.replysetCanUseEarlier = view.canUseEarlier;
	host.replysetEmpty = view.empty;
	host.replysetOutcome = view.outcome;
	host.replysetCanRecheck = view.canRecheck;
	host.replysetCanCancel = view.canCancel;
	host.replysetCancelText = view.cancelText;
	host.replysetSaving = view.saving;
	host.replysetLoading = view.loading;
	host.replysetBusy = view.acting || view.creating;
	host.replysetBatch = view.batch;
	host.replysetBatchHeading = view.batchHeading;
	host.replysetStaleAt = view.staleAt;
	host.replysetBatchBlocked = view.batchBlocked;
	host.replysetBatchPreviews = view.batchPreviews;
	host.replysetBatchOutcomes = view.batchOutcomes;
	return taken;
}
