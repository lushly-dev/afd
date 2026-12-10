/**
 * @fileoverview V9's words for what Mail's reads say (step F7k), apart from the view: a writer, a set's and a reply's
 * state, a listed set's row and a reply's facts, and the shapes of the rows V9 gives its element. Each value from mail
 * or a writer is content, made one line (section 6).
 */

import { written } from './replyset-checks.js';
import type {
	ListedReplySet,
	PartPreview,
	QuestionData,
	ReplyData,
	ReplySetData,
	Writer,
} from './replyset-data.js';
import { UNREAD_BODY } from './replyset-notices.js';
import { bodyText, dateOf, oneLine, who } from './text.js';

/** One set of the list, as V9 shows it: engine facts in the app's words. */
export interface ReplySetRow {
	replyset: number;
	title: string;
	about: string;
	note: string;
}

/** A writer, in the app's words: the person, or an agent's token by its name and id. */
export function writerWords(writer: Writer | null | undefined): string {
	if (!writer) return 'no one yet';
	if (writer.kind === 'human' || writer.kind === 'person') return 'you';
	const name = oneLine(writer.name ?? '').trim();
	const token = oneLine(writer.token ?? '').trim();
	if (name && token) return `${name} (token ${token})`;
	if (token) return `token ${token}`;
	return name || oneLine(writer.kind ?? '') || 'an agent';
}

/** A set's state in the app's words. */
export function setStateWords(state: string): string {
	if (state === 'open') return 'Nothing sent yet';
	if (state === 'partial') return 'Partly sent: the rest can be sent later';
	if (state === 'sent') return 'Every reply was sent';
	if (state === 'sending') return 'Being sent';
	if (state === 'unknown')
		return 'A send of it has an outcome not known: settle it on the Inbox page';
	return oneLine(state);
}

/** A reply's state in the app's words. */
export function replyStateWords(state: string): string {
	if (state === 'open') return 'Not sent';
	// Only a send that names it tries it again (finding 112).
	if (state === 'failed') return 'Not sent: its last try failed. Select this reply to try again';
	if (state === 'sent') return 'Sent';
	if (state === 'sending') return 'Being sent';
	if (state === 'unknown') return 'Whether it went is not known: settle it on the Inbox page';
	return oneLine(state);
}

/**
 * When a read began, as its facts are dated (the contract at the top of `replyset-sending.ts`, 1): "read started at
 * 10:42", the local time, with the date when the read is not from the day `now` is in (#4451).
 */
export const readStarted = (time: number, now: number): string =>
	`read started at ${clockOf(time, now)}`;

/** A time V9 says: the local time, with the date when it is not in the day `now` is in (the contract, 1 and 4). */
export function clockOf(time: number, now: number): string {
	const at = new Date(time);
	const clock = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
	if (at.toDateString() === new Date(now).toDateString()) return clock;
	return `${at.toLocaleDateString(undefined, { dateStyle: 'medium' })}, ${clock}`;
}

/** A count of replies sent, dated by the read it came from (the contract, 1). */
export const sentCount = (sent: number, total: number, when: string): string =>
	`${sent} of ${total} sent · ${when}`;

/** Whether a reply may still be sent (`will_send` in the engine): not sent and of no unknown outcome. */
export const isUnsent = (reply: Pick<ReplyData, 'state'>): boolean =>
	reply.state === 'open' || reply.state === 'failed';

/** Whether `text` is written as Mail counts it, never by JavaScript's `trim` (finding 274). */
export const isWritten = (text: string | null | undefined): boolean => written(text);

/** How many replies are chosen, against `most`, the most one send may name. */
export const chosenWords = (chosen: number, most: number): string =>
	chosen === 0
		? `Choose the replies to send now. Loam shows at most ${most} in one confirmation, so a larger set goes in several`
		: `${chosen} chosen, of at most ${most} at once`;

/** A listed set's row: its state and sent count dated `when`, by the read they came from (the contract, 1). */
export function replySetRowOf(set: ListedReplySet, when: string): ReplySetRow {
	const about = [
		setStateWords(set.state),
		sentCount(set.sentReplies, set.totalReplies, when),
		`${set.readyReplies} of ${set.totalReplies} written`,
		set.story !== null && set.story !== undefined
			? `From story ${set.story}`
			: 'From chosen messages',
		`Account ${set.account}`,
		`Made ${dateOf(set.createdAt)}`,
	]
		.filter(Boolean)
		.join(' · ');
	return { replyset: set.id, title: `Reply set ${set.id}`, about, note: '' };
}

/**
 * A reply's facts, with its state as shown: the engine's, never its content. Its state is dated `when`, by the read it
 * came from, unless it is "Sent", which stays so (the contract, 1).
 */
export function replyFacts(
	reply: ReplyData,
	state: string,
	questions: readonly QuestionData[],
	when: string,
	listed = false
): string[] {
	const facts = [state === 'sent' ? replyStateWords(state) : `${replyStateWords(state)} · ${when}`];
	// While the newest data is a list's read, nothing that depends on the body is said (F7k finding 154).
	if (listed) return facts;
	if (isWritten(reply.content.text))
		facts.push(reply.differs ? 'Differs from your shared text' : 'The same as your shared text');
	else facts.push('No text yet');
	if (reply.author) {
		const how = reply.source === 'edited' ? 'Last edited by' : 'Written by';
		facts.push(`${how} ${writerWords(reply.author)}`);
	}
	const inputs = reply.inputs;
	if (inputs) {
		const parts = [`message ${inputs.message ?? reply.message}`];
		for (const used of inputs.answers ?? []) {
			const now = questions.find((question) => question.id === used.question);
			parts.push(
				now && now.revision !== used.revision
					? `the answer to question ${used.question}, since changed`
					: `the answer to question ${used.question}`
			);
		}
		facts.push(`Written from ${parts.join(', ')}`);
	}
	return facts;
}

/** Writing typed and never saved before Mail sent the set: shown apart, to copy or discard (F7k re-check 12, 88). */
export interface UnsentRow {
	label: string;
	text: string;
}

/** What each Save would submit, Save answers and each reply's, and the note said beside one that would (finding 72). */
export interface Saving {
	answers: boolean;
	replies: number[];
	note: string;
}

/** One question of the set shown, with the answer as typed. */
export interface QuestionRow {
	question: number;
	/** The question as written (content). */
	text: string;
	/** The answer, as typed. */
	answer: string;
	/** Engine facts: whose question it is and who answered it. */
	about: string;
	changed: boolean;
}

/**
 * `question`'s row, with its answer as `typed` (undefined with none) while the set is not `sent`, as on `main`: a draft
 * that is what Mail holds is still shown, since the set shown may be an older read than the one that confirmed it
 * (#4338, finding 87). It is a change to save only when it `differs` from what Mail holds (finding 58). With nothing
 * typed, the answer is the set shown's, Mail's newest accepted read, as every other field is (findings 92 and 96).
 */
export function questionRowOf(
	question: QuestionData,
	typed: string | undefined,
	sent: boolean,
	differs: boolean
): QuestionRow {
	const asked = question.replies?.length ?? 0;
	const shown = typed !== undefined && !sent;
	const changed = shown && differs;
	return {
		question: question.id,
		text: bodyText(question.question),
		answer: shown ? typed : bodyText(question.answer ?? ''),
		about: [
			`Question ${question.id}`,
			asked === 1 ? 'Asked by one person' : `Asked by ${asked} people`,
			question.answeredBy ? `Answered by ${writerWords(question.answeredBy)}` : 'Not answered yet',
		].join(' · '),
		changed,
	};
}

/** One reply of the set shown. */
export interface ReplyRow {
	reply: number;
	/** Who it goes to, the name with its address (content). */
	recipient: string;
	subject: string;
	/** Its text as typed, or as saved. */
	text: string;
	/** Engine facts in the app's words: its state, whether it differs, who wrote it, from what. */
	facts: string[];
	/** Said apart, as a warning: the message it answers asks for replies elsewhere (section 6). */
	warning: string;
	unsent: boolean;
	written: boolean;
	/** Chosen to go now, as Send would name it: never a locked reply (finding 45). */
	chosen: boolean;
	/** Whether the person may choose it now: unsent, not locked, nothing running (finding 205). */
	choosable: boolean;
	/** Being sent, or of unknown outcome, as Mail's read shows it: neither chosen nor edited until Mail says otherwise. */
	locked: boolean;
	editable: boolean;
	changed: boolean;
	/** A draft kept on a reply Mail shows locked: shown apart from Mail's body, said neither sent nor not (77, 108). */
	kept: string;
	/** Whether a draft is kept on it, an empty one included (finding 117). */
	hasKept: boolean;
}

/** What a reply's row is shown from beside the reply itself: its state as shown, and the person's draft and choice. */
export interface ReplyShown {
	state: string;
	locked: boolean;
	/** Being sent or of unknown outcome: a draft on it is kept apart. */
	apart: boolean;
	typed: string | undefined;
	/** Whether the draft differs from what Mail holds (#4338, finding 58): only then is it a change to save. */
	differs: boolean;
	chosen: boolean;
	acting: boolean;
	earlier: boolean;
	facts: string[];
	/** Whether the newest data is a list's read, which proves no body (finding 154). */
	listed: boolean;
}

/** `reply`'s row: sent, a draft on it is kept apart, never shown as its body (the contract, 1 and 7; 141 and 142). */
export function replyRowOf(reply: ReplyData, shown: ReplyShown): ReplyRow {
	const { state, locked, apart, typed, acting } = shown;
	const saved = reply.content.text ?? '';
	const unsent = isUnsent({ state });
	const sent = state === 'sent';
	return {
		reply: reply.reply,
		recipient: who(reply.content.recipient),
		subject: oneLine(reply.content.subject ?? '') || 'No subject',
		// One only a list's read shows sent has its body unread.
		text:
			sent && shown.listed
				? UNREAD_BODY
				: typed !== undefined && !apart && !sent
					? typed
					: bodyText(saved),
		facts: shown.facts,
		warning: reply.replyToDiffers
			? "The message it answers asks for replies at an address other than its sender's: check who it goes to"
			: '',
		unsent,
		written: isWritten(saved),
		chosen: shown.chosen && unsent && !locked,
		// Whether `choose` takes it: its checkbox is disabled otherwise (F7k re-check 31, finding 205).
		choosable: unsent && isWritten(saved) && !locked && !acting,
		locked,
		editable: unsent && !acting && !locked && !shown.earlier,
		// A draft on a reply Mail shows locked is kept, not counted, until it is settled (finding 66).
		changed: typed !== undefined && !apart && !sent && shown.differs,
		kept: apart ? (typed ?? '') : '',
		// An empty draft is a draft: told apart from none, so its Discard shows (finding 117).
		hasKept: apart && typed !== undefined,
	};
}

/** One reply of the preview read for Send, as Loam will show it. */
export interface PreviewRow {
	reply: number;
	to: string;
	subject: string;
	text: string;
	facts: string[];
}

/** The set's facts in the app's words: its counts, `counted` its sent count, the account, its origin and its maker. */
export function aboutSet(set: ReplySetData, counted: string, differs: boolean): string[] {
	const differ = differs ? ` · ${set.differsCount ?? 0} differ from your shared answer` : '';
	return [
		`${set.readyReplies} of ${set.totalReplies} written · ${counted}${differ}`,
		set.account?.address
			? `Sent from ${oneLine(set.account.address)}`
			: `Account ${set.account?.id ?? ''}`,
		set.story !== null && set.story !== undefined
			? `From story ${set.story}`
			: 'From chosen messages',
		`Made by ${writerWords(set.creator)}, at revision ${set.revision}`,
	];
}

/** The preview's replies, as Loam will show them. */
export function previewRowsOf(preview: PartPreview | null): PreviewRow[] {
	return (preview?.replyset.replies ?? []).map((reply) => ({
		reply: reply.reply,
		to: who({ name: reply.content.toName, address: reply.content.to }),
		subject: oneLine(reply.content.subject ?? '') || 'No subject',
		text: bodyText(reply.content.text ?? ''),
		facts: [
			`Reply ${reply.reply}`,
			reply.differs ? 'Differs from your shared text' : 'The same as your shared text',
			...(reply.replyToDiffers ? ['Its message asks for replies elsewhere'] : []),
		],
	}));
}
