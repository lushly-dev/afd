/**
 * @fileoverview The shapes of what Mail's engine returns for reply sets (step F7k): a set as `mail-replyset-show` reads
 * it, a row of `mail-replyset-list` and a part preview, apart from V9 (`replysets.ts`), which re-exports them.
 */

/** A writer as the engine names one: its kind, its token's id and the token's name. */
export interface Writer {
	kind?: string | null;
	token?: string | null;
	name?: string | null;
}

/** One reply of `mail-replyset-show`, the fields the view reads. */
export interface ReplyData {
	reply: number;
	message: number;
	state: string;
	/** Its latest attempt, so a reply failed again by a new attempt reads as moved (finding 41). */
	outbound?: number | null;
	differs: boolean;
	replyToDiffers?: boolean;
	source?: string | null;
	author?: Writer | null;
	submissions?: number;
	edits?: number;
	inputs?: {
		message?: number;
		sourceTextDigest?: string | null;
		answers?: Array<{ question: number; revision: number }>;
		instructionsVersion?: string;
	};
	content: {
		trust?: string;
		recipient?: { address?: string | null; name?: string | null };
		subject?: string | null;
		text?: string | null;
	};
}

/** One question of a set, with its answer. */
export interface QuestionData {
	id: number;
	revision: number;
	individual?: boolean;
	messages?: number[];
	replies?: number[];
	question: string;
	answer: string | null;
	answeredBy?: Writer | null;
}

/** `mail-replyset-show`'s `replyset`, and `-create` and `-update`'s. */
export interface ReplySetData {
	id: number;
	revision: number;
	state: string;
	account?: { id: number; address?: string | null } | null;
	story?: number | null;
	createdAt?: number;
	updatedAt?: number;
	creator?: Writer | null;
	totalReplies: number;
	readyReplies: number;
	sentReplies: number;
	differsCount?: number;
	content: { trust?: string; sharedText?: string; questions?: QuestionData[] };
	replies: ReplyData[];
}

/** One set of `mail-replyset-list` (E1): ids, states and counts, no content. */
export interface ListedReplySet {
	id: number;
	revision: number;
	state: string;
	account: number;
	story: number | null;
	totalReplies: number;
	readyReplies: number;
	sentReplies: number;
	createdAt: number;
	updatedAt: number;
}

/** `mail-replyset-part-preview`'s result: what Loam will show the person to confirm. */
export interface PartPreview {
	replyset: {
		id: number;
		revision: number;
		state: string;
		from: string | null;
		content: { trust?: string; sharedText?: string; alreadySent?: string[] };
		replies: Array<{
			reply: number;
			differs: boolean;
			replyToDiffers?: boolean;
			author?: string | null;
			authorName?: string | null;
			content: {
				trust?: string;
				to?: string | null;
				toName?: string | null;
				subject?: string | null;
				text?: string | null;
			};
		}>;
	};
}
