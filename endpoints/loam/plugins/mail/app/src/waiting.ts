/**
 * @fileoverview V6, Waiting for you (the app's amendment, section 4; jobs 1, 10 and 11; step F7e), apart from its
 * element so a test can drive it with a scripted client. It shows three kinds of work waiting for the person:
 * proposals (`mail-operation-list { proposed: true }` + `mail-operation-show`), sender suggestions
 * (`mail-sender-list { suggested: true }` + `mail-sender-show`), and proposed stories (`mail-story-list`, filtered to
 * `proposed`). Proposals can be approved (held, `mail-operation-approve` with 5.3's outcomes) or dismissed
 * (`mail-operation-dismiss`, E4); sender suggestions and proposed stories can be dismissed (`mail-sender-dismiss`, E4;
 * `mail-story-dismiss`). Q1 (c)'s accept path (F7g): Accept sends a suggestion's decision through the same held batch
 * as V4, `mail-sender-screen-batch` after its preview `mail-sender-screen-batch-show` (`decisions.ts`, 5.3).
 */

import type { CommandResult } from '@lushly-dev/loam-sdk';
import {
	type Changes,
	type OperationData,
	outcomeOf,
	type PreviewPlace,
	verbsOf,
} from './changes.js';
import { type Decided, decideSenders, inboxOutcome } from './decisions.js';
import { type Explained, explain } from './errors.js';
import type { MailClient } from './reply.js';
import { dateOf, oneLine, who } from './text.js';

const MOST_PAGES = 5;
const PAGE_LIMIT = 100;
const STORY_PAGE_LIMIT = 200;

export interface ProposerInfo {
	kind?: string;
	token?: string | null;
	name?: string | null;
}

/** One sender of `mail-sender-list { suggested: true }`. */
export interface ListedSender {
	sender: number;
	written?: number;
	content?: {
		trust?: string;
		address?: string | null;
		name?: string | null;
		domain?: string | null;
	};
}

/** One suggestion inside `mail-sender-show`'s `suggestions`. */
export interface OpenSuggestion {
	suggestion: number;
	sender: number;
	decision: string;
	proposer?: ProposerInfo | null;
	createdAt?: number;
	state: string;
	closedAt?: number | null;
}

/** `mail-sender-show`'s result, the fields V6 reads. */
export interface ShownSender {
	sender: number;
	written?: number;
	decision?: { decision?: string; decidedAt?: number } | null;
	classes?: { blocked?: number; known?: number; bulk?: number; unknown?: number } | null;
	content?: { trust?: string; address?: string | null; name?: string | null };
	suggestions?: OpenSuggestion[];
}

/** One story of `mail-story-list`. */
export interface ListedStory {
	story: number;
	kind: string;
	by: string;
	proposed?: boolean;
	proposer?: ProposerInfo | null;
	proposedAt?: number;
	messages: number;
	firstDate?: number;
	lastDate?: number;
	content?: { trust?: string; title?: string | null };
}

/** One proposal as V6 shows it, with its preview separated from content (section 6). */
export interface WaitingProposal {
	operation: number;
	/** Engine fact: what the proposal would do and how many messages it touches. */
	title: string;
	/** Engine fact: who proposed it and when it expires. */
	proposer: string;
	/** Labelled content: the query the proposer wrote, escaped as one line. Empty if none. */
	query: string;
	/** Engine facts: counts by account. */
	accounts: string[];
	/** Labelled content: mailbox names from the provider with their place counts. */
	mailboxes: string[];
	/** Labelled content: destination mailbox names with their place counts, if any. */
	destinations: string[];
	/** Engine fact: counts by screening class. */
	classes: string;
	/** Engine fact: how many messages come from senders the person knows. */
	knownLine: string;
	/** Engine fact: unreturned messages counted, if any. */
	unreturnedLine: string;
	/** Whether `mail-operation-show` says this proposal can be approved right now. */
	approvable: boolean;
	digest: string | null;
	/** True while Approve or Dismiss is in flight for this proposal. */
	acting: boolean;
	/** Inbox confirmation id while waiting for the person's answer in Loam's inbox. */
	notification: string | null;
	/** Current status or refusal in the person's words. */
	note: string;
}

/** One sender suggestion as V6 shows it. */
export interface WaitingSuggestion {
	suggestion: number;
	sender: number;
	/** Labelled content: display name with address beside it (A-T2). */
	senderLine: string;
	/** Engine fact: what decision was suggested. */
	decision: string;
	/** The suggested decision as the engine names it (`in` or `out`), which Accept sends (Q1 (c)). */
	suggested: string;
	/** Whether Accept is offered: a suggestion of in or out. */
	canAccept: boolean;
	/** Inbox confirmation id while the person's answer to an Accept waits in Loam's inbox. */
	notification: string | null;
	/** What Accept would change, as `mail-sender-screen-batch-show` gives it and Loam asks to confirm (5.3). */
	preview: string[];
	/** Engine fact: who suggested it. */
	proposer: string;
	/** Engine facts: sender history and class counts. */
	facts: string;
	acting: boolean;
	note: string;
}

/** One proposed story as V6 shows it. */
export interface WaitingStory {
	story: number;
	/** Labelled content: the story's title, escaped as one line. */
	title: string;
	/** Engine fact: kind, proposer, message count. */
	about: string;
	acting: boolean;
	note: string;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const CLASS_LABELS: Record<string, string> = {
	known: 'from senders you know',
	unknown: 'from people new to you',
	bulk: 'bulk or list',
	blocked: 'blocked',
	own: 'your own',
};

/** Who proposed an operation, suggestion or story, in the app's words. */
export function proposerOf(proposer: ProposerInfo | null | undefined): string {
	const name = oneLine(proposer?.name ?? '');
	if (proposer?.kind === 'agent') return name ? `an agent (${name})` : 'an agent';
	if (proposer?.kind === 'human') return 'you';
	if (proposer?.kind === 'script') return 'a script';
	return 'an unknown caller';
}

/** Formats a proposal's labelled query safely as one line of text. */
export function queryTextOf(
	query: { trust?: string; written?: unknown } | null | undefined
): string {
	const written = query?.written;
	if (written === undefined || written === null) return '';
	if (typeof written === 'object' && !Array.isArray(written)) {
		return Object.entries(written as Record<string, unknown>)
			.map(
				([key, value]) =>
					`${oneLine(key)}: ${typeof value === 'string' ? oneLine(value) : oneLine(JSON.stringify(value))}`
			)
			.join(', ');
	}
	return oneLine(typeof written === 'string' ? written : JSON.stringify(written));
}

function placeLine(place: PreviewPlace): string {
	const name = oneLine(place.name?.text ?? '') || `Mailbox ${place.mailbox ?? '?'}`;
	return `${name}: ${plural(place.places ?? 0, 'place', 'places')}`;
}

/** Formats `mail-operation-show` for a proposal in V6 (section 4, section 6, M47). */
export function proposalViewOf(data: OperationData): WaitingProposal {
	const [present] = verbsOf(data);
	const count = plural(data.messages ?? 0, 'message', 'messages');
	const title =
		data.command === 'mail-operation-undo' && typeof data.undoOf === 'number'
			? `Undo change ${data.undoOf}, putting back ${count}`
			: `${present} ${count}`;
	const expires = dateOf(data.proposal?.expiresAt);
	const proposer = `Proposed by ${proposerOf(data.proposal?.proposer)}${expires ? ` · expires ${expires}` : ''}`;
	const preview = data.preview;
	const accounts = (preview?.byAccount ?? []).map(
		(acc) =>
			`Account ${acc.account}${acc.provider ? ` (${oneLine(acc.provider)})` : ''}: ${plural(acc.places, 'place', 'places')}`
	);
	const mailboxes = (preview?.byMailbox ?? []).map(placeLine);
	const destinations = (preview?.destinations ?? []).map((dest) => `Into ${placeLine(dest)}`);
	const classes = Object.entries(preview?.byClass ?? {})
		.filter(([, n]) => n > 0)
		.map(([klass, n]) => `${n} ${CLASS_LABELS[klass] ?? oneLine(klass)}`)
		.join(', ');
	const known = preview?.knownSenders;
	const knownLine =
		known === null || known === undefined
			? ''
			: (known.messages ?? 0) > 0
				? `Includes ${plural(known.messages ?? 0, 'message', 'messages')} from ${plural(known.senders ?? 0, 'sender', 'senders')} you know`
				: 'No messages from senders you know';
	const unreturned = preview?.unreturned ?? 0;
	const unreturnedLine =
		unreturned > 0
			? `${plural(unreturned, 'message', 'messages')} listed by your provider but not returned`
			: '';
	const approvable = preview?.approvable !== false;
	const refusedNote =
		!approvable && preview?.refused
			? explain(
					{
						error: {
							code: preview.refused.code ?? 'UNKNOWN',
							message: preview.refused.message ?? '',
							retryable: preview.refused.retryable,
						},
					},
					'approve'
				).text
			: '';
	return {
		operation: data.operation,
		title,
		proposer,
		query: queryTextOf(data.query),
		accounts,
		mailboxes,
		destinations,
		classes,
		knownLine,
		unreturnedLine,
		approvable,
		digest: preview?.digest ?? null,
		acting: false,
		notification: null,
		note: refusedNote,
	};
}

/** Formats one open sender suggestion for V6. */
export function suggestionViewOf(
	sender: ShownSender,
	suggestion: OpenSuggestion
): WaitingSuggestion {
	const decision =
		suggestion.decision === 'in'
			? 'Suggested: screen in (let their mail into your inbox)'
			: suggestion.decision === 'out'
				? 'Suggested: screen out (block their mail)'
				: `Suggested: ${oneLine(suggestion.decision)}`;
	const parts: string[] = [];
	const written = sender.written ?? 0;
	parts.push(
		written > 0
			? `You have written to them ${plural(written, 'time', 'times')}`
			: 'Never written to'
	);
	if (sender.classes) {
		const classParts = (['known', 'unknown', 'bulk', 'blocked'] as const)
			.filter((key) => (sender.classes?.[key] ?? 0) > 0)
			.map((key) => `${sender.classes?.[key]} ${CLASS_LABELS[key] ?? key}`);
		if (classParts.length > 0) parts.push(classParts.join(', '));
	}
	return {
		suggestion: suggestion.suggestion,
		sender: sender.sender,
		senderLine: who(sender.content),
		decision,
		suggested: suggestion.decision,
		canAccept: suggestion.decision === 'in' || suggestion.decision === 'out',
		proposer: `Suggested by ${proposerOf(suggestion.proposer)}`,
		facts: parts.join(' · '),
		acting: false,
		notification: null,
		preview: [],
		note: '',
	};
}

/** Formats one proposed story for V6. */
export function storyViewOf(story: ListedStory): WaitingStory {
	const kind =
		story.kind === 'cohort'
			? 'cohort'
			: story.kind === 'situation'
				? 'situation'
				: oneLine(story.kind) || 'proposed';
	return {
		story: story.story,
		title: oneLine(story.content?.title) || 'Untitled story',
		about: `Proposed ${kind} story by ${proposerOf(story.proposer)} · ${plural(story.messages, 'message', 'messages')}`,
		acting: false,
		note: '',
	};
}

/** V6's state, reads and actions. */
export class WaitingView {
	readonly #client: MailClient;
	readonly #changes: Changes | undefined;
	readonly #changed: () => void;
	#epoch = 0;
	#token = 0;
	/** Pending inbox confirmation ids kept across close/open so reopening V6 reads their outcome (5.3). */
	readonly #pendingNotifications = new Map<number, string>();
	/** Accepts whose answer waits in Loam's inbox, by suggestion, kept across close/open as proposals' are (5.3). */
	readonly #pendingAccepts = new Map<
		number,
		{ notification: string; names: Map<number, string>; sender: number }
	>();
	/** The action running, so only it releases `acting`: a held call keeps V6 busy even after it is left (5.3). */
	#action = 0;
	/** The V6 opening the running action began in: a V6 opened since reads itself while it runs. */
	#actionEpoch = -1;
	/** Whether V6 is open, so an action that settles after it was left says its outcome on the next opening. */
	#open = false;
	/** An outcome that settled while V6 was closed, said when it opens next. */
	#lateOutcome = '';

	loading = false;
	acting = false;
	notice: Explained | null = null;
	proposals: WaitingProposal[] = [];
	suggestions: WaitingSuggestion[] = [];
	stories: WaitingStory[] = [];
	/** Note shown when `mail-story-list` still had more pages past V6's cap. */
	storiesNote = '';
	/** The last settled action's status note in V6 (approved or dismissed). */
	outcome = '';

	constructor(client: MailClient, changes?: Changes, changed: () => void = () => {}) {
		this.#client = client;
		this.#changes = changes;
		this.#changed = changed;
		changes?.guardWith(() => this.acting);
	}

	/** Whether an answer V6 asked for still waits, so M45's focus and tick read V6 again (5.3). */
	get outstanding(): boolean {
		return this.#pendingNotifications.size > 0 || this.#pendingAccepts.size > 0;
	}

	/** Opens V6 from a clean slate and reads all three waiting lists. */
	async open(): Promise<void> {
		this.#epoch++;
		this.#open = true;
		this.notice = null;
		this.outcome = this.#lateOutcome;
		this.#lateOutcome = '';
		this.storiesNote = '';
		this.proposals = [];
		this.suggestions = [];
		this.stories = [];
		await this.refresh();
	}

	/**
	 * Leaves V6 so any in-flight read drops its result; pending inbox confirmation ids stay for reopen (5.3). An action
	 * still out keeps V6 busy until it ends, and a held call's outcome is recorded whenever it comes.
	 */
	close(): void {
		this.#epoch++;
		this.#open = false;
		this.loading = false;
		this.notice = null;
		this.outcome = '';
		this.storiesNote = '';
		this.proposals = [];
		this.suggestions = [];
		this.stories = [];
		this.#changed();
	}

	/**
	 * Reads proposals, sender suggestions and proposed stories again, keeping any pending inbox confirmation ids on
	 * still-open proposals and checking `confirmation-get` for them (5.3). One section failing leaves the others shown.
	 */
	async refresh(): Promise<void> {
		if (this.#busyHere()) return;
		const epoch = this.#epoch;
		const token = ++this.#token;
		const current = () => epoch === this.#epoch && token === this.#token && !this.#busyHere();
		this.loading = true;
		this.#changed();
		try {
			// Check any pending inbox confirmations (including ones from before closing/reopening V6) first.
			for (const [operation, notification] of [...this.#pendingNotifications]) {
				const read = await this.#client.call<{
					state: string;
					result?: CommandResult<OperationData>;
				}>('confirmation-get', { notification });
				if (!current()) return;
				if (!read.success || !read.data) continue;
				const { state, result } = read.data;
				if (state === 'confirmed' && result) {
					if (result.success && result.data) {
						this.#changes?.settle(operation, result.data);
						this.outcome = `Approved: ${outcomeOf(result.data)}`;
						// Approved: no longer waiting for anyone, whatever the list read after does.
						this.proposals = this.proposals.filter((each) => each.operation !== operation);
					} else {
						this.outcome = explain(result, 'approve').text;
						this.#putProposal(operation, { notification: null, note: '' });
					}
					this.#pendingNotifications.delete(operation);
				} else if (state === 'declined' || state === 'withdrawn') {
					this.outcome = 'Not approved';
					this.#pendingNotifications.delete(operation);
					// Whatever the list read after does, the answer no longer waits on the row shown.
					this.#putProposal(operation, { notification: null, note: '' });
				} else if (state === 'expired') {
					this.outcome = 'The question expired before you answered';
					this.#pendingNotifications.delete(operation);
					this.#putProposal(operation, { notification: null, note: '' });
				}
			}

			// And any Accept answered in the inbox since (Q1 (c), 5.3).
			for (const [suggestion, pending] of [...this.#pendingAccepts]) {
				const settled = await inboxOutcome(this.#client, pending.notification, pending.names);
				if (!current()) return;
				if (!settled) continue;
				this.#pendingAccepts.delete(suggestion);
				this.outcome = acceptedText(settled);
				if (settled.kind === 'done') {
					this.suggestions = this.suggestions.filter((each) => each.sender !== pending.sender);
				} else {
					const senderStillPending = this.#acceptingSenders().has(pending.sender);
					this.suggestions = this.suggestions.map((each) =>
						each.suggestion === suggestion
							? { ...each, notification: null, note: '' }
							: each.sender === pending.sender && !senderStillPending
								? { ...each, canAccept: each.suggested === 'in' || each.suggested === 'out' }
								: each
					);
				}
			}

			const [proposalsRes, suggestionsRes, storiesRes] = await Promise.all([
				this.#readProposals(this.#pendingNotifications),
				this.#readSuggestions(),
				this.#readProposedStories(),
			]);
			if (!current()) return;

			let firstError: Explained | null = null;
			if ('items' in proposalsRes) {
				// An answer that began waiting while the other lists were read waits on its row too.
				this.proposals = proposalsRes.items.map((item) => {
					const notification = this.#pendingNotifications.get(item.operation);
					return notification && item.notification !== notification
						? { ...item, notification, note: 'Waiting for your answer in the inbox' }
						: item;
				});
				const openIds = new Set(proposalsRes.items.map((item) => item.operation));
				for (const id of [...this.#pendingNotifications.keys()]) {
					if (!openIds.has(id)) this.#pendingNotifications.delete(id);
				}
			} else firstError ??= proposalsRes.failed;
			if ('items' in suggestionsRes) {
				const waitingOn = this.#acceptingSenders();
				this.suggestions = suggestionsRes.items.map((item) => {
					const pending = this.#pendingAccepts.get(item.suggestion);
					if (pending)
						return {
							...item,
							notification: pending.notification,
							note: 'Waiting for your answer in the inbox',
						};
					// Another suggestion on a sender whose Accept waits: nothing is asked twice for one sender.
					return waitingOn.has(item.sender) ? { ...item, canAccept: false } : item;
				});
				if (suggestionsRes.failed) firstError ??= suggestionsRes.failed;
			} else firstError ??= suggestionsRes.failed;
			if ('items' in storiesRes) {
				this.stories = storiesRes.items;
				this.storiesNote = storiesRes.truncated
					? 'More stories exist than V6 checked; older proposed stories may not be shown'
					: '';
			} else firstError ??= storiesRes.failed;
			this.notice = firstError;
		} finally {
			if (epoch === this.#epoch && token === this.#token) {
				this.loading = false;
				this.#changed();
			}
		}
	}

	async #readProposals(
		pendingNotes: ReadonlyMap<number, string>
	): Promise<{ items: WaitingProposal[] } | { failed: Explained }> {
		const listed: OperationData[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MOST_PAGES; page++) {
			const input: Record<string, unknown> = { proposed: true, limit: PAGE_LIMIT };
			if (cursor !== null) input.cursor = cursor;
			const res = await this.#client.call<{
				operations: OperationData[];
				nextCursor: string | null;
			}>('mail-operation-list', input);
			if (!res.success || !res.data) return { failed: explain(res) };
			listed.push(...res.data.operations);
			cursor = res.data.nextCursor;
			if (cursor === null || res.data.operations.length === 0) break;
		}
		const shown = await Promise.all(
			listed.map((op) =>
				this.#client.call<OperationData>('mail-operation-show', {
					operation: op.operation,
					limit: 1,
				})
			)
		);
		const items: WaitingProposal[] = [];
		shown.forEach((res, index) => {
			const fallback = listed[index];
			if (!fallback) return;
			if (res.success && res.data) {
				if (res.data.state !== 'proposed') return;
				const item = proposalViewOf(res.data);
				const notification = pendingNotes.get(item.operation) ?? null;
				if (notification) {
					item.notification = notification;
					item.note = 'Waiting for your answer in the inbox';
				}
				items.push(item);
			} else {
				const item = proposalViewOf(fallback);
				item.approvable = false;
				item.note = explain(res).text;
				items.push(item);
			}
		});
		return { items };
	}

	async #readSuggestions(): Promise<
		{ items: WaitingSuggestion[]; failed?: Explained } | { failed: Explained }
	> {
		const senders: ListedSender[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MOST_PAGES; page++) {
			const input: Record<string, unknown> = { suggested: true, limit: PAGE_LIMIT };
			if (cursor !== null) input.cursor = cursor;
			const res = await this.#client.call<{
				senders: ListedSender[];
				nextCursor: string | null;
			}>('mail-sender-list', input);
			if (!res.success || !res.data) return { failed: explain(res) };
			senders.push(...res.data.senders);
			cursor = res.data.nextCursor;
			if (cursor === null || res.data.senders.length === 0) break;
		}
		const shown = await Promise.all(
			senders.map((entry) =>
				this.#client.call<ShownSender>('mail-sender-show', { sender: entry.sender })
			)
		);
		const items: WaitingSuggestion[] = [];
		let firstFailure: Explained | undefined;
		for (const res of shown) {
			if (!res.success || !res.data) {
				firstFailure ??= explain(res);
				continue;
			}
			for (const suggestion of res.data.suggestions ?? []) {
				if (suggestion.state === 'open') items.push(suggestionViewOf(res.data, suggestion));
			}
		}
		return firstFailure ? { items, failed: firstFailure } : { items };
	}

	async #readProposedStories(): Promise<
		{ items: WaitingStory[]; truncated: boolean } | { failed: Explained }
	> {
		const items: WaitingStory[] = [];
		let cursor: string | null = null;
		for (let page = 0; page < MOST_PAGES; page++) {
			const input: Record<string, unknown> = { limit: STORY_PAGE_LIMIT };
			if (cursor !== null) input.cursor = cursor;
			const res = await this.#client.call<{
				stories: ListedStory[];
				nextCursor: string | null;
			}>('mail-story-list', input);
			if (!res.success || !res.data) return { failed: explain(res) };
			for (const story of res.data.stories) {
				if (story.proposed === true || story.by === 'proposed') items.push(storyViewOf(story));
			}
			cursor = res.data.nextCursor;
			if (cursor === null || res.data.stories.length === 0) break;
		}
		return { items, truncated: cursor !== null };
	}

	/**
	 * Approves an open proposal (`mail-operation-approve`, held for a person; 5.3). Re-reads its preview for a fresh
	 * digest first, then settles according to 5.3's outcomes.
	 */
	async approveProposal(operation: number): Promise<void> {
		const item = this.proposals.find((each) => each.operation === operation);
		if (!item || item.acting || this.acting || this.#changes?.busy) return;
		// An answer already waits in the inbox: it is kept until it settles, and nothing is asked twice (5.3).
		if (item.notification || this.#pendingNotifications.has(operation)) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#actionEpoch = epoch;
		// Supersede any in-flight `refresh()` so it cannot overwrite the settled or pending state.
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.outcome = '';
		this.#putProposal(operation, {
			acting: true,
			notification: null,
			note: 'Reading what it would do',
		});
		try {
			const shown = await this.#client.call<OperationData>('mail-operation-show', {
				operation,
				limit: 1,
			});
			if (this.#epoch !== epoch) return;
			if (!shown.success || !shown.data) {
				this.#putProposal(operation, { acting: false, note: explain(shown).text });
				return;
			}
			if (shown.data.state !== 'proposed') {
				this.#settleProposal(operation, shown.data);
				return;
			}
			const fresh = proposalViewOf(shown.data);
			if (!fresh.approvable || !fresh.digest) {
				this.#replaceProposal(operation, { ...fresh, acting: false });
				return;
			}
			this.#replaceProposal(operation, {
				...fresh,
				acting: true,
				note: 'Confirm it in Loam to approve it',
			});
			const result = await this.#client.call<OperationData>('mail-operation-approve', {
				operation,
				digest: fresh.digest,
			});
			// Once asked, its outcome is recorded whatever the person opened since: a settled change for Undo, an inbox
			// answer to read on reopening (5.3).
			if (result.success && result.data) {
				this.#settleProposal(operation, result.data);
				return;
			}
			const code = result.error?.code ?? '';
			const details = result.error?.details as { notification?: string } | undefined;
			if (code === 'CONFIRMATION_PENDING' && typeof details?.notification === 'string') {
				this.#pendingNotifications.set(operation, details.notification);
				// A V6 opened since shows the answer waiting too, so its Approve asks nothing again.
				if (this.#epoch !== epoch)
					this.#putProposal(operation, {
						notification: details.notification,
						note: explain(result, 'approve').text,
					});
			}
			if (this.#epoch !== epoch) {
				if (code === 'CONFIRMATION_DECLINED') {
					const text = explain(result, 'approve').text;
					if (this.#open) this.outcome = text;
					else this.#lateOutcome = text;
				}
				return;
			}
			if (code === 'CONFIRMATION_PENDING' && typeof details?.notification === 'string') {
				this.#putProposal(operation, {
					acting: false,
					notification: details.notification,
					note: explain(result, 'approve').text,
				});
				return;
			}
			const said = explain(result, 'approve');
			if (code === 'CONFIRMATION_PENDING') {
				this.#putProposal(operation, { acting: false, notification: null, note: said.text });
				return;
			}
			if (said.offer === 'reread') {
				const reread = await this.#client.call<OperationData>('mail-operation-show', {
					operation,
					limit: 1,
				});
				if (this.#epoch !== epoch) return;
				if (reread.success && reread.data) {
					if (reread.data.state !== 'proposed') {
						this.#settleProposal(operation, reread.data);
						return;
					}
					this.#replaceProposal(operation, {
						...proposalViewOf(reread.data),
						acting: false,
						note: said.text,
					});
					return;
				}
			}
			this.#putProposal(operation, { acting: false, notification: null, note: said.text });
		} finally {
			if (
				this.#epoch === epoch &&
				this.proposals.some((each) => each.operation === operation && each.acting)
			)
				this.#putProposal(operation, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Dismisses an open proposal (`mail-operation-dismiss`, E4). */
	async dismissProposal(operation: number): Promise<void> {
		const item = this.proposals.find((each) => each.operation === operation);
		if (!item || item.acting || this.acting || this.#changes?.busy) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#actionEpoch = epoch;
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.outcome = '';
		// An answer waiting in the inbox stays kept until the dismissal settles the proposal (5.3).
		this.#putProposal(operation, { acting: true, note: 'Dismissing' });
		try {
			const result = await this.#client.call<OperationData>('mail-operation-dismiss', {
				operation,
			});
			if (this.#epoch !== epoch) return;
			if (result.success) {
				this.#pendingNotifications.delete(operation);
				this.#changes?.settle(
					operation,
					result.data ?? { operation, command: '', state: 'dismissed' }
				);
				this.proposals = this.proposals.filter((each) => each.operation !== operation);
				this.outcome = 'Dismissed: nothing was changed';
				this.#changed();
				return;
			}
			const said = explain(result, 'dismiss');
			if (said.offer === 'reread') {
				this.#pendingNotifications.delete(operation);
				this.#changes?.settle(operation);
				this.outcome = said.text;
				this.proposals = this.proposals.filter((each) => each.operation !== operation);
				this.#changed();
				return;
			}
			this.#putProposal(operation, { acting: false, note: said.text });
		} finally {
			if (
				this.#epoch === epoch &&
				this.proposals.some((each) => each.operation === operation && each.acting)
			)
				this.#putProposal(operation, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/**
	 * Accepts an open sender suggestion (Q1 (c)): its decision as a batch of one through `mail-sender-screen-batch`, held
	 * for the person, after its preview `mail-sender-screen-batch-show` (5.3). Deciding closes the suggestion.
	 */
	async acceptSuggestion(suggestion: number): Promise<void> {
		const item = this.suggestions.find((each) => each.suggestion === suggestion);
		if (!item?.canAccept || item.acting || this.acting || this.#changes?.busy) return;
		// An answer already waits in the inbox for this sender: it is kept until it settles, and nothing is asked twice,
		// on this suggestion or another on the same sender (5.3).
		if (item.notification || this.#acceptingSenders().has(item.sender)) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#actionEpoch = epoch;
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.outcome = '';
		this.#putSuggestion(suggestion, {
			acting: true,
			notification: null,
			preview: [],
			note: 'Reading what it would change',
		});
		const names = new Map([[item.sender, item.senderLine]]);
		let reread = false;
		try {
			const settled = await decideSenders(
				this.#client,
				[{ sender: item.sender, decision: item.suggested === 'out' ? 'out' : 'in' }],
				// What Loam will ask to confirm, shown on the suggestion before it asks (5.3).
				(lines) =>
					this.#putSuggestion(suggestion, { preview: lines, note: 'Confirm it in Loam to decide' }),
				() => this.#epoch === epoch
			);
			// Once asked, an inbox answer is kept whatever the person opened since, and read on reopening (5.3).
			if (settled.kind === 'inbox') {
				this.#pendingAccepts.set(suggestion, {
					notification: settled.notification,
					names,
					sender: item.sender,
				});
				// A V6 opened since shows the answer waiting too, and disables Accept on other suggestions on that sender.
				if (this.#epoch !== epoch && this.#open)
					this.#markAcceptPending(suggestion, item.sender, settled.notification, settled.text);
			}
			if (settled.kind === 'done' && this.#epoch !== epoch) {
				// Decided after the person left: a V6 opened since reads its suggestions again once this ends, so the ones
				// deciding closed leave and any made since stay (E3), and says the outcome; a closed one says it on opening.
				if (this.#open) {
					// Shown at once, and the read again restores any suggestion made since.
					this.suggestions = this.suggestions.filter((each) => each.sender !== item.sender);
					this.outcome = acceptedText(settled);
					reread = true;
				} else this.#lateOutcome = acceptedText(settled);
				return;
			}
			if (this.#epoch !== epoch || settled.kind === 'left') return;
			if (settled.kind === 'done') {
				// Deciding closes every open suggestion on the sender, not only this one (E3).
				this.suggestions = this.suggestions.filter((each) => each.sender !== item.sender);
				this.outcome = acceptedText(settled);
				return;
			}
			if (settled.kind === 'inbox') {
				this.#markAcceptPending(suggestion, item.sender, settled.notification, settled.text, true);
				return;
			}
			if (settled.kind === 'changed') {
				this.#putSuggestion(suggestion, {
					acting: false,
					notification: null,
					preview: settled.preview,
					note: settled.text,
				});
				return;
			}
			const note = settled.kind === 'failed' ? settled.said.text : settled.text;
			this.#putSuggestion(suggestion, { acting: false, notification: null, note });
		} finally {
			if (
				this.#epoch === epoch &&
				this.suggestions.some((each) => each.suggestion === suggestion && each.acting)
			)
				this.#putSuggestion(suggestion, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
			// A read begun before the decision may list what it closed: this one, begun after, supersedes it.
			if (reread)
				try {
					await this.refresh();
				} catch {
					// The decision stands: a read that could not be made is made at the next focus or opening.
				}
		}
	}

	/** Dismisses an open sender suggestion (`mail-sender-dismiss`, E4). */
	async dismissSuggestion(suggestion: number): Promise<void> {
		const item = this.suggestions.find((each) => each.suggestion === suggestion);
		if (!item || item.acting || this.acting || this.#changes?.busy) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#actionEpoch = epoch;
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.outcome = '';
		// An Accept whose answer waits stays kept: its outcome is still read and said (5.3).
		this.#putSuggestion(suggestion, { acting: true, note: 'Dismissing' });
		try {
			const result = await this.#client.call<{ suggestion: number; state: string }>(
				'mail-sender-dismiss',
				{ suggestion }
			);
			if (this.#epoch !== epoch) return;
			if (result.success) {
				this.suggestions = this.suggestions.filter((each) => each.suggestion !== suggestion);
				this.outcome = 'Suggestion dismissed';
				this.#changed();
				return;
			}
			const said = explain(result, 'dismiss');
			if (said.offer === 'reread') {
				this.outcome = said.text;
				this.suggestions = this.suggestions.filter((each) => each.suggestion !== suggestion);
				this.#changed();
				return;
			}
			this.#putSuggestion(suggestion, { acting: false, note: said.text });
		} finally {
			if (
				this.#epoch === epoch &&
				this.suggestions.some((each) => each.suggestion === suggestion && each.acting)
			)
				this.#putSuggestion(suggestion, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Dismisses a proposed story (`mail-story-dismiss`, job 11). */
	async dismissStory(story: number): Promise<void> {
		const item = this.stories.find((each) => each.story === story);
		if (!item || item.acting || this.acting || this.#changes?.busy) return;
		const epoch = this.#epoch;
		const action = ++this.#action;
		this.#actionEpoch = epoch;
		this.#token++;
		this.loading = false;
		this.acting = true;
		this.outcome = '';
		this.#putStory(story, { acting: true, note: 'Dismissing' });
		try {
			const result = await this.#client.call<{ story: number; state: string }>(
				'mail-story-dismiss',
				{ story }
			);
			if (this.#epoch !== epoch) return;
			if (result.success) {
				this.stories = this.stories.filter((each) => each.story !== story);
				this.outcome = 'Proposed story dismissed';
				this.#changed();
				return;
			}
			const code = result.error?.code ?? '';
			const said = explain(result, 'dismiss');
			if (code === 'STORY_NOT_FOUND' || code === 'INVALID_INPUT') {
				this.outcome = said.text;
				this.stories = this.stories.filter((each) => each.story !== story);
				this.#changed();
				return;
			}
			this.#putStory(story, { acting: false, note: said.text });
		} finally {
			if (this.#epoch === epoch && this.stories.some((each) => each.story === story && each.acting))
				this.#putStory(story, { acting: false });
			if (action === this.#action) this.acting = false;
			this.#changed();
		}
	}

	/** Whether an action begun in this opening of V6 runs: one begun in an earlier opening does not hold its reads. */
	#busyHere(): boolean {
		return this.acting && this.#actionEpoch === this.#epoch;
	}

	/** The senders an Accept's answer waits on. */
	#acceptingSenders(): Set<number> {
		return new Set([...this.#pendingAccepts.values()].map((each) => each.sender));
	}

	#settleProposal(operation: number, data: OperationData): void {
		this.#pendingNotifications.delete(operation);
		this.#changes?.settle(operation, data);
		this.proposals = this.proposals.filter((each) => each.operation !== operation);
		const text =
			data.state === 'dismissed'
				? 'Dismissed: nothing was changed'
				: data.state === 'expired'
					? 'It waited too long and expired: nothing was changed'
					: `Approved: ${outcomeOf(data)}`;
		if (this.#open) this.outcome = text;
		else this.#lateOutcome = text;
		this.#changed();
	}

	#markAcceptPending(
		suggestion: number,
		sender: number,
		notification: string,
		note: string,
		clearActing = false
	): void {
		this.suggestions = this.suggestions.map((each) =>
			each.suggestion === suggestion
				? { ...each, ...(clearActing ? { acting: false } : {}), notification, note }
				: each.sender === sender
					? { ...each, canAccept: false }
					: each
		);
		this.#changed();
	}

	#putProposal(operation: number, patch: Partial<WaitingProposal>): void {
		this.proposals = this.proposals.map((each) =>
			each.operation === operation ? { ...each, ...patch } : each
		);
		this.#changed();
	}

	#replaceProposal(operation: number, next: WaitingProposal): void {
		this.proposals = this.proposals.map((each) => (each.operation === operation ? next : each));
		this.#changed();
	}

	#putSuggestion(suggestion: number, patch: Partial<WaitingSuggestion>): void {
		this.suggestions = this.suggestions.map((each) =>
			each.suggestion === suggestion ? { ...each, ...patch } : each
		);
		this.#changed();
	}

	#putStory(story: number, patch: Partial<WaitingStory>): void {
		this.stories = this.stories.map((each) =>
			each.story === story ? { ...each, ...patch } : each
		);
		this.#changed();
	}
}

/** An accepted suggestion's outcome as V6 says it. */
function acceptedText(settled: Decided): string {
	if (settled.kind === 'done') return `Accepted: ${settled.lines.join('; ') || settled.text}`;
	if (settled.kind === 'failed') return settled.said.text;
	if (settled.kind === 'left') return '';
	return settled.text;
}
