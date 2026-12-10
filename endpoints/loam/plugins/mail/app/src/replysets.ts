/**
 * @fileoverview V9, Reply sets (the app's amendment, section 4; job 9; step F7k), apart from its element so a test can
 * drive it with a scripted client. It lists the sets newest first by cursor (`mail-replyset-list`, E1), shows one
 * whole (`mail-replyset-show`): its questions with their answers, its shared text, and every reply with its recipient,
 * `differs`, its author and its inputs, each value from mail or from a writer as content (section 6); it records
 * answers, the shared text and an edited reply by the revision it read (`mail-replyset-update`), and creates a set from
 * a story or from chosen messages, without questions (`mail-replyset-create`, 3.1).
 *
 * Sending is a part send (E2, Q4 (b)): the person chooses which unsent, written replies go now, the view reads
 * `mail-replyset-part-preview` for exactly those and shows it, or its refusal, before Send; it measures the preview
 * against what Loam shows whole (`ceiling.ts`) and refuses Send in the view past it, saying to send fewer at a time;
 * and Send calls the held `mail-replyset-part-send` with the `replyset`, `revision`, `createdAt` and `replies` that
 * preview read.
 * A send's own result is said once, as Mail reported it, and the set is read again: the replies' states in that read
 * say what went. The set is then `partial` and the rest can be sent later. The view never calls `mail-replyset-send`,
 * and every send it makes names `replies`.
 *
 * Mail's engine is the guard, not the view (revision fencing, F7k re-check 9): a part send goes only at the revision it
 * was asked at, and every save, and every send that delivers anything, raises it. How a send went is never worked out
 * here: each reply's state and the set's counts come from Mail's newest read, dated by when that read began (the
 * contract in `replyset-sending.ts`, F7k re-check 40). While Loam's question waits, Save and Send stay, Save saying that it
 * cancels that send, and Cancel this send raises the revision with no edit (`mail-replyset-update` of the shared text
 * as saved). What the person typed keeps the revision it was typed on, so a Save after the set moved is told of the
 * conflict.
 */

export * from './replyset-exports.js';

import { mostNamedReplies } from './ceiling.js';
import type { Explained } from './errors.js';
import type { MailClient } from './reply.js';
import { attemptOf, previewAnswer, updateAnswer } from './replyset-answers.js';
import { previewAgrees, sameReplies } from './replyset-checks.js';
import type { PartPreview, ReplyData, ReplySetData } from './replyset-data.js';
import { type Draft, madeOn, ReplySetDrafts } from './replyset-drafts.js';
import { ReplySetList } from './replyset-list.js';
import {
	ASKING_TEXT,
	CANCELLED_TEXT,
	CHANGED_TEXT,
	cancelUnreadNotice,
	conflictNotice,
	EARLIER_NOTE,
	replacedNotice,
} from './replyset-notices.js';
import {
	cancelTextFor,
	earlierUnknown,
	resultNotice,
	saveNoteFor,
	sendRefusal,
	unusablePreview,
	WAITING_TEXT,
} from './replyset-outcome.js';
import { datingBy, laterBy, makeSet, readSet } from './replyset-reads.js';
import { type AskedOn, holds, type Ticket, ticketOf } from './replyset-result.js';
import { Recovery, RunningActions } from './replyset-running.js';
import { CopySaid } from './replyset-said.js';
import { type Begun, type Question, questionIn, ReplySetSending } from './replyset-sending.js';
import type { Field } from './replyset-unknown.js';
import {
	aboutSet,
	chosenWords,
	clockOf,
	isUnsent,
	isWritten,
	type PreviewRow,
	previewRowsOf,
	type QuestionRow,
	questionRowOf,
	type ReplyRow,
	type ReplySetRow,
	readStarted,
	replyFacts,
	replyRowOf,
	replySetRowOf,
	type Saving,
	sentCount,
	setStateWords,
	type UnsentRow,
} from './replyset-words.js';
import { bodyText, oneLine } from './text.js';

export type ReplySetsMode = 'list' | 'set';

/** After its own Send or Cancel, V9 reads what is on screen again at these times, in milliseconds (the contract, 3). */
export const FOLLOW_UP_MS = [2_000, 10_000, 30_000];

/** V9's state, reads and actions. */
export class ReplySetsView {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Counts what V9 shows: opening the list or a set starts anew, and an older read is dropped. */
	#epoch = 0;
	/** The latest action begun, so only it lets its progress words go. */
	#action = 0;
	/** Each action running, by the set it began on and the set it writes to (#4466, findings 322 and 33). */
	readonly #running = new RunningActions();
	/** Whether Loam has told this V9 which of its inbox questions still wait (#4358). */
	readonly #recovery: Recovery;
	/** The set V9 opened last, so a read the checks accepted is shown in its place (finding 49). */
	#shownId: number | null = null;
	#open = false;
	/** Mail's reads of each set, dated, and the questions V9 raised (the contract in `replyset-sending.ts`). */
	readonly #sending: ReplySetSending;
	/** The list's rows and paging (`replyset-list.ts`). */
	readonly #list: ReplySetList;
	/** When a read of what is shown last failed, until one succeeds: said beside the dated facts (the contract, 3). */
	#unreached: number | null = null;
	readonly #later: (ms: number, run: () => void) => void;
	/** A command's own result, the attempt a refusal named and the preview's ceiling, each of its copy (`replyset-said.ts`). */
	readonly #said = new CopySaid();
	/** The notice a failed read of the set left, let go once a newer read of it is accepted (findings 56 and 61). */
	#readFailure: Explained | null = null;
	readonly #now: () => number;
	readonly #dating = datingBy(() => this.#now()); // Refusals dated by their answers (295, 296).
	/** What the last action did, in the person's words. */
	#note = '';
	/** The progress words of the action under way, "Saving the reply" and the like. */
	#doing = '';
	/** What the person typed on the set shown, each draft's base revision, and each conflict not yet shown (147). */
	readonly #drafts = new ReplySetDrafts();
	#saving: Saving = { answers: false, replies: [], note: '' };
	/** The field the last "saved" was said for: let go once that field changes (finding 98). */
	#savedNote: { draft: 'set' | number; text: string } | null = null;
	readonly #chosen = new Set<number>();
	/** The revision, copy and replies the preview shown was read for. */
	#previewed: { revision: number; createdAt?: number; replies: number[]; at: number } | null = null;

	mode: ReplySetsMode = 'list';
	loading = false;
	notice: Explained | null = null;
	/** The set shown, as the engine last returned it. */
	set: ReplySetData | null = null;
	/** Whether a set is being created: a second Start waits for it (`create`). */
	creating = false;
	/** The preview read for Send, as Loam will show it. */
	preview: PartPreview | null = null;

	constructor(
		client: MailClient,
		changed: () => void = () => {},
		now: () => number = Date.now,
		later: (ms: number, run: () => void) => void = laterBy
	) {
		this.#client = client;
		this.#changed = () => {
			this.#showUnknown(); // After typing, a Save's outcome, a read: one derivation (findings 304, 311 and 316).
			changed();
		};
		this.#now = now;
		this.#later = later;
		this.#sending = new ReplySetSending(now);
		this.#list = new ReplySetList(client, this.#sending, this.#dating);
		this.#recovery = new Recovery(client, this.#sending, this.#changed);
	}

	/** Why Loam could not show the chosen send to confirm it (5.3, Q4 (b)), or the preview's refusal. */
	get ceiling(): Explained | null {
		return this.#said.ceiling;
	}

	/** Whether the list has a next page. */
	get more(): boolean {
		return this.#list.more;
	}

	/** When a read began, as V9 dates what it shows (the contract, 1). */
	#when(time: number | null): string {
		return time === null ? 'from an earlier read' : readStarted(time, this.#now());
	}

	/** Whether the list is empty as a successful read showed it, never because a read failed (finding 271). */
	get empty(): boolean {
		return (
			this.mode === 'list' && this.#list.read && this.#list.listed.length === 0 && !this.loading
		);
	}

	get rows(): ReplySetRow[] {
		return this.#list.listed.map((listed) => {
			// From the store: the newest data of the set, dated by the read it came from (the contract, 1 and 2).
			const set = this.#sending.listedAs(listed);
			const row = replySetRowOf(set, this.#when(this.#sending.shownAt(set.id)));
			// A question V9 raised and still holds is said on its row, and nothing else of a send (the contract, 5).
			return this.#sending.questions(set.id).length > 0 ? { ...row, note: WAITING_TEXT } : row;
		});
	}

	/** The questions of the set shown, each with its answer as typed. */
	get questions(): QuestionRow[] {
		// Typed on an earlier copy of the set, a draft is shown apart until the person chooses (finding 268).
		return (this.set?.content.questions ?? []).map((question) => {
			const typed = this.#earlier ? undefined : this.#drafts.answers.get(question.id);
			// Changed only while it differs from what Mail holds, compared as an open of another set compares it (58).
			const differs = typed !== undefined && this.#differsOn(`answer ${question.id}`, typed);
			return questionRowOf(question, typed, this.#sent, differs);
		});
	}

	/**
	 * The shared text, as typed, or as saved with invisible characters shown as visible escapes (section 6); as saved once
	 * Mail shows the set sent, what was typed being shown apart (`unsent`). As saved is as the set shown has it, the newest
	 * accepted read, from which every field is shown (#4338, findings 92 and 96).
	 */
	get shared(): string {
		return this.#drafts.shared !== null && !this.#sent && !this.#earlier
			? this.#drafts.shared
			: bodyText(this.set?.content.sharedText ?? '');
	}

	/** Whether the shared text was typed: a value typed back to the saved one is let go (`typed`). */
	get sharedChanged(): boolean {
		const shared = this.#drafts.shared;
		return shared !== null && !this.#sent && !this.#earlier && this.#differsOn('shared', shared);
	}

	/** Whether the draft on `field` differs from what Mail holds: Save and send review count only those (#4338, 58). */
	#differsOn(field: Field, value: string): boolean {
		return this.#drafts.differsOn(field, value, this.#saved());
	}

	/**
	 * Whether what is typed was typed on another copy of the set shown than the one Mail now has under its id (a
	 * different `createdAt`, as after a restore of Mail's database): it is kept apart, Save off, until the person uses it
	 * on this copy or discards it (F7k re-check 41, finding 268).
	 */
	get #earlier(): boolean {
		return this.#drafts.earlier(this.#copy);
	}

	/** The copy of the drafts' set shown: with none shown, as when its read failed, the newest read's (#4453, 18). */
	get #copy(): number | undefined {
		const id = this.#drafts.replyset;
		return this.set?.createdAt ?? (id === null ? undefined : this.#sending.copyOf(id));
	}

	/** Whether the person must choose what to do with writing typed on an earlier copy of the set (finding 268). */
	get earlier(): boolean {
		return this.#earlier;
	}

	/** Whether the writing from an earlier copy can be used on a copy shown now: never with no set read (finding 31). */
	get canUseEarlier(): boolean {
		return this.#earlier && this.set?.createdAt !== undefined;
	}

	/** The person uses what they typed on an earlier copy of the set on the one shown now, its revision their base. */
	useEarlier(): void {
		const set = this.set;
		if (!set || this.acting || !this.canUseEarlier) return;
		this.#drafts.useOn(set); // Writing without a place on it is kept apart (#4453, finding 279).
		this.#keepSent(set); // A draft on a reply it shows sent moves apart at once, as after any read.
		this.#changed();
	}

	/** Whether Mail's newest read shows the whole set sent: it takes no change (finding 84). */
	get #sent(): boolean {
		return this.state === 'sent';
	}

	/**
	 * Drafts on what Mail has sent, kept apart for the person to compare, copy or discard, never dropped by a read (the
	 * draft rule): the shared text and answers typed once the set is sent (finding 88), and each reply's draft once Mail
	 * shows that reply sent. Worded neutrally: a Save whose answer was lost may or may not have saved it.
	 */
	get unsent(): UnsentRow[] {
		if (this.#earlier) return this.#drafts.earlierRows();
		const proven = (reply: number) => this.#provenSent(reply);
		return [
			...this.#drafts.unsentRows(proven, this.#sent, !this.#keptUnnamed, this.#copy),
			...this.#drafts.strays(this.#copy),
		];
	}

	/** What the writing kept apart is said with: sent only while the newest read names its reply (finding 207). */
	get unsentNote(): string {
		return this.#earlier ? EARLIER_NOTE : this.#drafts.unsentNote(this.#keptUnnamed, this.#copy);
	}

	/**
	 * Whether the newest read names no reply of the writing kept apart: a newer read of the list, which names no reply,
	 * that does not show the whole set sent (F7k re-checks 31 and 33, findings 207 and 220).
	 */
	get #keptUnnamed(): boolean {
		const id = this.set?.id ?? this.#drafts.replyset;
		if (id === null) return false;
		return this.#sending.listNewer(id) && !this.#sending.listSent(id);
	}

	/**
	 * Discards the draft kept on a reply Mail shows being sent or of unknown outcome: the person's own choice, that draft
	 * alone. How its send went is still settled apart, on the Inbox page (finding 111).
	 */
	discardKept(reply: number): void {
		// Not while what is typed waits from an earlier copy: its row is not shown here (#4453, review 8).
		if (this.acting || this.#earlier || !this.#apart(reply)) return;
		if (this.#drafts.discardKept(reply)) this.#changed();
	}

	/** Whether the store shows `reply` of the set shown sent, from a read of the set or of the list. */
	#provenSent(reply: number): boolean {
		// From the drafts' own set, so the writing kept shows without a read of the set (finding 158).
		const id = this.set?.id ?? this.#drafts.replyset; // Never another copy's (#4453, 18).
		return id !== null && !this.#earlier && this.#sending.stateOf(id, reply, '') === 'sent';
	}

	/** Discards the writing kept apart once the set was sent: the person's own choice (finding 88). */
	discardUnsent(): void {
		if (this.acting || this.unsent.length === 0) return;
		if (this.#earlier) {
			this.#drafts.discardEarlier(); // As shown, the person's own choice (268); nothing unshown goes (#4453, 280).
			this.#changed();
			return;
		}
		this.#drafts.discardUnsent((reply) => this.#provenSent(reply), this.#sent);
		this.#changed();
	}

	/**
	 * Whether anything typed is not saved: Send waits until it is, so what goes is what the person sees. Text kept on a
	 * reply Mail shows locked is not counted: it waits until that reply is settled (finding 66).
	 */
	get unsaved(): boolean {
		return (
			this.sharedChanged ||
			this.questions.some((question) => question.changed) ||
			this.replies.some((reply) => reply.changed)
		);
	}

	get writing(): number | null {
		// What another set's opening would let go, asked about first (#4338).
		return this.#drafts.writing(this.#saved(), this.#sent, this.#beside);
	}

	/** Whether the writing is only kept apart beside replies Mail sent (#4338, finding 43). */
	get apart(): boolean {
		return this.#drafts.apart(this.#saved(), this.#sent, this.#beside);
	}

	/**
	 * Whether a draft on `reply` of the drafts' set is kept apart: shown beside it, being sent or of unknown outcome (80),
	 * or on one the store shows sent, read while the list is open, before `keepSent` moves it (finding 89).
	 */
	readonly #beside = (reply: number): boolean =>
		this.#provenSent(reply) ||
		(this.set !== null && this.set.id === this.#drafts.replyset && this.#apart(reply));

	/** Mail's newest accepted read of the drafts' set, which the guard compares them with (`ReplySetSending.held`). */
	#saved(): ReplySetData | null {
		const id = this.#drafts.replyset;
		return id === null ? null : this.#sending.held(id);
	}

	/** Whether what Mail holds of the drafts' set is not known (#4338, 51), as while the list is ahead of its read (84). */
	get unknown(): boolean {
		const id = this.#drafts.replyset;
		return !this.#drafts.baseline.known || (id !== null && this.#sending.listAhead(id));
	}

	/** The set a Save, Send or Cancel writes to while the drafts are on it: an open erasing them waits (#4338, 88). */
	get working(): number | null {
		return this.#running.writing(this.#drafts.replyset);
	}

	/** Whether Mail may already have saved the writing: a lost Save's field still as submitted (#4338, finding 31). */
	get uncertain(): boolean {
		return this.#drafts.uncertain;
	}

	/**
	 * The newest accepted read of the set shown: its state and counts are said from it, while drafts keep their values and
	 * the revisions they were typed on (finding 82).
	 */
	get #newest(): ReplySetData | null {
		const set = this.set;
		return set ? (this.#sending.latest(set.id)?.data ?? set) : null;
	}

	/** The set's facts as the store's newest data has them: a newer read of the list gives its state and counts (139). */
	get #shownData(): ReplySetData | null {
		const set = this.set;
		return set ? (this.#sending.shownData(set.id) ?? set) : null;
	}

	/** The set's state in Mail's newest accepted read, of the set or of the list. */
	get state(): string {
		return this.#shownData?.state ?? '';
	}

	/** Whether any of Loam's questions for the set waits at the revision it is still at: Save then cancels it (finding 73). */
	get waiting(): boolean {
		return this.#waitingHere.length > 0;
	}

	/** What each Save would submit, the same value until that changes: a Save with nothing has no note (finding 72). */
	get saving(): Saving {
		if (this.#earlier) {
			const off = { answers: false, replies: [], note: '' };
			if (JSON.stringify(off) !== JSON.stringify(this.#saving)) this.#saving = off;
			return this.#saving;
		}
		const answers = this.sharedChanged || this.questions.some((question) => question.changed);
		const replies = this.replies
			.filter((row) => row.changed && row.editable)
			.map((row) => row.reply);
		const next = { answers, replies, note: this.saveNote };
		if (JSON.stringify(next) !== JSON.stringify(this.#saving)) this.#saving = next;
		return this.#saving;
	}

	/** Said beside Save (`saveNoteFor`): a set open or partial in the newest accepted read may hold a send (#4358). */
	get saveNote(): string {
		return saveNoteFor(this.#waitingHere, this.#recovery.mayWait(this.set && this.state));
	}

	/** Cancel's own words, naming every reply the questions it fences name (`cancelTextFor`). */
	get cancelText(): string {
		return cancelTextFor(this.#waitingHere);
	}

	/** The questions V9 raised for the set shown and still holds (the contract, 5). */
	get #waitingHere(): Question[] {
		return this.set ? this.#sending.questions(this.set.id) : [];
	}

	/**
	 * Cancel this send (the contract, 6): only while V9 holds a question for the set, and the newest read, the set's own,
	 * shows it at that question's revision with no reply `sending` or `unknown`, whatever is typed: it submits the saved
	 * shared text, never a draft. The revision is raised with no edit, so confirming that question sends nothing.
	 */
	get canCancel(): boolean {
		return !!this.set && !this.acting && this.#sending.cancellable(this.set.id);
	}

	/**
	 * Whether Check again is offered: always, on the list and on the set opened, by its id even when no read of it
	 * succeeded (the contract, 3; findings 194 and 195).
	 */
	get canRecheck(): boolean {
		return this.#open && (this.mode === 'list' || this.#openedId !== null);
	}

	/** The set V9 is open on, by the id it was opened with until a read of it succeeds (finding 194). */
	get #openedId(): number | null {
		return this.set?.id ?? this.#shownId;
	}

	/**
	 * What the rows of questions and replies show apart from typing: the element takes them again only when it changes,
	 * so a keystroke never replaces the field it was typed in, and a save that clears an edit shows the saved value as
	 * shown, its invisible characters escaped (finding 11). Each opening of the set takes them again, so an editor built
	 * anew, as after the Inbox page, shows the drafts kept, what Save submits (finding 86).
	 */
	get rowsKey(): string {
		const set = this.set;
		return JSON.stringify([
			this.#epoch,
			set?.id,
			set?.revision,
			set?.createdAt, // Another copy under the id, even at its revision, is taken again (#4453, finding 284).
			this.acting,
			this.#drafts.cleared,
			this.#earlier,
			this.questions.map(({ answer: _answer, changed: _changed, ...rest }) => rest),
			// A row that cannot be typed in is taken again when its text changes, as one Mail shows sent (finding 76).
			this.replies.map(({ text, changed: _changed, ...rest }) =>
				rest.editable ? rest : { ...rest, text }
			),
		]);
	}

	/** A reply's state as shown: Mail's, in the newest accepted read of the set (findings 19, 26 and 27). */
	#stateOf(reply: ReplyData): string {
		return this.set ? this.#sending.stateOf(this.set.id, reply.reply, reply.state) : reply.state;
	}

	/**
	 * Whether Mail's newest read shows a reply being sent or of unknown outcome: the one thing that locks it, and a draft
	 * on it is kept apart (the contract, 7).
	 */
	#apart(reply: number): boolean {
		const shown = this.set?.replies.find((each) => each.reply === reply);
		const state = shown ? this.#stateOf(shown) : '';
		return state === 'sending' || state === 'unknown';
	}

	/** The replies of the set shown, each by its state as shown; what is typed in one is kept as text alone. */
	get replies(): ReplyRow[] {
		const set = this.set;
		if (!set) return [];
		const newest = this.#sending.latest(set.id);
		const listed = this.#sending.listNewer(set.id);
		// Each reply's state is dated by the set's own newest read, the one that names it (the contract, 1).
		const when = this.#when(newest?.time ?? null);
		return set.replies.map((each) => {
			const state = this.#stateOf(each);
			const apart = this.#apart(each.reply);
			// One Mail shows sent, being sent or of unknown outcome is shown as the newest accepted read has it: the body to
			// check in Sent is Mail's, and a draft kept on it is shown apart (findings 76 and 77).
			const reply =
				((state === 'sent' || apart) &&
					newest?.data.replies.find((one) => one.reply === each.reply)) ||
				each;
			const typed = this.#earlier ? undefined : this.#drafts.edits.get(reply.reply);
			return replyRowOf(reply, {
				state,
				locked: apart,
				apart,
				typed,
				// Changed only while it differs from what Mail holds, compared as an open of another set compares it (58).
				differs: typed !== undefined && this.#differsOn(`reply ${reply.reply}`, typed),
				chosen: this.#chosen.has(reply.reply),
				acting: this.acting,
				earlier: this.#earlier,
				facts: replyFacts(reply, state, set.content.questions ?? [], when, listed),
				listed,
			});
		});
	}

	/** The replies chosen to go now that may still go, in the set's order (the contract, 7). */
	get chosen(): number[] {
		return (this.set?.replies ?? [])
			.filter(
				(reply) =>
					this.#chosen.has(reply.reply) &&
					isWritten(reply.content.text ?? '') &&
					!this.#apart(reply.reply) &&
					isUnsent({ state: this.#stateOf(reply) })
			)
			.map((reply) => reply.reply);
	}

	/** The most replies one send may name for Loam to show it whole, with the set's sent ones beside them. */
	get most(): number {
		const set = this.set;
		return mostNamedReplies(
			set ? set.replies.filter((reply) => !isUnsent({ state: this.#stateOf(reply) })).length : 0
		);
	}

	/** The set's facts in the app's words: its counts, the account it answers from, where it came from, its maker. */
	get about(): string[] {
		const set = this.#shownData;
		if (!set) return [];
		// The newest read's count, the list's when newer, dated by that read (the contract, 1 and 2; finding 142).
		const listed = this.#sending.listNewer(set.id);
		const sent = listed
			? set.sentReplies
			: set.replies.filter((reply) => this.#stateOf(reply) === 'sent').length;
		const counted = sentCount(sent, set.totalReplies, this.#when(this.#sending.shownAt(set.id)));
		// A list's read gives no difference count: none is said from an older read of the set (finding 160).
		return aboutSet(set, counted, !listed);
	}

	/** How many replies are chosen, against the most one send may name. */
	get chosenLine(): string {
		return chosenWords(this.chosen.length, this.most);
	}

	/** The preview's replies, as Loam will show them. */
	get previewRows(): PreviewRow[] {
		return previewRowsOf(this.preview);
	}

	/**
	 * The recipients already sent to, as the preview lists them (content): only while the newest read, the set's own,
	 * shows it at the preview's revision (F7k re-check 32, finding 213).
	 */
	get previewSent(): string[] {
		const id = this.set?.id;
		const previewed = this.#previewed;
		const latest = id === undefined ? undefined : this.#sending.latest(id);
		if (!latest || !previewed || this.#sending.listNewer(latest.data.id)) return [];
		if (latest.revision !== previewed.revision || latest.data.createdAt !== previewed.createdAt)
			return [];
		return (this.preview?.replyset.content.alreadySent ?? []).map((address) => oneLine(address));
	}

	/** Whether Send may be pressed: a preview read for what is chosen now, within what Loam shows, nothing unsaved. */
	get canSend(): boolean {
		const set = this.set;
		const previewed = this.#previewed;
		return (
			!!set &&
			!!this.preview &&
			!!previewed &&
			this.ceiling === null &&
			!this.acting &&
			!this.unsaved &&
			previewed.revision === set.revision &&
			previewed.createdAt === set.createdAt &&
			sameReplies(previewed.replies, this.chosen) &&
			this.#previewFits() === true
		);
	}

	/**
	 * Whether the preview agrees with Mail's newest read of the set at its revision (F7k re-check 36, finding 239): null
	 * while there is no such read, false when a reply's recipient, subject or body differs.
	 */
	#previewFits(): boolean | null {
		const set = this.set;
		const latest = set ? this.#sending.latest(set.id) : undefined;
		if (!set || !this.preview || !latest || this.#sending.listNewer(set.id)) return null;
		const previewed = this.#previewed; // Of the same copy and revision alone (#4453).
		if (latest.revision !== previewed?.revision || latest.data.createdAt !== previewed.createdAt)
			return null;
		return previewAgrees(this.preview, latest.data);
	}

	/**
	 * What the last action did, or how the set shown stands, in the person's words: a question V9 raised and holds, then
	 * the set's state, dated by its read, and when a read of Mail last failed since (the contract, 1, 3 and 5).
	 */
	get outcome(): string {
		// The list's heading says only what was done there: a set's status is on its row (finding 132).
		const set = this.mode === 'set' && !this.#note ? this.set : null;
		const state = set
			? `${setStateWords(this.state)} · ${this.#when(this.#sending.shownAt(set.id))}`
			: '';
		const unreached =
			this.#unreached === null
				? ''
				: `Couldn’t refresh at ${clockOf(this.#unreached, this.#now())}`;
		return [this.#note, set && this.waiting ? WAITING_TEXT : '', state, unreached]
			.filter(Boolean)
			.join('. ');
	}

	/** Loam said these questions were answered: each V9 raised is let go (the contract, 5). */
	answered(notifications: readonly string[]): void {
		this.#sending.answered(notifications);
		this.#changed();
	}

	/** Check again: what is shown is read once more. Nothing is sent (the contract, 3). */
	async recheck(): Promise<void> {
		if (!this.canRecheck || this.acting) return;
		await this.refresh();
	}

	/** After V9's own Send or Cancel begun at `epoch`: read again at `FOLLOW_UP_MS`, while that editor stays (3, 319). */
	#followUp(epoch: number): void {
		for (const ms of FOLLOW_UP_MS)
			this.#later(ms, () => {
				// Out of the page, the element's gate parks the read until it is back (#4338, findings 85 and 90).
				if (epoch === this.#epoch) void this.refresh();
			});
	}

	/**
	 * Cancel this send: the shared text saved again as it is, which raises the revision with no edit, so Loam's question,
	 * asked at the old revision, can send nothing (re-check 9). A set changed meanwhile has already done so.
	 */
	async cancelSend(): Promise<void> {
		const set = this.set;
		if (!set || !this.canCancel) return;
		const epoch = this.#epoch;
		// Rebased and said cancelled by `#update`, only in this set's editor (findings 123, 196 and 203; re-check 51).
		await this.#update(
			{ ...madeOn(set, set.createdAt), sharedText: set.content.sharedText ?? '' },
			'Cancelling the send',
			true
		);
		this.#followUp(epoch);
	}

	/** Opens `replysets`: its first page. */
	async openList(): Promise<void> {
		const epoch = this.#enter('list');
		this.#list.clear();
		this.#changed();
		await this.#readList(epoch);
	}

	/** Opens `replyset/<id>`: the set whole. */
	async openSet(replyset: number): Promise<void> {
		// What is typed on this same set, a draft on a reply of unknown outcome among it, is kept with the revision it was
		// typed on across a visit elsewhere, such as the Inbox page (findings 52 and 66).
		// Never a copy the store no longer keeps, as once the list or a refusal showed another under the id (#4453).
		const copy = this.#sending.copyOf(replyset);
		const kept =
			this.#shownId === replyset &&
			this.set?.id === replyset &&
			this.#drafts.typing &&
			copy === this.set.createdAt;
		// Every draft, and the writing kept apart, stays across reopening the same set: only another set lets it go (103).
		const same = this.#shownId === replyset;
		const epoch = this.#enter('set');
		this.#shownId = replyset;
		// Kept, it shows Mail's newest accepted read whole, as any read the editor takes, its drafts keeping their text and
		// base: so each row's body, facts and send eligibility come from one read (#4338, findings 92 and 96).
		if (!kept) this.set = null;
		else this.#showRead();
		if (!same) this.#forget(replyset);
		// The copy Mail's newest read or refusal showed, even if this read fails: another's state goes now (finding 32).
		else this.#toCopy({ id: replyset, createdAt: copy });
		this.#changed();
		void this.#recovery.ask();
		try {
			await this.#read(epoch, replyset);
			// A conflict a Save met, or its lost answer, while the person was elsewhere is shown on reopening (147, 156).
			if (epoch === this.#epoch) this.#showConflicts();
		} finally {
			this.#release(epoch);
		}
	}

	/** Leaves V9: a read in flight drops its result, and a send whose preview is still read is never asked. */
	close(): void {
		this.#epoch++;
		this.#open = false;
		this.loading = false;
		this.notice = null;
		this.#changed();
	}

	/**
	 * Reads V9 again (M45): the list, or the set, whatever is typed: a read never replaces a draft, and a reply Mail shows
	 * locked shows Mail's body with the draft apart (F7k re-check 12, finding 87).
	 */
	async refresh(): Promise<void> {
		if (!this.#open || this.acting) return;
		if (this.mode === 'set') void this.#recovery.ask(); // Until Loam answers usably (#4358).
		const epoch = this.#epoch;
		// The set being opened is read too: a read begun later than its opening's is newer (finding 49).
		const shown = this.set?.id ?? this.#shownId;
		if (this.mode === 'list') await this.#readList(epoch);
		else if (shown !== null) await this.#read(epoch, shown);
		if (epoch === this.#epoch && !this.acting) this.#showConflicts();
		this.#changed();
	}

	/** Retry, for a refusal that offers it: the read that failed. What the person typed is kept. */
	async retry(target?: number): Promise<void> {
		if (this.acting) return;
		this.notice = null;
		if (this.mode === 'list') {
			// The rows a read accepted stay while the list is read again: a failed read never empties it (finding 271).
			await this.#readList(this.#epoch);
			this.#changed();
			return;
		}
		const replyset = this.set?.id ?? target;
		if (replyset === undefined) return;
		if (!this.set) {
			await this.openSet(replyset);
			return;
		}
		// A read never replaces a draft, so Retry reads whatever is typed: saving first could cancel a waiting send (94).
		const ticket = this.#ticket();
		await this.#read(ticket.epoch, replyset);
		if (this.#holds(ticket)) this.#showConflicts(); // Never another editor's (re-check 51).
		this.#changed();
	}

	/** The next page of the list. */
	async next(): Promise<void> {
		if (this.loading || !this.#list.paged || this.mode !== 'list') return;
		const epoch = this.#epoch;
		const token = this.#list.claim();
		this.loading = true;
		this.#changed();
		try {
			const read = await this.#list.next(token, () => epoch === this.#epoch);
			if (read && 'failure' in read) this.notice = read.failure;
		} finally {
			if (epoch === this.#epoch && this.#list.owns(token)) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/** The shared text the person typed: refused once Mail shows the set sent, as no save can change it (finding 84). */
	typeShared(value: string): void {
		if (!this.set || this.acting || this.state === 'sent' || this.#earlier || this.shared === value)
			return;
		this.#type('set', 'shared', value, this.set.content.sharedText);
	}

	typeAnswer(question: number, value: string): void {
		const set = this.set;
		if (!set || this.acting || this.state === 'sent' || this.#earlier) return;
		const saved = set.content.questions?.find((each) => each.id === question)?.answer;
		this.#type('set', `answer ${question}`, value, saved);
	}

	/** A reply's text the person typed: refused for one sent, or one Mail shows being sent or of unknown outcome. */
	typeReply(reply: number, value: string): void {
		const row = this.replies.find((each) => each.reply === reply);
		if (!row?.editable) return;
		const saved = this.set?.replies.find((each) => each.reply === reply)?.content.text;
		this.#type(reply, `reply ${reply}`, value, saved);
	}

	/**
	 * A keystroke of `value` on `field` of `draft`, kept as the drafts' keystroke rule says (`ReplySetDrafts.type`), `shown`
	 * the field as the set shown has it. Then the preview no longer stands, and once nothing typed is left unsaved, the
	 * newest accepted read of the set is shown at once, so no part of it stays on an older revision (finding 54).
	 */
	#type(draft: Draft, field: Field, value: string, shown: string | null | undefined): void {
		this.#drafts.baseline.typed();
		// A read in flight still lands: it never replaces a draft, and Mail's states it brings lock a reply (finding 93). A
		// draft begun now keeps the revision shown.
		if (this.set) this.#drafts.begin(draft, this.set.revision, this.set.createdAt);
		// The field said saved changes again: that is no longer so (finding 98).
		if (this.#savedNote?.draft === draft && this.#note === this.#savedNote.text) this.#note = '';
		this.#drafts.type(field, value, this.#saved(), shown);
		this.#drafts.prune();
		this.#clearPreview();
		this.#showNewest();
		this.#changed();
	}

	/** Once nothing typed is unsaved, the newest accepted read of the set is shown at once (findings 54 and 81). */
	#showNewest(): void {
		const newest = this.#newest;
		if (newest && newest !== this.set && !this.unsaved) this.#apply(newest);
	}

	/** Whether V9 is open on `replyset`'s editor now. */
	#showing(replyset: number): boolean {
		return this.#open && this.mode === 'set' && this.#shownId === replyset;
	}

	/** Shows the newest accepted read of the set shown, whatever is typed: each draft keeps its text and base (150). */
	#showRead(): void {
		const newest = this.#newest;
		if (newest && this.set?.id === newest.id && newest !== this.set) this.#apply(newest);
	}

	/**
	 * Shows the conflicts the drafts met, once the set shown is the newest accepted read: only then does each such draft's
	 * base move to it, whatever the person opened since the Save (finding 147).
	 */
	#showConflicts(): void {
		const set = this.set;
		// Its own set's (315), and never over writing from an earlier copy, which waits for the person's choice (#4453).
		if (!set || !this.#showing(set.id) || set.id !== this.#drafts.replyset || this.#earlier) return;
		if (set !== (this.#sending.latest(set.id)?.data ?? set) || !this.#drafts.shown(set.revision))
			return;
		this.notice = conflictNotice(this.#drafts.conflictAt, this.#dating.clock);
	}

	/** The one derivation of the lost Saves' notice, in the editor open on their set (`slot`; 304, 311 and 316). */
	#showUnknown(): void {
		const set = this.set;
		// Never over writing from an earlier copy, nor a Save's typed on another copy (#4453, findings 30 and 40).
		const here =
			!!set && this.#showing(set.id) && set.id === this.#drafts.replyset && !this.#earlier;
		this.notice = this.#drafts.unknown.slot(this.notice, here, set?.createdAt);
	}

	/** The ticket of a command starting now (`replyset-result.ts`; F7k re-check 51). */
	#ticket(): Ticket {
		return ticketOf(this.#epoch, this.set);
	}

	/** Whether the editor is still the one `ticket` was for, `exact` at its revision too (findings 315 and 319 to 321). */
	#holds(ticket: Ticket, exact = false): boolean {
		const shown = ticket.replyset !== null && this.#showing(ticket.replyset) ? this.set : null;
		return holds(ticket, this.#epoch, shown, exact);
	}

	/**
	 * Whether the answer to a command begun with `ticket` is said in the editor now, the preview's and Send's one rule (the
	 * copy rule, the app's amendment, 5): of the copy it was asked on, while the editor holds `ticket`, `exact` at its
	 * revision too (a send's own result is said once at any revision, the contract, 4); naming another copy, `made`, while
	 * the store holds that copy and the same editor is open on the set, whatever copy is shown (#4453, 39, 45 and 54).
	 */
	#saidHere(ticket: Ticket, made: number | undefined, exact: boolean): boolean {
		const { epoch, replyset } = ticket;
		if (made === ticket.createdAt || replyset === null) return this.#holds(ticket, exact);
		return (
			epoch === this.#epoch && this.#showing(replyset) && this.#sending.copyOf(replyset) === made
		);
	}

	/**
	 * Chooses a reply to go now, or not: only an unsent one the newest read does not lock (the contract, 7). The preview
	 * read before no longer stands.
	 */
	choose(reply: number, on: boolean): void {
		const row = this.replies.find((each) => each.reply === reply);
		if (!row?.unsent || this.acting || (on && (!row.written || this.#apart(reply)))) return;
		if (on) this.#chosen.add(reply);
		else this.#chosen.delete(reply);
		this.#clearPreview();
		this.#changed();
	}

	/** Chooses the next unsent, written replies, as many as Loam shows at once (Q4 (b)). */
	chooseNext(): void {
		if (this.acting) return;
		this.#chosen.clear();
		const most = this.most;
		for (const row of this.replies) {
			if (this.#chosen.size >= most) break;
			if (row.unsent && row.written && !this.#apart(row.reply)) this.#chosen.add(row.reply);
		}
		this.#clearPreview();
		this.#changed();
	}

	clearChosen(): void {
		if (this.acting) return;
		this.#chosen.clear();
		this.#clearPreview();
		this.#changed();
	}

	/** Saves the shared text and the answers typed, in one change by the revision read. */
	async saveSet(): Promise<boolean> {
		const set = this.set;
		if (!set || this.acting) return false;
		if (this.#earlier) return this.#refuseEarlier();
		// By the revision the typing was done on, never one a read moved it to (findings 64 and 71).
		const revision = this.#drafts.bases.get('set') ?? set.revision;
		const input: Record<string, unknown> = madeOn(set, this.#drafts.copy(set), revision);
		if (this.sharedChanged) input.sharedText = this.#drafts.shared;
		const answers = this.questions
			.filter((question) => question.changed)
			.map((question) => ({ question: question.question, answer: question.answer }));
		if (answers.some((each) => !isWritten(each.answer))) {
			this.notice = { code: 'EMPTY_ANSWER', text: 'An answer cannot be empty', offer: 'none' };
			this.#changed();
			return false;
		}
		if (answers.length > 0) input.answers = answers;
		if (!('sharedText' in input) && !('answers' in input)) {
			// Nothing to save: the rows are still shown again from the saved values (finding 18).
			this.#drafts.cleared++;
			this.#changed();
			return true;
		}
		// Only what it submitted is let go, by `settled`: an answer typed but not submitted stays a draft (finding 243).
		return this.#update(input, 'Saving your answers', false, 'Saved');
	}

	/** No Save while what is typed was typed on an earlier copy of the set: the person chooses first (finding 268). */
	#refuseEarlier(): false {
		this.notice = { code: 'EARLIER_COPY', text: EARLIER_NOTE, offer: 'none' };
		this.#changed();
		return false;
	}

	/** Saves one reply's text as typed, by the revision read. */
	async saveReply(reply: number): Promise<boolean> {
		const set = this.set;
		const typed = this.#drafts.edits.get(reply);
		const row = this.replies.find((each) => each.reply === reply);
		if (set && !this.acting && this.#earlier) return this.#refuseEarlier();
		if (!set || !row?.editable || this.acting) return false;
		// Nothing to save, also for a draft Mail is known to hold already (finding 58): the row is still shown again from
		// the saved value, the draft kept (finding 18).
		if (typed === undefined || !row.changed) {
			this.#drafts.cleared++;
			this.#changed();
			return true;
		}
		if (!isWritten(typed)) {
			this.notice = { code: 'EMPTY_REPLY', text: 'A reply cannot be empty', offer: 'none' };
			this.#changed();
			return false;
		}
		const revision = this.#drafts.bases.get(reply) ?? set.revision;
		const input = { ...madeOn(set, this.#drafts.copy(set), revision), reply, text: typed };
		return this.#update(input, 'Saving the reply', false, `Reply ${reply} saved`);
	}

	/**
	 * Reads `mail-replyset-part-preview` for the replies chosen, by the revision shown: the preview Loam will show, or
	 * its refusal, said before Send; a preview past what Loam shows whole is refused here (5.3, Q4 (b)).
	 */
	async review(): Promise<void> {
		const set = this.set;
		if (!set || this.acting) return;
		const replies = this.chosen;
		if (replies.length === 0) {
			this.#refuse('Choose the replies to send now');
			return;
		}
		if (this.unsaved) {
			this.#refuse('Save what you changed first, so the send has what you see');
			return;
		}
		const ticket = this.#ticket();
		const { epoch } = ticket;
		const action = this.#begin('Checking what Loam will ask you to confirm', null);
		try {
			const asked = { ...madeOn(set, set.createdAt), replies }; // Of the copy shown alone (#4453).
			const { at: begun } = this.#sending.begin();
			const read = await this.#client.call<PartPreview>('mail-replyset-part-preview', asked);
			const made = this.#sending.copyIn(set.id, read, set.createdAt, begun);
			// Said only beside the copy and revision of the set it was asked of: a newer read since makes it moot (315), and
			// `#end` lets its progress words go (finding 320). A refusal naming another copy is said as `#saidHere` says.
			if (!this.#saidHere(ticket, made, true)) return;
			this.#note = '';
			const replaced = made !== set.createdAt; // Said as another set under the id, as a send's is (#4453, 56).
			const answer = previewAnswer(read, asked, this.#dating, replaced);
			if (answer.preview === null) {
				// The preview shown before is of what was chosen then: let go with its revision (finding 62).
				this.#clearPreview();
				this.#said.setCeiling(answer.ceiling, made); // Said on the copy it names too (the contract, 4; #4453).
				// Refused for an earlier attempt of unknown outcome: the set is read again, so its reply shows locked, and
				// the words retire once a read shows that attempt settled (finding 114).
				if (answer.attempt !== null) this.#attempted(answer.attempt, set.id, made);
				this.#changed();
				// Mail is read again at once, after V9's own command (the contract, 3 and 7). Changed is said of the copy asked
				// on alone: another copy is no change to it, and its note would stay over that copy's state (#4453, 51).
				const changed = !replaced && answer.ceiling.offer === 'reread';
				await this.#reread(epoch, set.id, changed ? CHANGED_TEXT : '');
				return;
			}
			this.preview = answer.preview;
			this.#previewed = {
				revision: answer.revision,
				createdAt: set.createdAt,
				replies,
				at: answer.at,
			};
			this.#said.setCeiling(answer.ceiling, set.createdAt); // Of the copy read, never an earlier refusal's (44).
			// Mail is read again at once, after V9's own command (the contract, 3 and 7).
			this.#changed();
			// That read is the check: a preview it disagrees with is none, and Send stays off (`#apply`; finding 239).
			await this.#reread(epoch, set.id, '');
		} finally {
			this.#end(action);
		}
	}

	/**
	 * Send: the held `mail-replyset-part-send` with the `replyset`, `revision`, `createdAt` and `replies` the preview
	 * shown was read for, through Loam's confirmation (5.3). Refused in the view, with no call, without a preview of what
	 * is chosen now, past the ceiling, or with typing unsaved. A question that waits holds nothing: the engine sends
	 * either only at the revision and on the copy it was asked at (re-check 9, #4453).
	 */
	async send(): Promise<void> {
		const set = this.set;
		const previewed = this.#previewed;
		if (!set || this.acting) return;
		if (this.ceiling) {
			this.notice = this.ceiling;
			this.#changed();
			return;
		}
		if (!this.canSend || !previewed) {
			this.#refuse(
				'Check the replies you chose first, so you see what Loam will ask you to confirm'
			);
			return;
		}
		const ticket = this.#ticket();
		const { epoch } = ticket;
		const replyset = set.id;
		const { revision, createdAt, replies } = previewed;
		const action = this.#begin(ASKING_TEXT, replyset);
		const begun = this.#sending.begin().at;
		try {
			const result = await this.#client.call<{ sent?: number; sentCopies?: number }>(
				'mail-replyset-part-send',
				{ ...madeOn(set, createdAt, revision), replies } // Mail refuses it on any other copy (#4453).
			);
			// The write is done: only reads follow, which hold no open of another set (#4338, finding 49).
			this.#running.readsOnly(action);
			// Read again on the follow-up schedule, whatever it says, while what is shown stays open (the contract, 3).
			this.#followUp(epoch);
			const made = this.#sending.copyIn(replyset, result, createdAt, begun);
			const at = this.#now();
			const code = result.error?.code ?? '';
			const question = questionIn(result, { replyset, revision, createdAt, replies });
			const waits = question !== null;
			if (question) this.#sending.ask(question); // Kept with Loam's expiry (finding 270).
			// Asked, or gone: the choice is let go, so the same replies are not asked about twice by mistake.
			const asked = result.success || code === 'SEND_OUTCOME_UNKNOWN' || waits;
			// The preview and choice this call submitted retire with its answer, in an editor opened again since too (157).
			if (this.#previewed === previewed) {
				this.#clearPreview();
				if (asked) this.#chosen.clear();
			}
			// Its question is kept by `ask`, keyed by its set (re-check 51); a refusal naming another copy, by `#saidHere`.
			if (!this.#saidHere(ticket, made, false)) return;
			this.#note = '';
			this.#clearPreview();
			if (asked) this.#chosen.clear();
			if (waits) {
				// Mail is read again at once, so Cancel can be offered (the contract, 6).
				this.#changed();
				await this.#reread(epoch, replyset, '');
				return;
			}
			// Its own result, said once, never a count or a reply's outcome (the contract, 4).
			const attempt = earlierUnknown(result) ? attemptOf(result) : null;
			// Refused because another set has the id, it says so (finding 36).
			const refusal = () =>
				sendRefusal(result, attempt, this.#sending.latest(replyset)?.data, made !== createdAt);
			const said = resultNotice(result, refusal(), at, this.#dating.clock);
			this.notice = said.notice;
			// Of the copy Mail's refusal names, if another, so it stays said once that copy is read (#4453, finding 23); the
			// replies it named are the earlier copy's, so none of that copy's settles it (finding 34).
			const of = { replies: made === createdAt ? replies : [], copy: made };
			this.#said.result = { replyset, at: this.#sending.begin().at, ...said, ...of };
			if (attempt !== null) this.#attempted(attempt, replyset, made);
			// Told of the result first, before the read again (finding 133). Nothing is sent again.
			this.#changed();
			await this.#reread(epoch, replyset, '');
			// Refused for an earlier attempt: the notice names that attempt's reply once the read shows it (finding 79).
			if (attempt !== null && this.#holds(ticket) && this.notice === said.notice) {
				const named = resultNotice(result, refusal(), at, this.#dating.clock);
				this.notice = named.notice;
				const own = this.#said.result;
				if (own?.notice === said.notice) this.#said.result = { ...own, ...named };
			}
		} finally {
			this.#end(action);
		}
	}

	/**
	 * Creates a set (`mail-replyset-create`) from a story or chosen messages, without questions (3.1): the copilot
	 * proposes a cohort's questions; the person answers them here.
	 */
	async create(
		from: { story: number } | { messages: number[]; account: number | null },
		current: () => boolean = () => true
	): Promise<{ replyset: number; elsewhere?: true } | { failure: Explained } | null> {
		// Taken before the first await, so a second press while the first runs makes no second set (finding 6).
		if (this.creating) return null;
		this.creating = true;
		this.#changed();
		try {
			const made = await makeSet(this.#client, from, this.#dating);
			if ('failure' in made) return made;
			const { replyset } = made;
			// Made after the person went elsewhere: not opened over what they are doing there (finding 23).
			return current() ? { replyset } : { replyset, elsewhere: true };
		} finally {
			this.creating = false;
			this.#changed();
		}
	}

	/**
	 * Reads the set again after an action, keeping what the person chose that may still go, and says `note`. False when
	 * the read failed (finding 90).
	 */
	async #reread(epoch: number, replyset: number, note: string): Promise<boolean> {
		// Said before the read, so one showing another copy lets it go with the rest of this one's (`#toCopy`; 41).
		if (note && epoch === this.#epoch && this.#showing(replyset)) this.#note = note;
		// Every read goes through the same ordering, by revision and begin order (finding 100), and is recorded in the store
		// whatever the person opened since: a conflict's read is its set's newest data (finding 147).
		// An answer without a set it can use is a failed read (finding 217); each is dated by when it went (93).
		const { begun, read } = await readSet(this.#client, this.#sending, replyset);
		if (read) this.#drafts.known(replyset, begun.at); // What Mail holds is known again (review pass 6).
		if (read && this.#showing(replyset)) this.#take(read, begun);
		else if (read) this.#sending.saw(read, begun);
		else if (this.#showing(replyset) && this.#sending.failed(replyset, begun.at))
			this.#unreached = this.#now();
		if (read) this.#changed(); // So is the guard, as for `#read` (#4338, finding 97).
		return !!read;
	}

	/**
	 * One change by the revision the typing was done on: the set the engine returned taken, or its refusal said with
	 * typing kept. A cancel that finds the set changed, or another copy, says nothing more: that has already fenced the
	 * send, whose held call names its revision and copy (#4453). Its outcome is recorded, for its own set whatever is open
	 * now, before the element hears of it once; then Mail is read again (F7k re-check 51, finding 321). `done` is what a
	 * Save that succeeded says.
	 */
	async #update(
		input: Record<string, unknown>,
		doing: string,
		cancel = false,
		done = ''
	): Promise<boolean> {
		const ticket = this.#ticket();
		const { epoch } = ticket;
		const replyset = input.replyset as number;
		const revision = input.revision as number;
		const action = this.#begin(doing, replyset);
		const begun = this.#sending.begin();
		if (!cancel) this.#drafts.wrote(replyset, begun.at); // Unknown until answered or read after (review pass 6).
		const draft = typeof input.reply === 'number' ? input.reply : 'set';
		const copy = this.#drafts.createdAt; // A Save's late answer needs the drafts' copy (307); a Cancel's, the ticket's.
		try {
			const updated = await this.#client.call<{ replyset: ReplySetData }>(
				'mail-replyset-update',
				input
			);
			// The write is done: only reads follow, which hold no open of another set (findings 32 and 42).
			this.#running.readsOnly(action);
			const at = this.#now(); // When it answered, not the read after (289).
			// Its set checked before either success branch: a success with none V9 can use is said as lost (211, 218, 219).
			const asked = { ...input, replyset, revision };
			const answer = updateAnswer(updated, asked, at, this.#dating.clock, cancel);
			const { said, set, lost, conflict, replaced, made, unknown } = answer;
			// Another copy's refusal is a conflict: what Mail holds is unknown until a read after (review pass 6).
			const how = set ? 'saved' : conflict ? 'conflict' : lost ? 'unknown' : 'refused';
			if (!cancel) this.#drafts.answered(replyset, how, this.#sending.begin().at);
			// Changed elsewhere since it was typed on: recorded against the draft whatever the person opened since, its base
			// kept until they are shown it, so no Save replaces that change unseen (finding 147); another copy is no such
			// change, and its writing waits as from an earlier copy once read (#4453).
			if (conflict && !cancel && !replaced) this.#drafts.conflict(replyset, draft, at);
			// The set moved past the question Cancel was for, so it can send nothing (90).
			if (conflict && cancel && !replaced) this.#sending.moved(replyset, revision);
			// Another copy holds the id: a question asked on any other sends nothing, as its held send names its copy (#4453).
			if (replaced && made !== null) this.#sending.copyNow(replyset, made, begun.at);
			// A lost answer is recorded for each field it submitted, for its own set alone (findings 311 and 315).
			const lostSave = !cancel && lost;
			if (lostSave && unknown) this.#drafts.unknown.lost(asked, copy, unknown);
			// Only a new outcome of its own lets its fields' earlier outcomes go: saved, or a conflict on its copy (156, 305,
			// 311); another copy's refusal says nothing of it (#4453, review 7).
			else if (!cancel && (set || (conflict && !replaced))) this.#drafts.unknown.known(asked, copy);
			if (!this.#holds(ticket)) {
				// The editor moved on: only what is keyed by its own set changes (re-check 51). A Save that succeeded lets go
				// the draft it saved (140); its set, if shown again, shows the newest accepted read (146 and 150).
				if (set) this.#sending.saw(set, begun);
				if (set) this.#drafts.settled(input);
				if (set && this.#showing(replyset)) this.#showRead();
				this.#changed();
				if (!conflict || set) return false;
				await this.#reread(epoch, replyset, '');
				if (this.#showing(replyset)) this.#showConflicts();
				this.#changed();
				return false;
			}
			this.#note = '';
			if (set) {
				this.#take(set, begun);
				// What it saved goes from the writing kept apart too, once a read moved it there (finding 166).
				this.#drafts.settled(input);
				if (!cancel) {
					// A draft typed on the same revision is now on the one returned, as only this save came between (71).
					this.#drafts.saved(revision, set.revision);
					this.#note = done;
					this.#savedNote = { draft, text: done };
				} else if (set.revision > revision) {
					// It edited nothing: a draft typed on that revision is on the new one; an older one keeps its base (196).
					// Said cancelled only once Mail's answer shows the revision moved (finding 123).
					this.#drafts.rebase(replyset, revision, set.revision, set.createdAt);
					this.#note = CANCELLED_TEXT;
				}
				this.#changed();
				// Mail is read again at once, after V9's own command (the contract, 3 and 7).
				await this.#reread(epoch, replyset, '');
				// The engine's answer may come after a newer read was accepted: that read is shown (finding 81).
				if (this.#holds(ticket)) this.#showNewest();
				return true;
			}
			if (conflict) {
				// Once the person is told, the revision it now has is the base of the draft this Save submits alone, so its
				// second Save replaces the other change on purpose and every other draft is still told of it (finding 71).
				this.#changed();
				const read = await this.#reread(epoch, replyset, '');
				// Cancel met a change it could not read: said, with Check again to see the set (finding 90), only beside the
				// set it was asked on, as no read since showed another (findings 312 and 317).
				if (cancel && !read && this.#holds(ticket, true))
					this.#pending(replyset, [], cancelUnreadNotice(at, this.#dating.clock), {
						revision,
						createdAt: ticket.createdAt,
					});
				// A Save refused for another copy: said until a read settles it, on the copy and revision shown (20, 29, 43).
				if (!cancel && replaced && !read && this.#holds(ticket))
					this.#pending(replyset, [], replacedNotice(at, this.#dating.clock), {
						revision: this.set?.revision ?? revision,
						createdAt: ticket.createdAt,
					});
				if (!cancel && this.#holds(ticket)) this.#showConflicts();
				return false;
			}
			// A lost Cancel is said only as such, dated, before the read again that may settle it (the contract, 6), and only
			// while the copy of the set it was asked on is shown at that revision (findings 211, 218, 298, 303 and 307). A
			// lost Save leaves its draft as typed, said by the drafts' own notice (the draft rule, findings 156 and 311).
			const told = cancel && lost && unknown && this.#holds(ticket, true); // Once (#4466, finding 323).
			if (told) this.#pending(replyset, [], unknown, { revision, createdAt: ticket.createdAt });
			else if (!(cancel && lost) && !lostSave) this.notice = this.#dating.said(updated, said, at);
			if (!told) this.#changed(); // `#pending` told it.
			// A change refused for the set's state, a cancel as a confirmation that won the race sent it, or a save as a send
			// of unknown outcome began: the set is read again, so V9 shows what Mail did (findings 83 and 87).
			await this.#reread(epoch, replyset, '');
			return false;
		} finally {
			this.#end(action);
		}
	}

	/**
	 * A refusal named `attempt`, an earlier one of unknown outcome, of the copy of `replyset` at `made`: judged at once
	 * against the newest accepted read of that copy, which may already show it settled (findings 65 and 114).
	 */
	#attempted(attempt: number, replyset: number, made: number | undefined): void {
		this.#said.attempt = { attempt, reply: null, replyset, createdAt: made };
		const newest = this.#sending.latest(replyset)?.data;
		if (newest && newest.createdAt === made) this.notice = this.#said.retire(newest, this.notice);
	}

	/** Says `notice` until a read of `replyset` begun after it settles `replies` (the contract, 4; finding 188). */
	#pending(replyset: number, replies: number[], notice: Explained, of?: AskedOn): void {
		this.notice = notice;
		this.#said.result = {
			replyset,
			replies,
			at: this.#sending.begin().at,
			notice,
			reason: null,
			of,
		};
		this.#changed();
	}

	async #read(epoch: number, replyset: number): Promise<void> {
		// Dated by when it went to Mail (#4338, finding 93); without a set V9 can use, a failed read (finding 217).
		const { begun, shown, read } = await readSet(this.#client, this.#sending, replyset);
		if (read) {
			this.#drafts.known(replyset, begun.at); // What Mail holds is known again (review pass 6).
			// Overlapping reads, Retry's and a refresh's, are ordered by `saw`, whatever the person opened since: a higher
			// revision is never dropped, a reopening of the same set included (the contract, 2; findings 100 and 262).
			if (this.#showing(replyset)) this.#take(read, begun);
			else this.#sending.saw(read, begun);
			// It may change what an open held over the writing would discard: the guard is told now (#4338, finding 97).
			this.#changed();
			return;
		}
		if (epoch !== this.#epoch) return;
		// Ordered with successes: one older than an accepted read says nothing, and once accepted an older success no
		// longer clears it (findings 61 and 70).
		if (!this.#sending.failed(replyset, begun.at)) return;
		// The dated facts stay as they were, with when Mail could not be reached (the contract, 3).
		this.#unreached = this.#now();
		// A command's own result already says it awaits a refresh: it stays (the contract, 4).
		if (this.#said.result !== null && this.notice === this.#said.result.notice) return;
		if (this.notice === this.#drafts.unknown.notice) return; // So does a lost Save's, its draft kept (156).
		this.notice = this.#readFailure = this.#dating.read(shown); // A success it can't use too (309).
	}

	async #readList(epoch: number): Promise<void> {
		const token = this.#list.claim();
		this.loading = true;
		this.#changed();
		try {
			const read = await this.#list.first(token, () => epoch === this.#epoch);
			if (read === null || 'kept' in read) {
				if (read?.kept) this.#changed(); // The element told when a row is now the newest (finding 263).
				return;
			}
			// The dated rows stay as they were on a failure, with when Mail could not be reached (the contract, 3).
			this.#unreached = 'failure' in read ? this.#now() : null;
			this.notice = 'failure' in read ? read.failure : null;
		} finally {
			if (epoch === this.#epoch && this.#list.owns(token)) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/**
	 * Takes a set the engine returned, read as `begun`, unless a newer read was applied (finding 31). The replies chosen
	 * that can no longer go are let go; a preview read for another revision no longer stands.
	 */
	#take(set: ReplySetData, begun: Begun): void {
		const taken = this.#sending.saw(set, begun);
		const newest = this.#sending.latest(set.id)?.data;
		if (!newest) return; // Only an accepted read is shown, never one dropped as an older copy's (#4453, 281).
		if (taken) {
			// Only a read begun after a failed one lets its notice go (findings 61 and 70).
			if (this.#sending.clears(set.id, begun.at)) this.#recovered();
			// A draft on a reply Mail shows sent moves apart first, so it never keeps the read from being shown (finding 65).
			this.#keepSent(newest);
			// Untouched fields follow the newest read; each draft keeps its own text and base revision (finding 110).
			this.#apply(newest);
			// Dropped as older: the newest accepted read is shown in its place, never nothing (finding 49).
		} else if (!this.set || (this.set.id === newest.id && this.set !== newest)) this.#apply(newest);
	}

	/** Shows `set`, the newest accepted read: the replies chosen that can no longer go, or have no text, are let go (288). */
	#apply(set: ReplySetData): void {
		const before = this.set;
		const moved =
			before?.id === set.id && (before.state !== set.state || before.revision !== set.revision);
		if (!this.acting && moved) this.#note = '';
		this.#toCopy(set);
		this.set = set;
		for (const reply of set.replies)
			if (!isUnsent({ state: this.#stateOf(reply) }) || !isWritten(reply.content.text ?? ''))
				this.#chosen.delete(reply.reply);
		this.#keepSent(set);
		for (const chosen of [...this.#chosen])
			if (!set.replies.some((reply) => reply.reply === chosen)) this.#chosen.delete(chosen);
		const shown = this.#previewed;
		if (shown && (shown.revision !== set.revision || shown.createdAt !== set.createdAt))
			this.#clearPreview();
		// A preview kept is checked again against every fresh read of the set: one it disagrees with goes (239, 259).
		const previewed = this.#previewed; // Its answer, now known unusable, dated by its arrival (finding 309).
		if (previewed && this.#previewFits() === false) {
			this.#clearPreview();
			this.#said.setCeiling(unusablePreview(this.#dating, previewed.at), set.createdAt);
		}
		// Once a read shows the earlier attempt a refusal named settled, its words go (finding 114); a command's own
		// result goes once the newest accepted read settles it (`settledBy`; findings 188 and 312).
		this.notice = this.#said.retire(set, this.notice);
		this.notice = this.#said.settle(set, this.#sending.latest(set.id)?.at, this.notice);
	}

	/**
	 * The one place what belongs to another copy of the set goes (#4453; the rule in the app's amendment, 5). Each showing
	 * lets go the result, attempt and ceiling said of another copy, with the notice that was one of them (finding 61);
	 * shown `to`, made at another time than the copy last shown under its id, or reopening it on another copy, lets go
	 * too what was chosen and previewed, every note but the running action's progress, and each notice but a failed
	 * read's and those recorded, as they were said, of this copy, which stay, said once (by comparison alone).
	 */
	#toCopy(to: { id: number; createdAt?: number }): void {
		const said = this.#said.says(this.notice);
		const moved = this.#said.toCopy(to); // Its result, attempt and ceiling, kept by `CopySaid`.
		if (said && !this.#said.says(this.notice)) this.notice = null;
		if (!moved) return;
		this.#chosen.clear();
		this.preview = this.#previewed = null;
		if (!this.acting || this.#note !== this.#doing) this.#note = '';
		this.#savedNote = null;
		if (!this.#said.says(this.notice) && this.notice !== this.#readFailure) this.notice = null;
	}

	/** A draft on a reply the newest read of `set` shows sent moves apart, to compare with Sent (the draft rule). */
	#keepSent(set: ReplySetData): void {
		if (this.set && this.set.id !== set.id) return;
		this.#drafts.keepSent(set, (reply, state) => this.#sending.stateOf(set.id, reply, state));
	}

	/** A newer accepted read lets go the notice an earlier failed read left (findings 56 and 61). */
	#recovered(): void {
		this.#unreached = null;
		if (this.notice !== null && this.notice === this.#readFailure)
			this.notice = this.#readFailure = null;
	}

	#clearPreview(): void {
		this.preview = null;
		this.#previewed = null;
		this.#said.setCeiling(null);
	}

	/** What is typed and chosen for the set shown, let go when another opens. */
	#forget(replyset: number): void {
		this.#drafts.forget(replyset);
		this.#said.forget();
		this.#chosen.clear();
		this.#clearPreview();
	}

	#enter(mode: ReplySetsMode): number {
		const epoch = ++this.#epoch;
		this.#open = true;
		this.mode = mode;
		this.notice = null;
		this.#note = '';
		this.#unreached = null;
		this.loading = true;
		return epoch;
	}

	#release(epoch: number): void {
		if (epoch !== this.#epoch) return;
		this.loading = false;
		this.#changed();
	}

	/** Whether an action begun on the set shown runs: only its editor is read-only, not the list (#4466, 322). */
	get acting(): boolean {
		return this.mode === 'set' && this.#shownId !== null && this.#running.on(this.#shownId);
	}

	/** Begins an action, writing to `writes` or (null) only reading, set before the guard hears of it (33, 88). */
	#begin(note: string, writes: number | null): number {
		const action = ++this.#action;
		this.#running.start(action, this.#shownId ?? -1, writes);
		this.#list.claim(); // A list read in flight no longer owns the rows.
		this.loading = false;
		this.notice = null;
		this.#note = this.#doing = note;
		this.#changed();
		return action;
	}

	/** Ends `action`: its own progress words go, if still shown, so one dropped as moot leaves none (finding 320). */
	#end(action: number): void {
		this.#running.end(action);
		if (action === this.#action && this.#note === this.#doing) this.#note = '';
		this.#changed();
	}

	#refuse(text: string): void {
		this.notice = { code: 'SEND_REFUSED', text, offer: 'none' };
		this.#changed();
	}
}
