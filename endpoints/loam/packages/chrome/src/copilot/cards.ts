/**
 * @fileoverview The panel's approval and suggestion cards (phase 5 specification, 3.2, 6.1, 6.2; P5-A8), drawn from the
 * kernel's records alone: `copilot-session-get` gives the confirmations and suggestions the agent port's half recorded
 * for the session, by id, and nothing of the runtime's events. A confirmation's Confirm and Decline call
 * `notification-act`, and a suggestion's "Run it" opens `palette-run`'s prompt from its record, each only on a person's
 * own press (a script's `click()` answers nothing) and on the palette interface, the person's. Every value is set as
 * text, never as markup.
 */

import type {
	CopilotConfirmationCardV1,
	CopilotSuggestionCardV1,
} from '@lushly-dev/loam-kernel/copilot';
import { previewWords } from '../preview-words.js';
import { chainWords } from '../settings/autonomy-words.js';
import type { CopilotPanelKernelV1 } from './conversation.js';

/** What `copilot-session-get` answers, as the cards read it. */
export interface SessionRecordsV1 {
	session: { id: string; taint: Array<{ source: string }> };
	turns: Array<{
		seq: number;
		state: string;
		calls?: ReadonlyArray<{
			callId?: string;
			command: string;
			unit?: { id: string; state: 'composed' | 'failed'; reason?: string };
		}>;
	}>;
	confirmations: CopilotConfirmationCardV1[];
	suggestions: CopilotSuggestionCardV1[];
}

/** An input as text, one line per field (phase 4's 7.2, as the inbox shows it). */
export const inputWords = (input: unknown): string => {
	if (input === null || typeof input !== 'object' || Array.isArray(input))
		return JSON.stringify(input) ?? '';
	const entries = Object.entries(input as Record<string, unknown>);
	return entries.length === 0
		? 'No input'
		: entries.map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join('\n');
};

/** Why the copilot asked, in words (6.2): the chain of rows, and taint's line when it lowered the mode. */
export function askedWords(
	card: Pick<CopilotConfirmationCardV1, 'asked'>,
	titleOf: (instance: string) => string = (instance) => instance
): string[] {
	const asked = card.asked;
	if (!asked) return [];
	// Taint's bound is said in its own line, with the sources (5.3), not as a row.
	const lines = asked.chain
		.filter((step) => step.id !== 'taint')
		.map((step) =>
			step.id === 'destructive'
				? 'Asked because it cannot be undone'
				: step.id === 'approval'
					? 'Asked because it needs a person’s approval'
					: step.id === 'sends'
						? 'Asked because it sends something out'
						: step.id === 'unsaid'
							? 'Asked because the app does not say what it changes'
							: step.id === 'outside'
								? 'Asked because an agent outside Loam is using an app that is not trusted'
								: step.id === 'unlisted'
									? 'Asked because an agent outside Loam is using a command that its app does not list'
									: step.id === 'target'
										? 'Asked because Loam could not tell which project it acts on'
										: chainWords(step, titleOf, undefined)
		);
	if (asked.reason === 'taint' && asked.sources.length > 0)
		lines.push(
			`Asked because the conversation includes content from ${asked.sources.map(titleOf).join(', ')}`
		);
	return lines;
}

/** How a confirmation ended, in words. */
export const endedWords = (state: CopilotConfirmationCardV1['state']): string =>
	state === 'confirmed'
		? 'Confirmed'
		: state === 'declined'
			? 'Declined'
			: state === 'expired'
				? 'Expired: no one answered within 10 minutes'
				: state === 'withdrawn'
					? 'Withdrawn'
					: 'Waiting for you';

/** Maximum confirmations answered by one `confirmation-group-act` call (phase 5 specification, 9.5). */
export const CONFIRMATION_GROUP_MAX = 20;

/**
 * Why a group of pending confirmations cannot be batch-confirmed (phase 5 specification, 9.5, T40, D180),
 * or `null` when "Confirm all" is allowed.
 */
export function groupConfirmBlocker(cards: readonly CopilotConfirmationCardV1[]): string | null {
	if (cards.length > CONFIRMATION_GROUP_MAX) {
		return `Confirm all is available for up to ${CONFIRMATION_GROUP_MAX} actions at a time. Confirm individually, or decline in batches of ${CONFIRMATION_GROUP_MAX}.`;
	}
	const reasons: string[] = [];
	if (
		cards.some(
			(card) =>
				card.danger === true ||
				card.heldBy === 'destructive' ||
				card.asked?.chain.some((step) => step.id === 'destructive') === true
		)
	) {
		reasons.push('destructive');
	}
	if (
		cards.some(
			(card) =>
				card.preview !== undefined ||
				card.asked === undefined ||
				card.heldBy === 'approval' ||
				card.declaredPrompt === true ||
				card.asked.chain.some((step) => step.id === 'approval') === true
		)
	) {
		reasons.push('approval-held');
	}
	if (cards.some((card) => card.asked?.reason === 'taint')) {
		reasons.push('tainted');
	} else if (cards.some((card) => card.asked !== undefined && card.asked.reason !== 'policy')) {
		reasons.push('individual-only');
	}
	if (reasons.length === 0) return null;
	const list =
		reasons.length === 1
			? reasons[0]
			: reasons.length === 2
				? `${reasons[0]} and ${reasons[1]}`
				: `${reasons.slice(0, -1).join(', ')}, and ${reasons.at(-1)}`;
	return `Confirm all is disabled because this group includes ${list} actions. Confirm each individually, or decline all.`;
}

/** The taint mark a reply carries (3.4). */
export const taintWords = (
	sources: readonly string[],
	titleOf: (instance: string) => string = (instance) => instance
): string =>
	sources.length === 0 ? '' : `This answer may repeat text from ${sources.map(titleOf).join(', ')}`;

/** Why a fresh-context unit failed, in fixed shell words with its refusal code (#3584). */
export const unitFailureWords = (command: string, reason?: string): string =>
	reason === 'UNIT_INVALID'
		? `Could not compose ${command} (UNIT_INVALID): the unit was invalid or blocked by your autonomy setting.`
		: reason
			? `Could not compose ${command} (${reason}).`
			: `Could not compose ${command}.`;

/**
 * A refused press's reason, by the card's id, kept across the panel's reads while that card is still offered (re-check
 * 4): a read every 2 s would otherwise wipe it before the person reads it. A new press, or the card's end, clears it.
 */
const refused = new WeakMap<HTMLElement, Map<string, string>>();

/** In-flight action keys per card region so 2 s redraws and opposite buttons stay locked while a call runs. */
const inFlight = new WeakMap<HTMLElement, Set<string>>();

/**
 * Per-confirmation failure messages from a partial `confirmation-group-act` batch, kept while the card remains in
 * `records.confirmations` even after all pending cards finish (when the group header disappears and the failed card is
 * in `confirmed` or `declined` state).
 */
const batchFailures = new WeakMap<HTMLElement, Map<string, string>>();

/** Builds the cards into `region`, by the DOM API, from the kernel's records. */
export function renderCards(
	region: HTMLElement,
	records: SessionRecordsV1 | null,
	kernel: CopilotPanelKernelV1,
	answered: () => void,
	titleOf: (instance: string) => string = (instance) => instance
): void {
	const doc = region.ownerDocument;
	const reasons = refused.get(region) ?? new Map<string, string>();
	refused.set(region, reasons);
	const busy = inFlight.get(region) ?? new Set<string>();
	inFlight.set(region, busy);
	const failures = batchFailures.get(region) ?? new Map<string, string>();
	batchFailures.set(region, failures);
	const pendingByGroup = new Map<string, CopilotConfirmationCardV1[]>();
	for (const card of records?.confirmations ?? []) {
		if (card.state === 'pending' && card.group) {
			const grouped = pendingByGroup.get(card.group) ?? [];
			grouped.push(card);
			pendingByGroup.set(card.group, grouped);
		}
	}
	const presentConfirmations = new Set((records?.confirmations ?? []).map((card) => card.id));
	for (const id of [...failures.keys()]) if (!presentConfirmations.has(id)) failures.delete(id);
	const offered = new Set([
		...(records?.confirmations ?? [])
			.filter((card) => card.state === 'pending')
			.map((card) => card.id),
		...[...pendingByGroup.entries()]
			.filter(([, list]) => list.length >= 2)
			.map(([group]) => `group:${group}`),
		...(records?.suggestions ?? []).filter((card) => !card.ran).map((card) => card.id),
	]);
	for (const id of [...reasons.keys()]) if (!offered.has(id)) reasons.delete(id);
	const reasonOf = (id: string, slot?: string, fallback?: string) => {
		const words = reasons.get(id) ?? fallback;
		if (!words) return [];
		const why = text('p', words, 'card-error');
		why.setAttribute('role', 'status');
		if (slot) why.setAttribute('slot', slot);
		return [why];
	};
	const text = (tag: string, words: string, className?: string) => {
		const made = doc.createElement(tag);
		made.textContent = words;
		if (className) made.className = className;
		return made;
	};
	const button = (
		id: string,
		label: string,
		run: () => Promise<{
			success: boolean;
			data?: unknown;
			error?: { message: string; suggestion?: string };
		}>,
		primary = false
	) => {
		const made = doc.createElement('violet-button');
		made.setAttribute('appearance', primary ? 'primary' : 'secondary');
		made.textContent = label;
		if (busy.has(id)) {
			made.setAttribute('disabled', '');
			made.setAttribute('aria-disabled', 'true');
		}
		// A person's own press alone (phase 4's step 6, blocker 1): a dispatched event answers nothing.
		made.addEventListener('click', (event) => {
			if (!event.isTrusted || made.hasAttribute('disabled') || busy.has(id)) return;
			busy.add(id);
			made.setAttribute('disabled', '');
			const holder = made.parentElement;
			const siblings = holder?.classList.contains('group-actions')
				? [...holder.querySelectorAll<HTMLElement>('violet-button')]
				: [made];
			for (const sibling of siblings) {
				sibling.setAttribute('disabled', '');
				sibling.setAttribute('aria-disabled', 'true');
			}
			reasons.delete(id);
			failures.delete(id);
			const showError = (err: { message: string; suggestion?: string }) => {
				const why = text('p', `${err.message}. ${err.suggestion ?? ''}`.trim(), 'card-error');
				why.setAttribute('role', 'status');
				reasons.set(id, why.textContent ?? '');
				const errorHost = holder?.classList.contains('group-actions')
					? holder.parentElement
					: holder;
				errorHost?.querySelector(':scope > .card-error')?.remove();
				if (made.getAttribute('slot') === 'actions') why.setAttribute('slot', 'detail');
				// A read may have redrawn the card meanwhile (re-check 5): the reason goes on the card as it is now.
				if (made.isConnected) {
					if (holder?.classList.contains('group-actions')) holder.after(why);
					else made.after(why);
				} else {
					const now = id.startsWith('group:')
						? [...region.querySelectorAll<HTMLElement>('[data-confirmation-group]')].find(
								(el) => el.dataset.confirmationGroup === id.slice('group:'.length)
							)
						: region.querySelector<HTMLElement>(
								`[data-notification="${id}"], [data-suggestion="${id}"]`
							);
					const replacementButtons = now
						? [...now.querySelectorAll<HTMLElement>('violet-button')]
						: [];
					// Only while that card still offers an action button (re-check 6): re-enable replacement buttons
					// that were locked solely by `busy` during a poll redraw so the error is never discarded.
					if (now && replacementButtons.length > 0) {
						for (const btn of replacementButtons) {
							if (btn.dataset.groupBlocked !== 'true') {
								btn.removeAttribute('disabled');
								btn.removeAttribute('aria-disabled');
							}
						}
						now.querySelector(':scope > .card-error')?.remove();
						now.append(why);
					} else reasons.delete(id);
				}
			};
			void run().then(
				(result) => {
					busy.delete(id);
					// A partial batch failure returns outer `success: true` with a failed item in `data.results`.
					if (result.success) {
						const failed = (
							result.data as
								| {
										results?: ReadonlyArray<{
											confirmation?: string;
											state?: string;
											error?: { message: string; suggestion?: string };
										}>;
								  }
								| undefined
						)?.results?.find((item) => item.state === 'failed' && item.error);
						if (failed?.error) {
							const msg = `${failed.error.message}. ${failed.error.suggestion ?? ''}`.trim();
							reasons.set(id, msg);
							if (failed.confirmation) {
								failures.set(failed.confirmation, msg);
								reasons.set(failed.confirmation, msg);
							}
						}
						return answered();
					}
					if (!result.error) return answered();
					for (const sibling of siblings) {
						if (sibling.dataset.groupBlocked !== 'true') {
							sibling.removeAttribute('disabled');
							sibling.removeAttribute('aria-disabled');
						}
					}
					showError(result.error);
				},
				() => {
					busy.delete(id);
					answered();
				}
			);
		});
		return made;
	};
	const cards: HTMLElement[] = [];
	const renderedGroups = new Set<string>();
	for (const card of records?.confirmations ?? []) {
		if (card.state === 'pending' && card.group && !renderedGroups.has(card.group)) {
			const groupCards = pendingByGroup.get(card.group);
			if (groupCards && groupCards.length >= 2) {
				renderedGroups.add(card.group);
				const group = card.group;
				const count = groupCards.length;
				const key = `group:${group}`;
				const blocker = groupConfirmBlocker(groupCards);
				const header = doc.createElement('div');
				header.className = 'card confirmation-group-header';
				header.setAttribute('role', 'group');
				header.setAttribute('aria-label', `Pending confirmations (${count})`);
				header.dataset.confirmationGroup = group;
				header.append(text('p', `${count} pending actions`, 'card-title'));
				if (blocker !== null) {
					header.append(text('p', blocker, 'group-reason'));
				}
				const actions = doc.createElement('div');
				actions.className = 'group-actions';
				const confirmAll = button(
					key,
					`Confirm all ${count}`,
					() =>
						kernel.call('confirmation-group-act', {
							group,
							confirmations: groupCards.map((entry) => entry.id),
							answer: 'confirm',
						}),
					true
				);
				if (blocker !== null) {
					confirmAll.dataset.groupBlocked = 'true';
					confirmAll.setAttribute('disabled', '');
					confirmAll.setAttribute('aria-disabled', 'true');
				}
				const declineBatch = groupCards.slice(0, CONFIRMATION_GROUP_MAX);
				const declineLabel =
					count > CONFIRMATION_GROUP_MAX
						? `Decline first ${CONFIRMATION_GROUP_MAX} of ${count}`
						: `Decline all ${count}`;
				const declineAll = button(key, declineLabel, () =>
					kernel.call('confirmation-group-act', {
						group,
						confirmations: declineBatch.map((entry) => entry.id),
						answer: 'decline',
					})
				);
				actions.append(confirmAll, declineAll);
				header.append(actions, ...reasonOf(key));
				cards.push(header);
			}
		}
		const item = doc.createElement('violet-approval-card');
		item.className = 'card';
		item.dataset.notification = card.id;
		item.setAttribute(
			'state',
			card.state === 'pending' ? 'pending' : card.state === 'confirmed' ? 'approved' : 'denied'
		);
		const summary = doc.createElement('div');
		summary.setAttribute('slot', 'summary');
		summary.append(text('p', card.header, 'card-header'), text('p', card.title, 'card-title'));
		const detail = doc.createElement('div');
		detail.setAttribute('slot', 'detail');
		detail.append(text('p', card.prompt), text('p', inputWords(card.input), 'card-input'));
		// A released mounted command's preview, as text (phase 5 specification, 7.2).
		for (const line of previewWords(card.preview)) detail.append(text('p', line, 'card-preview'));
		for (const line of askedWords(card, titleOf)) detail.append(text('p', line, 'card-why'));
		if (card.state !== 'pending') {
			detail.append(text('p', endedWords(card.state), 'card-ended'));
			const failure = failures.get(card.id);
			if (failure) {
				const why = text('p', failure, 'card-error');
				why.setAttribute('role', 'status');
				detail.append(why);
			}
		}
		item.append(summary, detail);
		if (card.state === 'pending') {
			const confirm = button(
				card.id,
				`Confirm ${card.title}`,
				() => kernel.call('notification-act', { notification: card.id, answer: 'confirm' }),
				true
			);
			const decline = button(card.id, 'Decline', () =>
				kernel.call('notification-act', { notification: card.id, answer: 'decline' })
			);
			confirm.setAttribute('slot', 'actions');
			decline.setAttribute('slot', 'actions');
			item.append(confirm, decline, ...reasonOf(card.id, 'detail', failures.get(card.id)));
		}
		cards.push(item);
	}
	for (const card of records?.suggestions ?? []) {
		const item = doc.createElement('div');
		item.className = 'card suggestion';
		item.dataset.suggestion = card.id;
		item.append(
			text('p', `Suggested: ${card.command}`, 'card-title'),
			text('p', 'Your setting lets the copilot only suggest this, so it ran nothing.'),
			text('p', inputWords(card.input), 'card-input')
		);
		if (card.sources.length > 0)
			item.append(text('p', taintWords(card.sources, titleOf), 'card-why'));
		if (card.ran) item.append(text('p', 'Ran, or no longer offered', 'card-ended'));
		else
			item.append(
				button(
					card.id,
					'Run it',
					() => kernel.call('palette-run', { command: card.command, suggestion: card.id }),
					true
				),
				...reasonOf(card.id)
			);
		cards.push(item);
	}
	for (const turn of records?.turns ?? []) {
		// Skip actively running turns: a composing unit starts as `failed`/`UNIT_INVALID` until submit settles (#3584).
		if (turn.state === 'running') continue;
		for (const call of turn.calls ?? []) {
			if (call.unit?.state !== 'failed') continue;
			const item = doc.createElement('div');
			item.className = 'card unit-failure';
			item.setAttribute('role', 'status');
			item.dataset.unitFailure = call.command;
			if (call.unit.reason) item.dataset.unitReason = call.unit.reason;
			item.append(text('p', unitFailureWords(call.command, call.unit.reason), 'card-error'));
			cards.push(item);
		}
	}
	const taint = taintWords(records?.session.taint.map((entry) => entry.source) ?? [], titleOf);
	if (taint) cards.push(text('p', taint, 'taint'));
	region.replaceChildren(...cards);
	region.hidden = cards.length === 0;
	// Named by what it holds: a taint mark or a failure alone waits on nobody (phase 8's Trial B read it as waiting).
	const asks =
		records?.confirmations.some((card) => card.state === 'pending') ||
		records?.suggestions.some((card) => !card.ran);
	region.setAttribute('aria-label', asks ? 'Waiting for you' : 'About this conversation');
	region.toggleAttribute('data-waits', asks === true);
}
