/**
 * @fileoverview The outcome of each field a Save submitted whose answer was lost (step F7k; F7k re-check 49, finding
 * 311). An outcome belongs to the field of the set it was submitted to, not to the Save or the editor: it is kept with
 * that set's id, the value, base revision and copy of the set the field was submitted with, and said only while that
 * set's draft of the field still equals all of them, whatever set was open when the answer came (re-check 50, 315). A field whose
 * draft changes or goes is no longer said; typed back to what was submitted on that base, it is again, which is true.
 * The editor's notice is worked out from these outcomes each time it is read, naming every field it speaks for.
 */

import type { Explained } from './errors.js';

/** A field a Save submits: the shared text, a question's answer, or a reply's text. */
export type Field = 'shared' | `answer ${number}` | `reply ${number}`;

/** A field's draft as it stands: its text, the revision it was typed on, and the copy of the set (by `createdAt`). */
export interface FieldDraft {
	value: string;
	base: number | undefined;
	createdAt: number | null;
}

interface Outcome extends FieldDraft {
	/** The set it was submitted to. */
	replyset: number;
	field: Field;
	/** What the Save's own answer said, dated by it. */
	said: Explained;
	/** The order the Saves' answers came in, so the newest is said first. */
	order: number;
}

/** Each field `input`, a Save's, submitted, with the value it submitted. */
export function submitted(input: Record<string, unknown>): Array<[Field, string]> {
	if (typeof input.reply === 'number') return [[`reply ${input.reply}`, String(input.text)]];
	const fields: Array<[Field, string]> = [];
	if (typeof input.sharedText === 'string') fields.push(['shared', input.sharedText]);
	for (const each of (input.answers ?? []) as Array<{ question: number; answer: string }>)
		fields.push([`answer ${each.question}`, each.answer]);
	return fields;
}

/** A field as the person reads it. */
const nameOf = (field: Field): string =>
	field === 'shared'
		? 'shared text'
		: field.startsWith('answer ')
			? `answer to question ${field.slice('answer '.length)}`
			: field;

/** "Reply 2", "Shared text and answer to question 9": the fields one Save's outcome speaks for. */
function named(fields: Field[]): string {
	const names = fields.map(nameOf);
	const all =
		names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
	return `${all.charAt(0).toUpperCase()}${all.slice(1)}`;
}

/** One outcome's key: the set it was submitted to and the field (finding 315). */
const keyOf = (replyset: number, field: Field) => `${replyset}:${field}`;

/** The lost Saves' outcomes, one per set and field, checked against `current`, a set's draft of a field or null. */
export class UnknownSaves {
	readonly #outcomes = new Map<string, Outcome>();
	#order = 0;
	/**
	 * The editor's notice: each still-said outcome, newest first, after the fields it speaks for ("Reply 2: Loam didn't
	 * get a usable answer from Mail at 10:00. Whether this was saved is not known…"), dated by each Save's answer.
	 */
	readonly notice: Explained;

	constructor(readonly current: (replyset: number, field: Field) => FieldDraft | null) {
		const groups = () => this.groups();
		this.notice = {
			get code() {
				return groups()[0]?.said.code ?? 'SAVE_OUTCOME_UNKNOWN';
			},
			get text() {
				return groups()
					.map(({ fields, said }) => `${named(fields)}: ${said.text}`)
					.join('. ');
			},
			offer: 'none',
			tone: 'info',
			get at() {
				return groups()[0]?.said.at;
			},
		};
	}

	/** Whether its set's draft of its field is still what its lost Save submitted, on the same base and copy. */
	#live(outcome: Outcome): boolean {
		const now = this.current(outcome.replyset, outcome.field);
		return (
			now !== null &&
			now.value === outcome.value &&
			now.base === outcome.base &&
			now.createdAt === outcome.createdAt
		);
	}

	/**
	 * What the editor's notice slot holds, `notice` in it, with the editor open on the outcomes' set (`here`) or not: while
	 * a field is still as submitted, this notice fills the slot when empty or holding one older than its newest outcome,
	 * and goes once none is or another set is shown (findings 304, 311 and 316).
	 */
	slot(notice: Explained | null, here: boolean): Explained | null {
		const live = here && this.any;
		if (notice === this.notice) return live ? notice : null;
		const older =
			notice === null || (notice.at ?? Number.POSITIVE_INFINITY) < (this.notice.at ?? 0);
		return live && older ? this.notice : notice;
	}

	/** Whether any outcome is still said. */
	get any(): boolean {
		return [...this.#outcomes.values()].some((outcome) => this.#live(outcome));
	}

	/** The outcomes still said, by the Save whose answer each was, newest first. */
	groups(): Array<{ fields: Field[]; said: Explained }> {
		const live = [...this.#outcomes.values()]
			.filter((outcome) => this.#live(outcome))
			.sort((a, b) => b.order - a.order);
		const groups: Array<{ fields: Field[]; said: Explained }> = [];
		for (const outcome of live) {
			const group = groups.find((each) => each.said === outcome.said);
			if (group) group.fields.push(outcome.field);
			else groups.push({ fields: [outcome.field], said: outcome.said });
		}
		return groups;
	}

	/**
	 * A Save of `input`, typed on the copy at `createdAt`, whose answer was lost, saying `said`: one per field, for the
	 * set it was submitted to (`input.replyset`), whatever set is open now (finding 315).
	 */
	lost(input: Record<string, unknown>, createdAt: number | null, said: Explained): void {
		const order = ++this.#order;
		const replyset = input.replyset as number;
		const base = input.revision as number;
		for (const [field, value] of submitted(input))
			this.#outcomes.set(keyOf(replyset, field), {
				replyset,
				field,
				value,
				base,
				createdAt,
				said,
				order,
			});
	}

	/** A Save of `input` had an outcome of its own, saved or a conflict: its fields' earlier outcomes go (305, 315). */
	known(input: Record<string, unknown>): void {
		const replyset = input.replyset as number;
		for (const [field] of submitted(input)) this.#outcomes.delete(keyOf(replyset, field));
	}

	/**
	 * `move` moves drafts' bases past a change that only this view's own change made: each field still said is the same
	 * draft after it, so its outcome moves with it (308).
	 */
	carry(move: () => void): void {
		const live = [...this.#outcomes.values()].filter((outcome) => this.#live(outcome));
		move();
		for (const outcome of live) outcome.base = this.current(outcome.replyset, outcome.field)?.base;
	}

	clear(): void {
		this.#outcomes.clear();
	}
}
