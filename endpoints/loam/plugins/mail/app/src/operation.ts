/**
 * @fileoverview V7, one operation (the app's amendment, section 4; jobs 4 and 10), apart from its element so a test can
 * drive it with a scripted client. It reads `mail-operation-show` (its state, `undoOf`, `undoneBy`, its counts) and
 * `mail-operation-list { proposed: true }`, whose items' `undoOf` names an operation with an undo waiting, since
 * `undoneBy` counts only an undo that has started; and from those two reads offers one action: Resume when it
 * stopped, Undo when it is done and not undone with no undo waiting, Cancel while it runs, Approve while it is a
 * proposal (4.1), and nothing while an undo of it waits (that is V6's to decide).
 */

import { type Changes, type OperationData, outcomeOf, verbsOf } from './changes.js';
import { type Explained, explain } from './errors.js';
import type { MailClient } from './reply.js';

/** How soon V7 reads a running operation's progress again, in milliseconds. */
export const POLL_RUNNING_MS = 2000;

/** The one action V7 offers. */
export type Action = 'resume' | 'undo' | 'cancel' | 'approve' | 'none';

/** The action an operation's state offers, given whether a proposed undo of it waits. */
export function actionOf(data: OperationData, undoWaits: boolean): Action {
	if (data.state === 'proposed') return 'approve';
	if (undoWaits) return 'none';
	if (data.state === 'running') return 'cancel';
	if (typeof data.undoneBy === 'number') return 'none';
	if (data.state === 'stopped') return 'resume';
	if (data.state === 'done') return 'undo';
	return 'none';
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const STATE_WORDS: Record<string, string> = {
	proposed: 'Waiting for your approval',
	running: 'Running',
	stopped: 'Stopped part-way',
	done: 'Done',
	dismissed: 'Dismissed: nothing was changed',
	expired: 'It waited too long and expired: nothing was changed',
};

/** An operation's progress and counts, in the app's words. */
export function linesOf(data: OperationData, undoWaits: boolean): string[] {
	const [present] = verbsOf(data);
	const lines = [
		`${present} ${plural(data.messages ?? 0, 'message', 'messages')}`,
		STATE_WORDS[data.state] ?? data.state,
	];
	const counts = [
		[data.changed, 'changed'],
		[data.unchanged, 'already as asked'],
		[data.missing, 'no longer there'],
		[data.waiting, 'still to do'],
	] as const;
	const said = counts
		.filter(([n]) => (n ?? 0) > 0)
		.map(([n, words]) => `${n} ${words}`)
		.join(', ');
	if (said) lines.push(`Places: ${said}`);
	if (typeof data.undoOf === 'number') lines.push(`It undoes change ${data.undoOf}`);
	if (typeof data.undoneBy === 'number') lines.push(`Undone by change ${data.undoneBy}`);
	if (undoWaits) lines.push('An undo of this is waiting for your approval');
	return lines;
}

/** V7's state and reads. */
export class OperationView {
	readonly #client: MailClient;
	readonly #changes: Changes;
	readonly #changed: () => void;
	/** Counts opens: what was begun for an operation the view has left writes nothing. */
	#epoch = 0;
	/** Counts readers: the latest owns `loading`. */
	#token = 0;

	operation: number | null = null;
	data: OperationData | null = null;
	undoWaits = false;
	lines: string[] = [];
	action: Action = 'none';
	loading = false;
	acting = false;
	note = '';
	notice: Explained | null = null;

	constructor(client: MailClient, changes: Changes, changed: () => void = () => {}) {
		this.#client = client;
		this.#changes = changes;
		this.#changed = changed;
	}

	/** Whether it still runs. */
	get running(): boolean {
		return this.data?.state === 'running';
	}

	/**
	 * Whether the view should read its progress again soon: it is open, it runs, nothing reads it or acts on it now (a
	 * read in flight re-arms the poll when it ends; an action reads it when it ends), and its last read did not fail: a
	 * refusal is not asked again every two seconds, and Retry reads it again.
	 */
	get shouldPoll(): boolean {
		return (
			this.operation !== null &&
			this.running &&
			!this.loading &&
			!this.acting &&
			this.notice === null
		);
	}

	/** Opens operation `id`: its state, and whether an undo of it waits. */
	async open(id: number): Promise<void> {
		this.#reset();
		this.operation = id;
		await this.refresh();
	}

	/**
	 * Reads it again (its progress, an update, or after an action). The latest reader owns `loading`; an earlier one
	 * still reading drops what it read, and a read for an operation the view has left writes nothing.
	 */
	async refresh(): Promise<void> {
		const id = this.operation;
		if (id === null) return;
		const epoch = this.#epoch;
		const token = ++this.#token;
		const current = () => epoch === this.#epoch && token === this.#token;
		this.loading = true;
		this.#changed();
		try {
			const [shown, waits] = await Promise.all([
				this.#client.call<OperationData>('mail-operation-show', { operation: id, limit: 1 }),
				this.#changes.undoWaits(id),
			]);
			if (!current()) return;
			if (!shown.success || !shown.data) {
				this.notice = explain(shown);
				return;
			}
			this.notice = null;
			this.data = shown.data;
			this.undoWaits = waits;
			this.lines = linesOf(shown.data, waits);
			this.action = actionOf(shown.data, waits);
			if (this.action === 'approve') await this.#changes.offer(id);
		} finally {
			if (current()) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	/** Forgets it, when the view leaves or the element is disconnected: nothing begun before writes after. */
	close(): void {
		this.#reset();
		this.#changed();
	}

	#reset(): void {
		this.#epoch++;
		this.operation = null;
		this.data = null;
		this.undoWaits = false;
		this.lines = [];
		this.action = 'none';
		this.loading = false;
		this.acting = false;
		this.note = '';
		this.notice = null;
	}

	/** Does the action offered, then reads the operation again, unless the view has moved on meanwhile. */
	async act(): Promise<void> {
		const id = this.operation;
		if (id === null || this.acting || this.action === 'none' || this.#changes.busy) return;
		const epoch = this.#epoch;
		const action = this.action;
		this.acting = true;
		this.note = '';
		this.#changed();
		let note = '';
		try {
			if (action === 'approve') {
				await this.#changes.approve(id);
				note = this.#changes.waiting.find((each) => each.operation === id)?.note ?? '';
			} else if (action === 'undo') {
				const refused = await this.#changes.undoOne(id);
				note = refused
					? `Not undone: ${refused.text}`
					: (this.#changes.outcomes.at(-1)?.text ?? '');
			} else {
				const command = action === 'resume' ? 'mail-operation-resume' : 'mail-operation-cancel';
				const result = await this.#client.call<OperationData & { stopping?: boolean }>(command, {
					operation: id,
				});
				if (!result.success || !result.data) note = `Not done: ${explain(result, 'change').text}`;
				else if (action === 'cancel')
					note = result.data.stopping ? 'It stops after the batch in hand' : 'It was not running';
				else note = outcomeOf(result.data);
			}
		} finally {
			if (epoch === this.#epoch) {
				this.acting = false;
				this.note = note;
				this.#changed();
			}
		}
		if (epoch === this.#epoch) await this.refresh();
	}
}
