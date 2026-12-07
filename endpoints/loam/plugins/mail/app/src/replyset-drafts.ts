/**
 * @fileoverview V9's drafts (step F7k), apart from the view: what the person typed on the set shown, the revision each
 * draft was typed on, the writing kept apart once Mail sent it, and each conflict a Save met that the person has not been
 * shown yet, and each lost Save's outcome by field (`replyset-unknown.ts`). The draft rule: a draft goes only by its Save's successful answer or the person's discard, and a read never
 * moves it or its base. A draft's base moves to a newer revision only once the person has been shown the conflict, so a
 * Save never replaces another writer's change unseen, whatever the person opened meanwhile (F7k re-check 23, 147).
 */

import type { ReplySetData } from './replyset-data.js';
import { type Field, type FieldDraft, UnknownSaves } from './replyset-unknown.js';
import type { UnsentRow } from './replyset-words.js';

/** A draft: the shared text and answers as one (`'set'`), or a reply by its number. */
export type Draft = 'set' | number;

/** What the person typed on one set, kept across a visit elsewhere and let go when another set opens. */
export class ReplySetDrafts {
	/** The set these drafts are on: results for another set never touch them. */
	replyset: number | null = null;
	readonly answers = new Map<number, string>();
	readonly edits = new Map<number, string>();
	shared: string | null = null;
	/**
	 * The revision each draft was typed on: a read never moves it, so a Save after the set moved is told of the conflict
	 * (findings 64 and 71). None for a draft with nothing typed.
	 */
	readonly bases = new Map<Draft, number>();
	/** Each draft on a reply Mail then showed sent: kept apart to compare, copy or discard, never dropped by a read. */
	readonly keptSent = new Map<number, string>();
	/** The base and copy each such draft was typed on, so a late Save's answer knows it is still that draft (307). */
	readonly #keptFrom = new Map<number, { base?: number; createdAt: number | null }>();
	/** Each draft whose Save met a conflict not yet shown to the person, recorded whatever the editor's epoch (147). */
	readonly conflicts = new Set<Draft>();
	/** When the last such conflict's answer arrived, so its notice is dated by it (F7k re-check 44, finding 295). */
	conflictAt = 0;
	/** Each field a Save submitted whose answer was lost, said while this set's draft is still what was submitted (311, 315). */
	readonly unknown = new UnknownSaves((replyset, field) =>
		replyset === this.replyset ? this.#current(field) : null
	);
	/** Counts edits a save cleared, so the element takes the rows again and shows the saved values (finding 11). */
	cleared = 0;
	/**
	 * The copy of the set the drafts were typed on, by its `createdAt`: a set made anew under the same id and revision,
	 * as after a restore of Mail's database, is another copy, and no draft goes to it unless the person chooses (F7k
	 * re-check 41, finding 268). Null with nothing typed.
	 */
	createdAt: number | null = null;

	/** Whether what is typed was typed on another copy of the set than the one at `createdAt` (finding 268). */
	earlier(createdAt: number | undefined): boolean {
		return (
			this.bases.size > 0 &&
			this.createdAt !== null &&
			createdAt !== undefined &&
			createdAt !== this.createdAt
		);
	}

	/** The person chose to use what was typed on the copy of the set at `createdAt`, as of `revision` (finding 268). */
	useOn(createdAt: number, revision: number): void {
		this.createdAt = createdAt;
		for (const draft of this.bases.keys()) this.bases.set(draft, revision);
		this.conflicts.clear();
		this.unknown.clear(); // Saved on the earlier copy, if at all: nothing is known of it on this one (311).
		this.cleared++;
	}

	/** Whether anything is typed, saved or not: kept across a visit elsewhere (findings 52, 66). */
	get typing(): boolean {
		return this.shared !== null || this.answers.size > 0 || this.edits.size > 0;
	}

	/** Before a keystroke on `draft`: a draft begun now keeps `revision`, the one shown, of the copy at `createdAt`. */
	begin(draft: Draft, revision: number, createdAt?: number): void {
		if (this.bases.size === 0) this.createdAt = createdAt ?? null;
		if (!this.bases.has(draft)) this.bases.set(draft, revision);
	}

	/** Lets go the base, and any conflict, of each draft with nothing typed in it. */
	prune(): void {
		const typed = (draft: Draft) =>
			draft === 'set' ? this.shared !== null || this.answers.size > 0 : this.edits.has(draft);
		for (const draft of this.bases.keys()) if (!typed(draft)) this.bases.delete(draft);
		for (const draft of this.conflicts) if (!typed(draft)) this.conflicts.delete(draft);
		if (this.bases.size === 0) this.createdAt = null;
	}

	/**
	 * After a Save at `revision` whose answer gave `savedAt`: a draft still typed on that same revision is now on the one
	 * the engine returned, as only this save came between; one typed on an earlier revision keeps it, so its Save is told
	 * of what came between (finding 71).
	 */
	saved(revision: number, savedAt: number | null): void {
		this.cleared++;
		this.prune();
		this.unknown.carry(() => {
			for (const [draft, base] of this.bases)
				if (base === revision && savedAt !== null) this.bases.set(draft, savedAt);
		});
	}

	/**
	 * After a change of `replyset` at `revision` that edited nothing, as Cancel's, answered at `to`: a draft of that set
	 * typed on `revision` is now
	 * on `to`, kept as typed; one typed on an earlier revision keeps its base, so its Save is told of what came between
	 * (F7k re-check 30, finding 196).
	 */
	rebase(replyset: number, revision: number, to: number): void {
		if (replyset !== this.replyset) return;
		this.unknown.carry(() => {
			for (const [draft, base] of this.bases) if (base === revision) this.bases.set(draft, to);
		});
	}

	/** Lets go each draft a successful Save of this set submitted, when it still holds what was saved (finding 140). */
	settled(input: Record<string, unknown>): void {
		if (input.replyset !== this.replyset) return;
		if (typeof input.reply === 'number' && this.edits.get(input.reply) === input.text)
			this.edits.delete(input.reply);
		// Moved apart by a read showing it sent, what this Save saved is no longer offered to compare (finding 166).
		if (typeof input.reply === 'number' && this.keptSent.get(input.reply) === input.text)
			this.keptSent.delete(input.reply);
		if ('sharedText' in input && this.shared === input.sharedText) this.shared = null;
		for (const each of (input.answers ?? []) as Array<{ question: number; answer: string }>)
			if (this.answers.get(each.question) === each.answer) this.answers.delete(each.question);
		this.cleared++;
		this.prune();
	}

	/** A Save of `draft` on `replyset` met a conflict: recorded, its base kept until the person is shown it (147). */
	conflict(replyset: number, draft: Draft, at: number): void {
		if (replyset !== this.replyset || !this.bases.has(draft)) return;
		this.conflicts.add(draft);
		this.conflictAt = at;
	}

	/** Each field's draft as it stands, the text kept apart for a sent reply included, or null with none (311). */
	#current(field: Field): FieldDraft | null {
		const on = { base: this.bases.get('set'), createdAt: this.createdAt };
		if (field === 'shared') return this.shared === null ? null : { value: this.shared, ...on };
		const number = Number(field.slice(field.indexOf(' ') + 1));
		const answer = this.answers.get(number);
		if (field.startsWith('answer ')) return answer === undefined ? null : { value: answer, ...on };
		const typed = this.edits.get(number);
		if (typed !== undefined)
			return { value: typed, base: this.bases.get(number), createdAt: this.createdAt };
		const kept = this.keptSent.get(number);
		const from = this.#keptFrom.get(number);
		return kept === undefined || !from
			? null
			: { value: kept, base: from.base, createdAt: from.createdAt };
	}

	/**
	 * The person is shown the conflicts, on the set at `revision`: each such draft's base moves there, so its next Save
	 * replaces the other change on purpose, and every other draft is still told of it (finding 71). False with none.
	 */
	shown(revision: number): boolean {
		if (this.conflicts.size === 0) return false;
		for (const draft of this.conflicts) if (this.bases.has(draft)) this.bases.set(draft, revision);
		this.conflicts.clear();
		return true;
	}

	/**
	 * Drafts on what Mail has sent, kept apart for the person to compare, copy or discard, never dropped by a read (the
	 * draft rule): the shared text and answers typed once the set is sent (`sent`, finding 88), and each reply's draft
	 * once Mail shows that reply sent (`proven`). Worded neutrally: a Save whose answer was lost may or may not have saved.
	 */
	unsentRows(proven: (reply: number) => boolean, sent: boolean, fresh = true): UnsentRow[] {
		// A draft on a reply the store shows sent, from any read, is kept apart with Discard (finding 141); said sent only
		// while the newest read names the reply, else neutrally (F7k re-check 31, finding 207).
		const shown = [...this.edits].filter(([reply]) => proven(reply));
		const rows: UnsentRow[] = [...this.keptSent, ...shown].map(([reply, text]) => ({
			label: fresh
				? `Your text for reply ${reply} (Mail sent its saved version; compare in Sent)`
				: `Your text for reply ${reply}, kept here`,
			text,
		}));
		if (!sent) return rows;
		if (this.shared !== null)
			rows.push({ label: 'Your shared answer, as typed here', text: this.shared });
		for (const [question, text] of this.answers)
			rows.push({ label: `Your answer to question ${question}, as typed here`, text });
		return rows;
	}

	/** Discards the writing kept apart, the person's own choice (finding 88): as `unsentRows` reads it. */
	discardUnsent(proven: (reply: number) => boolean, sent: boolean): void {
		this.keptSent.clear();
		this.#keptFrom.clear();
		for (const reply of [...this.edits.keys()]) if (proven(reply)) this.edits.delete(reply);
		if (sent) {
			this.shared = null;
			this.answers.clear();
		}
		this.cleared++;
		this.prune();
	}

	/** Discards the draft kept on `reply` alone (finding 111); false with none. */
	discardKept(reply: number): boolean {
		if (!this.edits.delete(reply)) return false;
		this.cleared++;
		this.prune();
		return true;
	}

	/**
	 * A draft on a reply the newest read of `set` shows sent (`stateOf`) moves apart, kept to compare with Sent, copy or
	 * discard: no save can change a sent reply, and no read removes a draft (the draft rule, F7k re-check 15, replacing
	 * findings 58 and 65's drop). A draft on one being sent or of unknown outcome stays on its row until settled (66).
	 */
	keepSent(set: ReplySetData, stateOf: (reply: number, fallback: string) => string): void {
		for (const reply of set.replies) {
			const text = this.edits.get(reply.reply);
			if (text === undefined || stateOf(reply.reply, reply.state) !== 'sent') continue;
			this.keptSent.set(reply.reply, text);
			this.#keptFrom.set(reply.reply, {
				base: this.bases.get(reply.reply),
				createdAt: this.createdAt,
			});
			this.edits.delete(reply.reply);
			this.cleared++;
		}
		this.prune();
	}

	/** Lets go everything typed, when another set opens. */
	forget(replyset: number): void {
		this.replyset = replyset;
		this.keptSent.clear();
		this.#keptFrom.clear();
		this.answers.clear();
		this.edits.clear();
		this.shared = null;
		this.bases.clear();
		this.conflicts.clear();
		this.unknown.clear();
		this.createdAt = null;
		this.cleared++;
	}

	/** What is typed, each draft labelled as written for an earlier copy of the set, to use or discard (finding 268). */
	earlierRows(): UnsentRow[] {
		const rows: UnsentRow[] = [];
		if (this.shared !== null)
			rows.push({
				label: 'Your shared answer, typed on an earlier copy of this set',
				text: this.shared,
			});
		for (const [question, text] of this.answers)
			rows.push({ label: `Your answer to question ${question}, typed on an earlier copy`, text });
		for (const [reply, text] of this.edits)
			rows.push({ label: `Your text for reply ${reply}, typed on an earlier copy`, text });
		return rows;
	}
}
