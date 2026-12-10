/**
 * @fileoverview What `replysets.ts` gives its element and tests beside V9 itself: the shapes of Mail's reads, the
 * outcome's words and the rows' words, kept here so V9's own file holds its state, reads and actions (step F7k).
 */

export type {
	ListedReplySet,
	PartPreview,
	QuestionData,
	ReplyData,
	ReplySetData,
	Writer,
} from './replyset-data.js';
export { lostText, UNKNOWN_TEXT, WAITING_TEXT } from './replyset-outcome.js';
export {
	clockOf,
	isUnsent,
	type PreviewRow,
	type QuestionRow,
	type ReplyRow,
	type ReplySetRow,
	readStarted,
	replySetRowOf,
	replyStateWords,
	type Saving,
	setStateWords,
	type UnsentRow,
	writerWords,
} from './replyset-words.js';
