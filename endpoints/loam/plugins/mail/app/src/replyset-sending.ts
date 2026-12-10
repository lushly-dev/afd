/**
 * @fileoverview What V9 knows of each set's delivery (step F7k), apart from the view. Mail's engine is the guard
 * (revision fencing, F7k re-check 9): a part send goes only at the revision it was asked at, and every save, and every
 * send that delivers anything, raises it. So V9 reasons about nothing it did not read: this store holds Mail's reads,
 * each with when it began, and the questions V9 raised, and makes no call of its own.
 *
 * The contract (F7k re-check 40, the owner's decision: dated reads, replacing the contract of re-checks 29 to 39). A
 * claim is wrong only if it is false at the time it states.
 *
 * 1. Every delivery fact is dated by its read. A reply's state, the set's state words, its sent and total counts, the
 *    outcome line and the list's rows are each said from one accepted read of the set or the list, with when that read
 *    began: "Not sent · read started at 10:42", "1 of 3 sent · read started at 10:42" (`readStarted` in
 *    `replyset-words.ts`: the local time, and the date when the read is not from today). The words say when the read
 *    started, not "as of", because a count can include a delivery Mail made while the read ran (#4451). The start is
 *    the safe time because delivery only grows: a read that shows a reply not sent proves it was not sent when the
 *    read began. "Sent" on a reply needs no date, since Mail
 *    never moves a reply out of `sent`: its settlement changes only a reply `unknown` (`UNKNOWN_REPLY_OF_ATTEMPT`,
 *    `engine/src/store/settle.rs:32-33`), and every other write of a reply's send state in
 *    `engine/src/store/replysets_send.rs` is guarded on `sending`, `none` or `failed`. Nothing of delivery is said
 *    undated but a reply's "Sent".
 * 2. The newest accepted read wins, by revision, then by when it began, the set's own read and the list's alike, each
 *    fact dated by the read it came from. Revisions are compared only within one copy of a set: across copies (another
 *    `createdAt` under the same id, as after a restore of Mail's database) the read begun later wins, whatever its
 *    revision, and replaces what was kept of the other (findings 264 and 269). A refusal naming another copy
 *    (`details.createdAt`) counts as a read of that copy begun when its command began (#4453, finding 29).
 * 3. Refreshing is best effort. V9 reads what is on screen, the set or the list, again on each of its own commands,
 *    Mail's send events, Loam's answer events, a gap in the events' stream, focus, and a change in Mail's status; and
 *    after its own Send or Cancel, again at `FOLLOW_UP_MS`. Nothing else polls: no read has a budget of its own. Check
 *    again is always offered, on the set and on the list. A failed read leaves the dated facts as they were, with
 *    "Couldn't refresh at 10:43" beside them, true whether Mail refused, Loam refused or no usable answer came back
 *    (F7k re-check 47, finding 303).
 * 4. A command's own result is a dated notice, "Mail reported at 10:42: …", never a reply's state or a count.
 * 5. A waiting question is said only as `WAITING_TEXT`. V9 does not look its state up: it keeps each question it raised
 *    until Loam's answer event names it, a read shows its set past the revision it was asked at or another copy of it
 *    (the held send names its `createdAt`, #4453), or the expiry Loam gave it passes, since Loam expires a question
 *    without an answer event. A V9 that starts anew, as after a reload, asks Loam for the inbox questions it raised that
 *    still wait (`confirmation-list`, #4358), when it first opens a set and on each refresh until an answer it can use
 *    comes back, and keeps each part send's as its own, unless a read or a refusal already showed its set past that
 *    revision or on another copy. Until Loam has answered, Save says it may cancel a send.
 * 6. Cancel this send is offered only while V9 holds such a question, the newest read shows the set at its revision,
 *    and no reply in that read is `sending` or `unknown`. It submits the saved shared text, raising the revision with
 *    no edit; the engine stays the guard. A Cancel Loam got no usable answer to is said in the info tone: "Loam didn't
 *    get a usable answer from Mail at 10:42. Check again to see the set".
 * 7. Locks come from the newest read: a reply it shows `sending` or `unknown` cannot be chosen, and its row says so,
 *    dated.
 * 8. Every answer V9 takes passes its kind's one check, against the request it answers (`replyset-checks.ts`); one that
 *    fails is a failed read or a lost answer, never thrown. A preview is shown and Send offered only while the newest
 *    read of the set, at the preview's revision, agrees with it (recipient, subject, body, sender, already sent), and
 *    the preview is checked again against each read of the set.
 *
 * Every read is numbered when it begins (`begin`), and successes are ordered by revision, then by that number, so a
 * slower older answer is kept apart (F7k re-check 6, findings 61, 70, 89 and 106); failures are ordered apart.
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { madeAnew } from './replyset-answers.js';
import type { ListedReplySet, ReplySetData } from './replyset-data.js';

/** A read as it began: its place in the order of reads, and the time it began. */
export interface Begun {
	at: number;
	time: number;
}

/** A set as last read, and when its read began. */
export interface SetRead extends Begun {
	revision: number;
	data: ReplySetData;
}

/** A listed set as last read, and when its read began. */
export interface RowRead extends Begun {
	data: ListedReplySet;
}

/** A question V9 raised for a part send (the contract, 5): asked at `revision`, for `replies`. */
export interface Question {
	replyset: number;
	revision: number;
	/**
	 * The copy of the set it was asked on, which the held send names: Mail refuses it on any other copy, so a read of
	 * another copy lets it go, as a read past its revision does (#4453).
	 */
	createdAt?: number;
	replies: number[];
	/** The inbox's notification, which Loam's answer event names; null for one the shell holds. */
	notification: string | null;
	/**
	 * When Loam's question expires, as Loam gave it (`details.expiresAt`); null when it gave none. Loam lists a question
	 * past it `expired` without writing an answer event, so V9 lets it go then (F7k re-check 41, finding 270).
	 */
	expiresAt?: number | null;
}

/**
 * The question Loam raised for the held send `asked` (`CONFIRMATION_PENDING`), from its `result`: the inbox's
 * notification it names, and Loam's expiry, kept so the question goes once it passes (finding 270); null with none.
 */
export function questionIn(
	result: CommandResult<unknown>,
	asked: Omit<Question, 'notification' | 'expiresAt'>
): Question | null {
	if (result.error?.code !== 'CONFIRMATION_PENDING') return null;
	const details = (result.error.details ?? {}) as { notification?: unknown; expiresAt?: unknown };
	const notification = typeof details.notification === 'string' ? details.notification : null;
	const expiresAt = typeof details.expiresAt === 'number' ? details.expiresAt : null;
	return { ...asked, notification, expiresAt };
}

/** Whether `read` is of the set `kept` is of, made at the same time: a set made anew under its id is not (264). */
const sameSet = (kept: { createdAt?: number }, read: { createdAt?: number }): boolean =>
	kept.createdAt === undefined || read.createdAt === undefined || kept.createdAt === read.createdAt;

/** Whether a read at `revision` begun at `at` is newer than `kept`, by revision, then by when it began (2). */
const newer = (kept: { revision: number; at: number }, revision: number, at: number): boolean =>
	revision > kept.revision || (revision === kept.revision && at > kept.at);

/** Mail's reads of each set, and the questions V9 raised, for one V9. */
export class ReplySetSending {
	readonly #now: () => number;
	/** Counts reads begun, in order. */
	#seq = 0;
	/** Each set's newest accepted read of its own. */
	readonly #latest = new Map<number, SetRead>();
	/** Each set's newest read of the list. */
	readonly #listed = new Map<number, RowRead>();
	/** Each set's newest accepted failed read, kept apart from its successes (findings 61 and 70). */
	readonly #failedAt = new Map<number, number>();
	/** The questions V9 raised and still holds, by set (the contract, 5). */
	readonly #questions = new Map<number, Question[]>();
	/**
	 * Each set's copy now kept (its `createdAt`) and the latest start of any read of that copy, accepted or not: across
	 * copies the read begun later wins, so this order is kept apart from the revision order within a copy, which a
	 * higher revision begun earlier would otherwise replace (#4453, finding 282).
	 */
	readonly #copies = new Map<number, { createdAt?: number; at: number }>();
	/** Each set's highest revision a read or a refusal showed it moved past: its questions there send nothing (5). */
	readonly #movedPast = new Map<number, number>();
	/** The notifications Loam's answer events named: a send's late answer naming one raises no question (finding 162). */
	readonly #answered = new Set<string>();

	constructor(now: () => number) {
		this.#now = now;
	}

	/** A read begins: its place in the order of reads, and its time, which dates what it shows (the contract, 1). */
	begin(): Begun {
		return { at: ++this.#seq, time: this.#now() };
	}

	/** Whether the list's read of `replyset` is newer than the set's own, by revision, then by when it began (2). */
	listNewer(replyset: number): boolean {
		const latest = this.#latest.get(replyset);
		const listed = this.#listed.get(replyset);
		if (!listed) return false;
		return !latest || newer(latest, listed.data.revision, listed.at);
	}

	/** Whether the list's read of `replyset` shows a revision past the set's own newest read (#4338, finding 77). */
	listAhead(replyset: number): boolean {
		const latest = this.#latest.get(replyset);
		const listed = this.#listed.get(replyset);
		return !!latest && !!listed && listed.data.revision > latest.revision;
	}

	/** Whether the list's newest read of `replyset` shows the whole set sent, so every reply of it (finding 139). */
	listSent(replyset: number): boolean {
		return this.#listed.get(replyset)?.data.state === 'sent';
	}

	/** A set's newest accepted read of its own. */
	latest(replyset: number): SetRead | undefined {
		return this.#latest.get(replyset);
	}

	/**
	 * The data of the newest accepted read of `replyset`, which the unsaved-writing guard compares drafts with (#4338,
	 * finding 46): none while the list shows a newer revision than that read, so nothing typed counts as confirmed (77).
	 */
	held(replyset: number): ReplySetData | null {
		return this.listAhead(replyset) ? null : (this.#latest.get(replyset)?.data ?? null);
	}

	/** When the read `replyset`'s facts are said from began: the list's when newer, else the set's own (the contract, 1). */
	shownAt(replyset: number): number | null {
		const read = this.listNewer(replyset) ? this.#listed.get(replyset) : this.#latest.get(replyset);
		return read?.time ?? null;
	}

	/**
	 * V9 raised `question` (the contract, 5), unless an answer event V9 saw already named it (6), V9 holds its
	 * notification already (Loam gives the same one again for the same send while it waits, #4358), Mail's newest read
	 * or refusal shows another copy of its set than the one it was asked on, whose held send Mail refuses (#4453, 26), or
	 * the newest read of that copy, the set's or the list's, shows it past the revision it was asked at (finding 63).
	 */
	ask(question: Question): void {
		const { notification } = question;
		if (notification !== null && (this.#answered.has(notification) || this.#holds(notification)))
			return;
		const copy = this.#copies.get(question.replyset);
		if (copy && !sameSet(copy, question)) return;
		const reads = [this.#latest.get(question.replyset), this.#listed.get(question.replyset)];
		const passed = (read: { data: { revision: number; createdAt?: number } } | undefined) =>
			!!read && sameSet(read.data, question) && read.data.revision > question.revision;
		if (reads.some(passed)) return;
		this.#questions.set(question.replyset, [...this.questions(question.replyset), question]);
	}

	/**
	 * Loam listed `question` as one this app raised that still waits (#4358): kept as V9's own, as `ask` keeps it, unless
	 * a read or a refusal V9 already took shows its set past the revision it was asked at, whichever answered first, so
	 * it can send nothing (5). True when it was kept. Its copy is the `createdAt` the held send's input names (#4453), so
	 * `ask` lets go one asked on another copy than the one V9 holds.
	 */
	recover(question: Question): boolean {
		const { notification, replyset, revision } = question;
		if (notification === null || this.#holds(notification)) return false;
		if (revision <= (this.#movedPast.get(replyset) ?? Number.NEGATIVE_INFINITY)) return false;
		const before = this.questions(replyset).length;
		this.ask(question);
		return this.questions(replyset).length > before;
	}

	/** Whether V9 holds a question with `notification`, for any set. */
	#holds(notification: string): boolean {
		for (const held of this.#questions.values())
			if (held.some((each) => each.notification === notification)) return true;
		return false;
	}

	/** The questions V9 raised for `replyset` and still holds: none past the expiry Loam gave it (finding 270). */
	questions(replyset: number): Question[] {
		const now = this.#now();
		return (this.#questions.get(replyset) ?? []).filter(
			(question) => typeof question.expiresAt !== 'number' || question.expiresAt > now
		);
	}

	/**
	 * Whether Cancel this send may be offered for `replyset` (the contract, 6): a question V9 holds for it at the revision
	 * of its newest read, its own and newer than the list's, which shows it open or partial with no reply `sending` or
	 * `unknown`.
	 */
	cancellable(replyset: number): boolean {
		const read = this.#latest.get(replyset)?.data;
		if (!read || this.listNewer(replyset)) return false;
		const asked = this.questions(replyset).some(
			(question) => question.revision === read.revision && sameSet(question, read) // Its copy (26).
		);
		const busy = read.replies.some(
			(reply) => reply.state === 'sending' || reply.state === 'unknown'
		);
		return asked && !busy && (read.state === 'open' || read.state === 'partial');
	}

	/** Loam answered the questions `notifications` name: each V9 raised is let go. True when any was. */
	answered(notifications: readonly string[]): boolean {
		for (const notification of notifications) this.#answered.add(notification);
		let any = false;
		for (const [replyset, questions] of this.#questions) {
			const kept = questions.filter(
				(question) =>
					question.notification === null || !notifications.includes(question.notification)
			);
			any ||= kept.length < questions.length;
			this.#questions.set(replyset, kept);
		}
		return any;
	}

	/** `replyset` moved past `revision`, as a change refused as stale says: its questions asked there send nothing. */
	moved(replyset: number, revision: number): void {
		// Kept, so a question Loam lists later for that revision is not taken back (#4358).
		this.#movedPast.set(replyset, Math.max(this.#movedPast.get(replyset) ?? revision, revision));
		this.#questions.set(
			replyset,
			this.questions(replyset).filter((question) => question.revision > revision)
		);
	}

	/**
	 * A preview's or send's `result`, a command on the copy of `replyset` at `createdAt` begun at `at`: refused as of
	 * another copy, a question asked on any other sends nothing (`copyNow`; #4453, finding 21). The copy its refusal is
	 * of: the one it names, else `createdAt`.
	 */
	copyIn(
		replyset: number,
		result: CommandResult<unknown>,
		createdAt: number | undefined,
		at: number
	): number | undefined {
		const made = madeAnew(result, 'PREVIEW_CHANGED', createdAt);
		if (made !== null) this.copyNow(replyset, made, at);
		return made ?? createdAt;
	}

	/**
	 * Mail holds another copy of `replyset` than the one made at `createdAt`, as a read of another copy, or a change
	 * refused as made on another (`details.createdAt`), shows: the questions asked on another copy than the one now held
	 * send nothing, since each held send names the `createdAt` it previewed and Mail refuses it on another (#4453). A
	 * refusal, given `at`, the place of the command's start in the order of reads, is that copy's read begun then: a read
	 * of another copy begun before it is older, and one of another copy begun since leaves it moot (2; finding 29).
	 */
	copyNow(replyset: number, createdAt: number | undefined, at?: number): void {
		if (at !== undefined) {
			if (this.#olderCopy(replyset, { createdAt }, at)) return;
			this.#seen(replyset, { createdAt }, at);
			// What was kept of another copy goes, as a read of this one lets it go (the contract, 2).
			const latest = this.#latest.get(replyset);
			if (latest && !sameSet(latest.data, { createdAt })) this.#latest.delete(replyset);
			const listed = this.#listed.get(replyset);
			if (listed && !sameSet(listed.data, { createdAt })) this.#listed.delete(replyset);
		}
		this.#questions.set(
			replyset,
			this.questions(replyset).filter((question) => sameSet(question, { createdAt }))
		);
	}

	/** The copy of `replyset` the newest read of it, of the set or the list, showed (its `createdAt`; #4453, 282). */
	copyOf(replyset: number): number | undefined {
		return this.#copies.get(replyset)?.createdAt;
	}

	/** A read of the list showing `listed`, begun at `begun`: kept when newer than the list's kept row. True when kept. */
	sawListed(listed: ListedReplySet, begun: Begun): boolean {
		if (this.#olderCopy(listed.id, listed, begun.at)) return false;
		this.#seen(listed.id, listed, begun.at);
		const before = this.#listed.get(listed.id);
		if (
			before &&
			sameSet(before.data, listed) &&
			!newer({ revision: before.data.revision, at: before.at }, listed.revision, begun.at)
		)
			return false;
		// A set made anew under the same id: what was kept of the old one goes (the contract, 2; finding 264).
		const latest = this.#latest.get(listed.id);
		if (latest && !sameSet(latest.data, listed)) this.#latest.delete(listed.id);
		this.#listed.set(listed.id, { data: listed, ...begun });
		this.moved(listed.id, listed.revision - 1);
		this.copyNow(listed.id, listed.createdAt);
		return true;
	}

	/**
	 * A successful read of `set`, begun at `begun`, kept as the newest unless one of a higher revision, or of its revision
	 * begun later, was (findings 31, 38, 89 and 106). A question asked at an older revision can send nothing.
	 */
	saw(set: ReplySetData, begun: Begun): boolean {
		if (this.#olderCopy(set.id, set, begun.at)) return false;
		this.#seen(set.id, set, begun.at);
		const latest = this.#latest.get(set.id);
		if (latest && sameSet(latest.data, set) && !newer(latest, set.revision, begun.at)) return false;
		const listed = this.#listed.get(set.id);
		if (listed && !sameSet(listed.data, set)) this.#listed.delete(set.id);
		this.#latest.set(set.id, { revision: set.revision, data: set, ...begun });
		this.moved(set.id, set.revision - 1);
		this.copyNow(set.id, set.createdAt);
		return true;
	}

	/**
	 * Whether a read begun at `at` is of another copy of `replyset` (another `createdAt`) than one kept from a read begun
	 * later: across copies the read begun later wins, and revisions are compared only within one copy (F7k re-check 41,
	 * finding 269).
	 */
	#olderCopy(replyset: number, read: { createdAt?: number }, at: number): boolean {
		const copy = this.#copies.get(replyset);
		return !!copy && !sameSet(copy, read) && copy.at > at;
	}

	/** A read of `replyset` begun at `at`, not of an older copy: the copy kept, and the latest start of a read of it (282). */
	#seen(replyset: number, read: { createdAt?: number }, at: number): void {
		const copy = this.#copies.get(replyset);
		if (copy && sameSet(copy, read))
			this.#copies.set(replyset, {
				createdAt: copy.createdAt ?? read.createdAt,
				at: Math.max(copy.at, at),
			});
		else {
			// Another copy's revisions say nothing of this one's (finding 269; #4358).
			if (copy) this.#movedPast.delete(replyset);
			this.#copies.set(replyset, { createdAt: read.createdAt, at });
		}
	}

	/**
	 * A failed read of `replyset` begun at `at`: false when a read begun later, failed or not, was accepted (61), or a read
	 * or refusal of the copy now kept began later, as a command refused naming another copy (#4453, finding 42).
	 */
	failed(replyset: number, at: number): boolean {
		const later = Math.max(
			this.#latest.get(replyset)?.at ?? 0,
			this.#failedAt.get(replyset) ?? 0,
			this.#copies.get(replyset)?.at ?? 0
		);
		if (at < later) return false;
		this.#failedAt.set(replyset, at);
		return true;
	}

	/** Whether a success begun at `at` lets a failed read's notice go: only one begun after it (finding 70). */
	clears(replyset: number, at: number): boolean {
		return at > (this.#failedAt.get(replyset) ?? 0);
	}

	/**
	 * A listed set as the store's newest data has it: the list's read, or the set's when newer (finding 124), whole: its
	 * account, story and when it was made too, so a row never mixes one copy's counts with another's (#4453, 283).
	 */
	listedAs(listed: ListedReplySet): ListedReplySet {
		const latest = this.#latest.get(listed.id);
		if (!latest || this.listNewer(listed.id)) return this.#listed.get(listed.id)?.data ?? listed;
		const set = latest.data;
		const sentReplies = set.replies.filter((reply) => reply.state === 'sent').length;
		const { revision, state, readyReplies, totalReplies } = set;
		const made = {
			account: set.account?.id ?? listed.account,
			story: set.story === undefined ? listed.story : set.story,
			createdAt: set.createdAt ?? listed.createdAt,
			updatedAt: set.updatedAt ?? listed.updatedAt,
		};
		return { ...listed, ...made, revision, state, readyReplies, totalReplies, sentReplies };
	}

	/** Cached merged `shownData` per reply set so `batchOf` keeps object-identity memoization. */
	#shownCache = new Map<
		number,
		{ latest: ReplySetData; listed: ListedReplySet; data: ReplySetData }
	>();

	/** The set's facts as the store's newest data has them: its own read, with the list's state and counts when newer. */
	shownData(replyset: number): ReplySetData | undefined {
		const latest = this.#latest.get(replyset)?.data;
		const listed = this.#listed.get(replyset)?.data;
		if (!latest || !listed || !this.listNewer(replyset)) return latest;
		const cached = this.#shownCache.get(replyset);
		if (cached && cached.latest === latest && cached.listed === listed) return cached.data;
		const { revision, state, readyReplies, totalReplies, sentReplies } = listed;
		const data: ReplySetData = {
			...latest,
			revision,
			state,
			readyReplies,
			totalReplies,
			sentReplies,
		};
		this.#shownCache.set(replyset, { latest, listed, data });
		return data;
	}

	/** A reply's state in Mail's newest accepted read of the set: every reply sent when the list's newer read says so. */
	stateOf(replyset: number, reply: number, fallback: string): string {
		if (this.listNewer(replyset) && this.listSent(replyset)) return 'sent';
		return (
			this.#latest.get(replyset)?.data.replies.find((each) => each.reply === reply)?.state ??
			fallback
		);
	}
}
