/**
 * @fileoverview What V9 says of one copy of the set shown beyond its rows (step F7k; #4453, the copy rule in the app's
 * amendment, 5), apart from the view: a command's own result, the earlier attempt a refusal named, and the preview's
 * refusal or ceiling. Each is recorded with the copy it is of as it is said, so showing another copy keeps or lets each
 * go by comparison alone. The view passes in its notice where one of these may be it, and takes back what it becomes.
 */

import type { Explained } from './errors.js';
import type { ReplySetData } from './replyset-data.js';
import { attemptReply, attemptSettled } from './replyset-outcome.js';
import { type CommandSaid, settledBy } from './replyset-result.js';

/**
 * The earlier attempt of unknown outcome a refusal named, its reply once a read shows it, and the set and copy it is of:
 * only a read of that copy retires it (114; #4453, finding 62).
 */
export interface Attempt {
	attempt: number;
	reply: number | null;
	replyset: number;
	createdAt?: number;
}

/** A copy's said state: its command's result, the attempt a refusal named, and the preview's ceiling. */
export class CopySaid {
	/** A command's own result, said once (the contract, 4; `replyset-result.ts`). */
	result: CommandSaid | null = null;
	/** The earlier attempt of unknown outcome a refusal named, until a read shows it settled (finding 114). */
	attempt: Attempt | null = null;
	/** Why Loam could not show the chosen send to confirm it (5.3, Q4 (b)), or the preview's refusal. */
	ceiling: Explained | null = null;
	/** The copy `ceiling` is of, recorded as it is said: null with none (#4453). */
	#ceilingOf: number | undefined | null = null;
	/** The copy of the set last shown, which what is chosen, previewed and said of it belongs to (#4453). */
	#shown: { id: number; createdAt?: number } | null = null;

	/** Says `ceiling`, of the copy at `of`, beside Send; null says none. */
	setCeiling(ceiling: Explained | null, of?: number): void {
		this.ceiling = ceiling;
		this.#ceilingOf = ceiling && of;
	}

	/** Whether `notice` is a command's own result or the ceiling, which `toCopy` keeps when they are of the copy shown. */
	says(notice: Explained | null): boolean {
		return notice !== null && (notice === this.result?.notice || notice === this.ceiling);
	}

	/** Another set opens: no copy of it was shown, and nothing said of the set before is of it (finding 62). */
	forget(): void {
		this.#shown = null;
		this.result = null;
		this.attempt = null;
		this.setCeiling(null);
	}

	/**
	 * Shows `to`. On every showing, the result, attempt and ceiling go but those recorded, as they were said, of `to`,
	 * which stay, said once (finding 61). True when `to` was made at another time than the copy last shown under its id:
	 * the view then lets go the rest.
	 */
	toCopy(to: { id: number; createdAt?: number }): boolean {
		const before = this.#shown;
		this.#shown = { id: to.id, createdAt: to.createdAt };
		if (this.#ceilingOf !== to.createdAt) this.setCeiling(null);
		const { attempt, result } = this;
		if (attempt && (attempt.replyset !== to.id || attempt.createdAt !== to.createdAt))
			this.attempt = null;
		const copy = result && (result.copy ?? result.of?.createdAt ?? undefined); // Its copy (finding 23).
		if (result && (result.replyset !== to.id || copy !== to.createdAt)) this.result = null;
		return before?.id === to.id && before.createdAt !== to.createdAt;
	}

	/** Once `set` shows the earlier attempt a refusal named settled, its words go: what `notice` becomes (114). */
	retire(set: ReplySetData, notice: Explained | null): Explained | null {
		const known = this.attempt;
		// Only a read of the set and copy it is of shows it settled (finding 62).
		if (known === null || known.replyset !== set.id || known.createdAt !== set.createdAt)
			return notice;
		// The attempt's reply is kept once a read shows it, so a later attempt of it retires the words (finding 122).
		known.reply ??= attemptReply(set, known.attempt);
		if (!attemptSettled(set, known.attempt, known.reply)) return notice;
		this.attempt = null;
		if (this.ceiling?.code === 'SEND_OUTCOME_UNKNOWN') this.setCeiling(null);
		if (notice?.code !== 'SEND_OUTCOME_UNKNOWN' || notice.offer !== 'outbound') return notice;
		if (notice === this.result?.notice) this.result = null;
		return null;
	}

	/**
	 * Lets go the command's own result once `set`, the newest accepted read, begun at `at`, settles it (`settledBy`; 188,
	 * 312): what `notice` becomes.
	 */
	settle(set: ReplySetData, at: number | undefined, notice: Explained | null): Explained | null {
		const result = this.result;
		const settled = settledBy(result, set, at);
		if (!settled) return notice;
		this.result = null;
		return notice === result?.notice ? settled.notice : notice;
	}
}
