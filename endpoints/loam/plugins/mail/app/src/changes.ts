/**
 * @fileoverview Changing the mailbox (the app's amendment, 4.1; step F7c), apart from its element so a test can drive it
 * with a scripted client. The person's choice is sent as ids or as a selection made from the view's own query, one
 * call per account (M44): never a call whose items span accounts, so `SELECTION_SPANS_ACCOUNTS` reaching the person
 * is a defect (A-T4). A change by ids names its `account`, so a message two accounts show is changed only where the
 * person saw it (12, point 9). The ids of the operations the last action made are kept for Undo (7). A change, an
 * undo or a resume over the policy's limits comes back `proposed`; it waits here, with Approve, which calls the held
 * `mail-operation-approve` with the digest `mail-operation-show` gave, and Loam asks the person in the slot (5.3).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import { type Explained, explain, type Offer, type UndoRefusal } from './errors.js';
import type { MailboxItem, Status } from './lists.js';
import type { MailClient } from './reply.js';
import type { Route } from './routes.js';
import { oneLine } from './text.js';

/** The most message ids one change takes; more go through a selection (the engine's 9.1). */
export const MOST_IDS = 200;
/** A chosen thread's pages are read to its end, this many at most, as the reply reads them. */
const MOST_THREAD_PAGES = 20;
/** The proposals list is read this many pages, of 100, to find an undo that waits. */
const MOST_PROPOSAL_PAGES = 5;

/** What the person asked for. `move` names the mailbox to move to, and its account: mail of no other is sent. */
export type ChangeKind = 'archive' | 'trash' | 'read' | 'unread' | 'flag' | 'unflag' | 'move';
export interface Change {
	kind: ChangeKind;
	mailbox?: number;
	account?: number;
}

/**
 * One thing the person chose: a thread of a list (with the list's account), a message (with its account, E6), or in
 * V2 the thread on screen, `each` message under its own account (E6).
 */
export interface Chosen {
	account: number | null;
	thread?: number;
	message?: number;
	each?: boolean;
}

/** The choice as calls: the parts, ids no mailbox shows now, and threads longer than the app reads. */
export interface Found {
	parts: Part[];
	leftOut: number;
	cut: number;
}

/** One call's worth of the choice: one account's ids, or one account's selection with its count. */
export type Part =
	| { account: number; messages: number[] }
	| { account: number; selection: number; count: number };

/** A selection's query, as the view shows it (the engine's 9.1): one per account. */
export interface Scope {
	account: number;
	query: Record<string, unknown>;
}

/** One mailbox's or destination's place count in `mail-operation-show`'s preview. */
export interface PreviewPlace {
	account?: number;
	mailbox?: number;
	provider?: string;
	role?: string;
	name?: { text?: string; trust?: string } | null;
	places?: number;
}

/** A proposal's preview in `mail-operation-show`: where it acts, by account, mailbox and class, and its digest. */
export interface ProposalPreview {
	approvable?: boolean;
	refused?: { code?: string; message?: string; retryable?: boolean } | null;
	proposal?: number;
	digest?: string;
	byAccount?: Array<{ account: number; provider?: string; places: number }>;
	byMailbox?: PreviewPlace[];
	destinations?: PreviewPlace[];
	byClass?: Record<string, number>;
	knownSenders?: { messages?: number; senders?: number } | null;
	unreturned?: number;
}

/** The fields of an operation (`mail-operation-show`, a change's result) the app reads. */
export interface OperationData {
	operation: number;
	command: string;
	state: string;
	asked?: Record<string, unknown> | null;
	query?: { trust?: string; written?: unknown } | null;
	messages?: number;
	places?: number;
	changed?: number;
	unchanged?: number;
	missing?: number;
	ignored?: number;
	waiting?: number;
	undoOf?: number | null;
	undoneBy?: number | null;
	error?: string | null;
	proposal?: {
		why?: string;
		proposedAt?: number;
		expiresAt?: number;
		approvedAt?: number | null;
		proposer?: { kind?: string; token?: string | null; name?: string | null } | null;
	} | null;
	preview?: ProposalPreview | null;
}

/** A proposal of the person's own action, offered for approval where it was made. */
export interface Waiting {
	operation: number;
	/** What it would do, in the app's words. */
	text: string;
	digest: string | null;
	/** True while Approve's call is in flight. */
	asking: boolean;
	/** The inbox's confirmation, while the person's answer waits there. */
	notification: string | null;
	/** How it stands, in the app's words. */
	note: string;
}

/** What the last action did, one line per operation or failure. */
export interface Outcome {
	operation: number | null;
	text: string;
	tone: 'info' | 'success' | 'danger';
	offer?: Offer;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The command and input of a change, without what it acts on. */
export function commandOf(change: Change): { command: string; input: Record<string, unknown> } {
	switch (change.kind) {
		case 'archive':
			return { command: 'mail-archive', input: {} };
		case 'trash':
			return { command: 'mail-trash', input: {} };
		case 'read':
			return { command: 'mail-mark', input: { read: true } };
		case 'unread':
			return { command: 'mail-mark', input: { read: false } };
		case 'flag':
			return { command: 'mail-mark', input: { flagged: true } };
		case 'unflag':
			return { command: 'mail-mark', input: { flagged: false } };
		default:
			return { command: 'mail-label', input: { mailbox: change.mailbox } };
	}
}

/** What an operation does, present and past, from its command and what it asked (the engine's facts, no content). */
export function verbsOf(data: Pick<OperationData, 'command' | 'asked'>): [string, string] {
	const asked = data.asked ?? {};
	switch (data.command) {
		case 'mail-archive':
			return ['Archive', 'Archived'];
		case 'mail-trash':
			return ['Move to the trash', 'Moved to the trash'];
		case 'mail-mark':
			if (asked.read === true) return ['Mark read', 'Marked read'];
			if (asked.read === false) return ['Mark unread', 'Marked unread'];
			if (asked.flagged === true) return ['Flag', 'Flagged'];
			return ['Clear the flag of', 'Cleared the flag of'];
		case 'mail-label':
			return asked.copy === true ? ['Copy', 'Copied'] : ['Move', 'Moved'];
		case 'mail-operation-undo':
			return ['Undo, putting back', 'Undone, put back'];
		case 'mail-operation-resume':
			return ['Carry on with', 'Carried on with'];
		default:
			return ['Change', 'Changed'];
	}
}

/** An operation's result as one line in the person's words. */
export function outcomeOf(data: OperationData): string {
	const [present, past] = verbsOf(data);
	const n = plural(data.messages ?? 0, 'message', 'messages');
	if (data.state === 'proposed') return `Waiting for your approval: ${present.toLowerCase()} ${n}`;
	if (data.state === 'running') return `${present} ${n}: running, see its progress`;
	if (data.state === 'stopped') return `${present} ${n}: stopped part-way`;
	const missing = data.missing ?? 0;
	return missing > 0
		? `${past} ${n}; ${plural(missing, 'was', 'were')} no longer there`
		: `${past} ${n}`;
}

/** What a proposal would do, as Approve offers it, with who proposed it: Loam's token, for the person's own change. */
export function proposalOf(data: OperationData): string {
	const [present] = verbsOf(data);
	const n = plural(data.messages ?? 0, 'message', 'messages');
	const by = data.proposal?.proposer;
	const name = oneLine(by?.name ?? '');
	const who =
		by?.kind === 'agent' ? (name ? `an agent (${name})` : 'an agent') : by ? 'a script' : '';
	const what =
		data.command === 'mail-operation-undo' && typeof data.undoOf === 'number'
			? `Undo change ${data.undoOf}, putting back ${n}`
			: `${present} ${n}`;
	return `${what}, over what an agent may change alone${who ? `; proposed by ${who}` : ''}`;
}

/**
 * The choice grouped into parts of one account each, every id once and at most 200 a part. A pick with no account
 * (a message no mailbox shows now) is left out and counted.
 */
export function partsOf(
	groups: ReadonlyArray<{ account: number | null; messages: readonly number[] }>
): {
	parts: Part[];
	leftOut: number;
} {
	const byAccount = new Map<number, Set<number>>();
	let leftOut = 0;
	for (const group of groups) {
		if (group.account === null) {
			leftOut += group.messages.length;
			continue;
		}
		const ids = byAccount.get(group.account) ?? new Set<number>();
		for (const id of group.messages) ids.add(id);
		byAccount.set(group.account, ids);
	}
	const parts: Part[] = [];
	for (const [account, ids] of [...byAccount].sort((a, b) => a[0] - b[0])) {
		const sorted = [...ids].sort((a, b) => a - b);
		for (let at = 0; at < sorted.length; at += MOST_IDS)
			parts.push({ account, messages: sorted.slice(at, at + MOST_IDS) });
	}
	return { parts, leftOut };
}

/**
 * "All of these" as the view's own query, one per account (4.1): each account's inbox for the merged inbox, the
 * mailbox shown, the search's words in each account, or a story in each account (V5, `{ story, account }`). A list
 * leaves out the threads a snooze holds, so its selection does too (`snoozed: false`, E9); "all of these" is not
 * offered over a mailbox's snoozed threads.
 */
export function scopesOf(route: Route, status: Status | null, searched: string): Scope[] {
	const accounts = status?.accounts ?? [];
	if (route.view === 'story')
		return accounts.map((account) => ({ account: account.account, query: { story: route.story } }));
	if (route.view === 'search')
		return searched
			? accounts.map((account) => ({ account: account.account, query: { text: searched } }))
			: [];
	if (route.view === 'mailbox') {
		if (route.snoozed) return [];
		const owner = accounts.find((account) =>
			account.mailboxes.some((mailbox) => mailbox.mailbox === route.mailbox)
		);
		return owner
			? [{ account: owner.account, query: { mailbox: route.mailbox, snoozed: false } }]
			: [];
	}
	if (route.view !== 'inbox') return [];
	return accounts.flatMap((account) =>
		account.mailboxes
			.filter((mailbox) => mailbox.role === 'inbox')
			.map((mailbox) => ({
				account: account.account,
				query: { mailbox: mailbox.mailbox, snoozed: false },
			}))
	);
}

/** The one account `accounts` name, which Move needs; null when they span accounts, none is known, or there are none. */
export function accountOf(accounts: ReadonlyArray<number | null>): number | null {
	const distinct = new Set(accounts);
	const [only] = [...distinct];
	return distinct.size === 1 && typeof only === 'number' ? only : null;
}

/** The accounts of the choice: of "all of these" when made, else of each pick. */
export function choiceAccounts(
	selected: readonly Part[],
	picks: readonly Chosen[]
): Array<number | null> {
	return selected.length > 0
		? selected.map((part) => part.account)
		: picks.map((pick) => pick.account);
}

/** A pick the element tracks by its row key (`t<thread>:<account>` or `m<message>`). */
export type KeyedChoice = Chosen & { key: string };

/**
 * Drops picks that are no longer in `shown`, or whose account attribution changed, once a read finished without
 * failing (#6734). Picks in `failedAccounts` stay when another account's refresh failed. Returns `chosen` unchanged
 * when loading, on a whole-list read failure, or when every pick stays.
 */
export function pruneChosen(
	chosen: readonly KeyedChoice[],
	shown: ReadonlyMap<string, number | null>,
	options: {
		loading: boolean;
		failed: boolean;
		failedAccounts?: ReadonlySet<number>;
	}
): readonly KeyedChoice[] {
	if (chosen.length === 0 || options.loading || options.failed) return chosen;
	const { failedAccounts } = options;
	const kept = chosen.filter((pick) => {
		if (pick.account !== null && failedAccounts?.has(pick.account)) return true;
		return shown.has(pick.key) && shown.get(pick.key) === pick.account;
	});
	return kept.length === chosen.length ? chosen : kept;
}

/** The mailboxes Move offers: the account's own, but its sent mailbox, into which the engine files nothing (4.1). */
export function targetsOf(
	mailboxes: readonly MailboxItem[],
	account: number | null
): MailboxItem[] {
	if (account === null) return [];
	return mailboxes.filter((mailbox) => mailbox.account === account && mailbox.role !== 'sent');
}

/**
 * Whether a settled proposal ran a change that Undo can revert (not dismissed, expired, still proposed, an unapproved
 * resume reverted to stopped, an undo, or already undone).
 */
function isUndoableApproval(data: OperationData): boolean {
	return (
		data.state !== 'dismissed' &&
		data.state !== 'expired' &&
		data.state !== 'proposed' &&
		data.proposal?.approvedAt !== null &&
		data.command !== 'mail-operation-undo' &&
		typeof data.undoOf !== 'number' &&
		typeof data.undoneBy !== 'number'
	);
}

/** The state of the person's changes: the last action, what it made wait, and Undo. */
export class Changes {
	readonly #client: MailClient;
	readonly #changed: () => void;
	/** Counts choices: a new one (or a view left) makes an action still reading the last one change nothing. */
	#choice = 0;
	/** Counts explicit choice changes (excluding automatic refresh pruning), so dispatched changes clear acted-on picks. */
	#selection = 0;
	/** Bumped on every user-initiated action or settlement so an in-flight background refresh drops stale results. */
	#action = 0;
	/** One read of what waits at a time; one asked meanwhile runs once after it. */
	#refreshing: Promise<void> | null = null;
	#refreshAgain = false;
	/** The proposals this app has seen end here (approved, dismissed, expired): a late read never offers one again. */
	readonly #settled = new Set<number>();
	/** Predicates reporting another view (V4, V5, V6) is mid-action, so Changes does not overlap it. */
	readonly #otherBusy: Array<() => boolean> = [];

	/** The operations the last action made, for Undo (section 7): until the next action. */
	last: number[] = [];
	outcomes: Outcome[] = [];
	waiting: Waiting[] = [];
	/** True while an action or an approval runs: every action is off meanwhile. */
	busy = false;
	/** "All of these": one selection per account, with the total the person sees. */
	selected: Part[] = [];

	constructor(client: MailClient, changed: () => void = () => {}) {
		this.#client = client;
		this.#changed = changed;
	}

	/** Registers a peer busy check (such as V6's `acting`) so inline changes never overlap another view's action. */
	guardWith(otherBusy: () => boolean): void {
		this.#otherBusy.push(otherBusy);
	}

	get #locked(): boolean {
		return this.busy || this.#otherBusy.some((busy) => busy());
	}

	/** How many messages "all of these" chose. */
	get selectedCount(): number {
		return this.selected.reduce((sum, part) => sum + ('count' in part ? part.count : 0), 0);
	}

	/** Generation of explicit choice changes (excludes refresh pruning), so a dispatched change clears acted-on picks. */
	get selection(): number {
		return this.#selection;
	}

	/** A new choice, a new search or another view: "all of these" is forgotten, and an action reading picks stops. */
	forget(): void {
		this.#choice++;
		this.#selection++;
		this.selected = [];
		this.#changed();
	}

	/** Refresh pruned a pick: stops an action still reading picks without treating surviving picks as a new choice. */
	prune(): void {
		this.#choice++;
		this.selected = [];
		this.#changed();
	}

	/**
	 * "All of these": a selection of each account's mail the view shows, by its own query, whose count is shown and
	 * sent as `expectedCount`. Says what failed, if anything did.
	 */
	async selectAll(scopes: readonly Scope[]): Promise<Explained | null> {
		if (this.#locked) return null;
		const choice = ++this.#choice;
		this.#selection++;
		this.#busy(true);
		const selected: Part[] = [];
		let failure: Explained | null = null;
		try {
			for (const scope of scopes) {
				const made = await this.#client.call<{ selection: number; count: number }>(
					'mail-selection-create',
					{ ...scope.query, account: scope.account }
				);
				if (choice !== this.#choice) return null;
				if (!made.success || !made.data) {
					failure = explain(made, 'change');
					break;
				}
				if (made.data.count > 0)
					selected.push({
						account: scope.account,
						selection: made.data.selection,
						count: made.data.count,
					});
			}
			this.selected = failure ? [] : selected;
			return failure;
		} finally {
			this.#busy(false);
		}
	}

	/**
	 * The ids of what the person picked, by account: a thread of a list is its messages read with `mail-thread-open`,
	 * under the list's account; V2's thread (`each`) is its messages, each under its own account; a message is itself,
	 * under its own account (E6). A thread longer than the app reads is counted in `cut`.
	 */
	async partsOfPicks(picks: readonly Chosen[]): Promise<Found | Explained> {
		const groups: Array<{ account: number | null; messages: number[] }> = [];
		let cut = 0;
		for (const pick of picks) {
			if (pick.message !== undefined) {
				groups.push({ account: pick.account, messages: [pick.message] });
				continue;
			}
			if (pick.thread === undefined) continue;
			let cursor: string | null = null;
			for (let page = 0; page < MOST_THREAD_PAGES; page++) {
				const input: Record<string, unknown> = { thread: pick.thread, limit: MOST_IDS };
				if (cursor !== null) input.cursor = cursor;
				const read = await this.#client.call<{
					messages: Array<{ message: number; account?: number | null }>;
					nextCursor: string | null;
				}>('mail-thread-open', input);
				if (!read.success || !read.data) return explain(read);
				for (const message of read.data.messages)
					groups.push({
						account: pick.each ? (message.account ?? null) : pick.account,
						messages: [message.message],
					});
				cursor = read.data.nextCursor;
				if (cursor === null) break;
			}
			if (cursor !== null) cut++;
		}
		return { ...partsOf(groups), cut };
	}

	/**
	 * Resolves the choice and makes `change` of it, under one busy guard from the first read to the last call (4.1):
	 * "all of these" when made, else `picks`. A choice changed while its picks were read changes nothing and returns
	 * false so surviving picks stay.
	 */
	async perform(change: Change, picks: readonly Chosen[]): Promise<boolean> {
		if (this.#locked) return false;
		const choice = this.#choice;
		this.#busy(true);
		try {
			const found: Found | Explained =
				this.selected.length > 0
					? { parts: this.selected, leftOut: 0, cut: 0 }
					: await this.partsOfPicks(picks);
			if (choice !== this.#choice) return false;
			if (!('parts' in found)) {
				this.outcomes = [{ operation: null, text: `Not done: ${found.text}`, tone: 'danger' }];
				return true;
			}
			await this.#apply(change, found);
			return true;
		} finally {
			this.#busy(false);
		}
	}

	/** Makes `change` of `parts`, one call each, none spanning accounts. A new action: Undo then undoes this one. */
	async apply(change: Change, parts: readonly Part[], leftOut = 0): Promise<void> {
		if (this.#locked) return;
		this.#busy(true);
		try {
			await this.#apply(change, { parts: [...parts], leftOut, cut: 0 });
		} finally {
			this.#busy(false);
		}
	}

	async #apply(change: Change, found: Found): Promise<void> {
		const { parts, leftOut, cut } = found;
		if (parts.length === 0 && leftOut === 0 && cut === 0) return;
		this.last = [];
		this.outcomes = [];
		const { command, input } = commandOf(change);
		let elsewhere = 0;
		for (const part of parts) {
			// A move files mail into one account's mailbox: another account's part is not sent (the engine refuses it).
			if (
				change.kind === 'move' &&
				change.account !== undefined &&
				part.account !== change.account
			) {
				elsewhere += 'messages' in part ? part.messages.length : part.count;
				continue;
			}
			const target =
				'selection' in part
					? { selection: part.selection, expectedCount: part.count }
					: { messages: part.messages, account: part.account };
			const result = await this.#client.call<OperationData>(command, { ...target, ...input });
			await this.#took(result, 'change');
		}
		// A selection is acted on once: the next "all of these" makes a new one.
		this.selected = [];
		if (leftOut > 0)
			this.outcomes.push({
				operation: null,
				text: `${plural(leftOut, 'message', 'messages')} no mailbox shows now ${leftOut === 1 ? 'was' : 'were'} left out`,
				tone: 'info',
			});
		if (elsewhere > 0)
			this.outcomes.push({
				operation: null,
				text: `${plural(elsewhere, 'message', 'messages')} of another account ${elsewhere === 1 ? 'was' : 'were'} not moved`,
				tone: 'info',
			});
		if (cut > 0)
			this.outcomes.push({
				operation: null,
				text: `${plural(cut, 'thread is', 'threads are')} longer than the app reads: ${cut === 1 ? 'its' : 'their'} later messages were not changed`,
				tone: 'info',
			});
		this.#changed();
	}

	/**
	 * Undo: undoes every operation the last action made. The undos are not undone in turn. An operation whose undo
	 * failed in a way that offers Retry stays for the next Undo (#5723), and so does one refused only because too many
	 * changes wait for approval (#5914). The offer `waiting` alone doesn't keep it: an undo that already waits has it too.
	 */
	async undo(): Promise<void> {
		if (this.#locked || this.last.length === 0) return;
		this.#busy(true);
		this.outcomes = [];
		try {
			// `last` is not emptied first: `settle` may start a new set meanwhile, which a failed undo must not join.
			for (const operation of [...this.last]) {
				const said = await this.#undo(operation);
				if (said && said.offer !== 'retry' && said.code !== 'POLICY_LIMIT')
					this.last = this.last.filter((each) => each !== operation);
			}
		} finally {
			this.#busy(false);
		}
	}

	/**
	 * Undoes one operation (V7's Undo), and says how it went. A refusal is worded from what `mail-operation-show` and
	 * the proposals list say about the operation (section 8). An operation undone here leaves the last action's Undo.
	 */
	async undoOne(operation: number): Promise<Explained | null> {
		if (this.#locked) return null;
		this.#busy(true);
		this.outcomes = [];
		try {
			return await this.#undo(operation);
		} finally {
			this.#busy(false);
		}
	}

	async #undo(operation: number): Promise<Explained | null> {
		const result = await this.#client.call<OperationData>('mail-operation-undo', { operation });
		if (result.success) {
			this.last = this.last.filter((each) => each !== operation);
			await this.#took(result, 'undo', false);
			return null;
		}
		const refusal =
			result.error?.code === 'INVALID_INPUT' ? await this.refusalOf(operation) : undefined;
		const said = explain(result, 'undo', refusal);
		this.outcomes.push({
			operation,
			text: `Not undone: ${said.text}`,
			tone: 'danger',
			...(said.offer === 'waiting' ? { offer: said.offer } : {}),
		});
		this.#changed();
		return said;
	}

	/** Why an undo of `operation` was refused, from its state and the proposals waiting (an undo names it in `undoOf`). */
	async refusalOf(operation: number): Promise<UndoRefusal | undefined> {
		if (await this.undoWaits(operation)) return 'waiting';
		const shown = await this.#client.call<OperationData>('mail-operation-show', {
			operation,
			limit: 1,
		});
		if (!shown.success || !shown.data) return undefined;
		if (typeof shown.data.undoneBy === 'number') return 'undone';
		if (shown.data.state === 'stopped' || (shown.data.waiting ?? 0) > 0) return 'stopped';
		return undefined;
	}

	/** Whether a proposed undo of `operation` waits (`undoneBy` counts only an undo that has started). */
	async undoWaits(operation: number): Promise<boolean> {
		let cursor: string | null = null;
		for (let page = 0; page < MOST_PROPOSAL_PAGES; page++) {
			const input: Record<string, unknown> = { proposed: true, limit: 100 };
			if (cursor !== null) input.cursor = cursor;
			const listed = await this.#client.call<{
				operations: OperationData[];
				nextCursor: string | null;
			}>('mail-operation-list', input);
			if (!listed.success || !listed.data) return false;
			if (listed.data.operations.some((each) => each.undoOf === operation)) return true;
			cursor = listed.data.nextCursor;
			if (cursor === null) return false;
		}
		return false;
	}

	/** Offers an operation that waits for approval here, as V7 does for one it shows. */
	async offer(operation: number): Promise<void> {
		if (this.#isWaiting(operation) || this.#settled.has(operation)) return;
		await this.#wait(operation);
	}

	/**
	 * Records a proposal settled from V6 (`waiting`): drops it from the inline waiting list, remembers it as settled,
	 * and keeps an approved non-undo operation available for Undo. Repeated settlement of an already-settled operation
	 * is a no-op so a later V6 refresh never overwrites an Undo set recorded by an earlier inline refresh. When the
	 * proposal came from the current action's own waiting list (`had`), it joins `last`; otherwise approving another
	 * agent's proposal starts a new Undo set (section 7: "until the next action").
	 */
	settle(operation: number, data?: OperationData): void {
		if (this.#settled.has(operation)) return;
		this.#action++;
		const had = this.#isWaiting(operation);
		this.#drop(operation);
		this.#settled.add(operation);
		let updatedLast = false;
		if (data && isUndoableApproval(data)) {
			if (had) {
				if (!this.last.includes(operation)) {
					this.last.push(operation);
					updatedLast = true;
				}
			} else {
				this.last = [operation];
				this.outcomes = [{ operation, text: `Approved: ${outcomeOf(data)}`, tone: 'success' }];
				updatedLast = true;
			}
		}
		if (had || updatedLast) this.#changed();
	}

	/** Dismisses an open proposal waiting here (`mail-operation-dismiss`, E4). */
	async dismiss(operation: number): Promise<void> {
		const waiting = this.waiting.find((each) => each.operation === operation);
		if (!waiting || waiting.asking || this.#locked) return;
		this.#busy(true);
		try {
			this.#put(operation, { asking: true, notification: null, note: 'Dismissing' });
			const result = await this.#client.call<OperationData>('mail-operation-dismiss', {
				operation,
			});
			if (result.success && result.data) {
				this.#ended(operation, { ...result.data, state: 'dismissed' });
				return;
			}
			const said = explain(result, 'dismiss');
			if (said.offer === 'reread') {
				const shown = await this.#show(operation);
				if (shown && shown.state !== 'proposed') {
					this.#ended(operation, shown);
					return;
				}
			}
			this.#put(operation, { asking: false, note: said.text });
		} finally {
			if (this.waiting.some((each) => each.operation === operation && each.asking))
				this.#put(operation, { asking: false });
			this.#busy(false);
		}
	}

	/**
	 * Approve: reads the proposal's preview for its digest, then calls the held `mail-operation-approve`, which Loam
	 * confirms in the slot with the same preview. Its outcome is 5.3's. It holds the busy guard until the person
	 * answers, so no action interleaves with it.
	 */
	async approve(operation: number): Promise<void> {
		const waiting = this.waiting.find((each) => each.operation === operation);
		if (!waiting || waiting.asking || this.#locked) return;
		this.#busy(true);
		try {
			this.#put(operation, { asking: true, notification: null, note: 'Reading what it would do' });
			const shown = await this.#show(operation);
			if (!shown) return;
			if (shown.state !== 'proposed') {
				this.#ended(operation, shown);
				return;
			}
			const digest = shown.preview?.digest ?? null;
			this.#put(operation, {
				text: proposalOf(shown),
				digest,
				note: 'Confirm it in Loam to approve it',
			});
			const result = await this.#client.call<OperationData>('mail-operation-approve', {
				operation,
				digest,
			});
			await this.#answered(operation, result);
		} finally {
			if (this.waiting.some((each) => each.operation === operation && each.asking))
				this.#put(operation, { asking: false });
			this.#busy(false);
		}
	}

	/**
	 * Reads again what waits (an update, M45, or reopening): an answer given in the inbox, by `confirmation-get`; any
	 * other, by the operation's state, which a released approval has moved on. One read runs at a time; one asked
	 * meanwhile runs once after it. Nothing is read while an action or an approval runs: the next update reads it.
	 */
	refresh(): Promise<void> {
		if (this.#refreshing) {
			this.#refreshAgain = true;
			return this.#refreshing;
		}
		this.#refreshing = (async () => {
			try {
				do {
					this.#refreshAgain = false;
					await this.#refreshOnce();
				} while (this.#refreshAgain);
			} finally {
				this.#refreshing = null;
			}
		})();
		return this.#refreshing;
	}

	async #refreshOnce(): Promise<void> {
		if (this.#locked || this.waiting.length === 0) return;
		const action = this.#action;
		for (const waiting of [...this.waiting]) {
			if (action !== this.#action || this.#locked) return;
			if (!this.#isWaiting(waiting.operation)) continue;
			if (waiting.notification) {
				const read = await this.#client.call<{
					state: string;
					result?: CommandResult<OperationData>;
				}>('confirmation-get', { notification: waiting.notification });
				if (action !== this.#action || this.#locked) return;
				if (!this.#isWaiting(waiting.operation)) continue;
				if (read.success && read.data) {
					const { state, result } = read.data;
					if (state === 'confirmed' && result) {
						await this.#answered(waiting.operation, result, action);
						continue;
					}
					if (state === 'declined' || state === 'withdrawn') {
						this.#put(waiting.operation, { notification: null, note: 'Not approved' });
						continue;
					}
					if (state === 'expired') {
						this.#put(waiting.operation, {
							notification: null,
							note: 'The question expired before you answered',
						});
						continue;
					}
					if (state === 'pending') continue;
				}
			}
			const shown = await this.#show(waiting.operation, false);
			if (action !== this.#action || this.#locked) return;
			if (shown && shown.state !== 'proposed') this.#ended(waiting.operation, shown);
		}
	}

	/**
	 * A held approval's outcome (5.3): done, declined, waiting in the inbox or the shell, or changed since. Nothing
	 * when the proposal no longer waits here, so one outcome is never taken twice. Every settled outcome forgets the
	 * inbox's confirmation, so it is not read again.
	 */
	async #answered(
		operation: number,
		result: CommandResult<OperationData>,
		action?: number
	): Promise<void> {
		if (!this.#isWaiting(operation)) return;
		if (result.success && result.data) {
			this.#drop(operation);
			this.#settled.add(operation);
			const data = result.data;
			// The approved change can be undone; an approved undo is not undone in turn.
			if (isUndoableApproval(data) && !this.last.includes(operation)) this.last.push(operation);
			this.outcomes.push({
				operation,
				text: `Approved: ${outcomeOf(data)}`,
				tone: 'success',
			});
			this.#changed();
			return;
		}
		const code = result.error?.code ?? '';
		const details = result.error?.details as { notification?: string } | undefined;
		if (code === 'CONFIRMATION_PENDING' && typeof details?.notification === 'string') {
			this.#put(operation, {
				asking: false,
				notification: details.notification,
				note: explain(result, 'approve').text,
			});
			return;
		}
		const said = explain(result, 'approve');
		if (code === 'CONFIRMATION_PENDING') {
			// Asked in the shell already: its answer moves the operation on, which the next update reads (5.3).
			this.#put(operation, { asking: false, notification: null, note: said.text });
			return;
		}
		if (said.offer === 'reread') {
			// Changed since the person looked, or already decided: read it again.
			const shown = await this.#show(operation, action === undefined);
			if (action !== undefined && (action !== this.#action || this.#locked)) return;
			if (!shown || !this.#isWaiting(operation)) return;
			if (shown.state !== 'proposed') {
				this.#ended(operation, shown);
				return;
			}
			this.#put(operation, {
				asking: false,
				notification: null,
				text: proposalOf(shown),
				digest: shown.preview?.digest ?? null,
				note: said.text,
			});
			return;
		}
		this.#put(operation, { asking: false, notification: null, note: said.text });
	}

	/** Reads an operation; a failure is said on its row when `say`. */
	async #show(operation: number, say = true): Promise<OperationData | null> {
		const shown = await this.#client.call<OperationData>('mail-operation-show', {
			operation,
			limit: 1,
		});
		if (shown.success && shown.data) return shown.data;
		if (say) this.#put(operation, { asking: false, note: explain(shown).text });
		return null;
	}

	/** A proposal no longer waits: approved (it ran or runs), dismissed or expired. Nothing when it was taken already. */
	#ended(operation: number, data: OperationData): void {
		if (!this.#isWaiting(operation)) return;
		this.#drop(operation);
		this.#settled.add(operation);
		// The approved change can be undone; dismissed, expired, unapproved, undo and already-undone operations add nothing.
		if (isUndoableApproval(data) && !this.last.includes(operation)) this.last.push(operation);
		const unapprovedStop = data.state === 'stopped' && data.proposal?.approvedAt === null;
		const text =
			data.state === 'dismissed'
				? 'Dismissed: nothing was changed'
				: data.state === 'expired'
					? 'It waited too long and expired: nothing was changed'
					: unapprovedStop
						? 'Not approved: still stopped part-way'
						: `Approved: ${outcomeOf(data)}`;
		this.outcomes.push({
			operation,
			text,
			tone:
				data.state === 'dismissed' || data.state === 'expired' || unapprovedStop
					? 'info'
					: 'success',
		});
		this.#changed();
	}

	/** Takes a change's or an undo's result: done or running joins the last action, proposed waits here. */
	async #took(
		result: CommandResult<OperationData>,
		doing: 'change' | 'undo',
		undoable = true
	): Promise<void> {
		if (!result.success || !result.data) {
			const said = explain(result, doing);
			this.outcomes.push({
				operation: null,
				text: `Not done: ${said.text}`,
				tone: 'danger',
				...(said.offer === 'waiting' ? { offer: said.offer } : {}),
			});
			this.#changed();
			return;
		}
		const data = result.data;
		if (data.state === 'proposed') {
			await this.#wait(data.operation, data);
			return;
		}
		if (undoable) this.last.push(data.operation);
		this.outcomes.push({ operation: data.operation, text: outcomeOf(data), tone: 'success' });
		this.#changed();
	}

	/** Puts a proposal among those waiting, with its preview's digest read for Approve. */
	async #wait(operation: number, data?: OperationData): Promise<void> {
		const entry: Waiting = {
			operation,
			text: data ? proposalOf(data) : `Change ${operation}`,
			digest: null,
			asking: false,
			notification: null,
			note: 'Waiting for your approval',
		};
		this.waiting = [...this.waiting.filter((each) => each.operation !== operation), entry];
		this.#changed();
		const shown = await this.#show(operation);
		if (shown?.state === 'proposed')
			this.#put(operation, { text: proposalOf(shown), digest: shown.preview?.digest ?? null });
		else if (shown) this.#ended(operation, shown);
	}

	#isWaiting(operation: number): boolean {
		return this.waiting.some((each) => each.operation === operation);
	}

	#put(operation: number, patch: Partial<Waiting>): void {
		this.waiting = this.waiting.map((each) =>
			each.operation === operation ? { ...each, ...patch } : each
		);
		this.#changed();
	}

	#drop(operation: number): void {
		this.waiting = this.waiting.filter((each) => each.operation !== operation);
	}

	#busy(busy: boolean): void {
		if (busy) this.#action++;
		this.busy = busy;
		this.#changed();
	}
}
