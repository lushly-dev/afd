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
import type { Details, PageReaders } from '../elements/page-reader.js';
import * as words from '../preview-words.js';
import { chainWords } from '../settings/autonomy-words.js';
import type { CopilotPanelKernelV1 } from './conversation.js';

const { isLong, listLines, named, UNLOADED, visible } = words;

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

/** Why an answer failed, in the words of whoever answered, which may be a server. */
const failureWords = (error: { message: string; suggestion?: string }): string =>
	visible(`${error.message}. ${error.suggestion ?? ''}`.trim());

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

/** What a region's long inputs need (phase 4 specification, 7.2, #6491), loaded with the first of them. */
interface LongInputs {
	readers?: PageReaders;
	loads?: 'now' | 'failed' | undefined;
	/** What says once, for every card, that they did not load, and asks again. It stays while it is pressed. */
	failure?: { element: HTMLElement; says: HTMLElement; again: HTMLElement };
	/** Draw the region's latest records again, as they are. */
	redraw(): void;
}
const longInputs = new WeakMap<HTMLElement, LongInputs>();

async function loadReaders(region: HTMLElement, long: LongInputs): Promise<void> {
	const root = region.getRootNode() as ShadowRoot;
	const { failure } = long;
	long.loads = 'now';
	if (failure) {
		failure.says.textContent = 'Getting the input ready…';
		failure.again.setAttribute('aria-disabled', 'true');
	}
	const pressed = failure !== undefined && root.activeElement === failure.again;
	try {
		long.readers = await words.pageReaders(words, root);
		long.loads = undefined;
		delete long.failure;
	} catch (cause) {
		reportError(cause);
		long.loads = 'failed';
		long.failure ??= failureOf(region, long);
	}
	long.redraw();
	// Said once it is there to be heard, and no more when the cards are read again.
	long.failure?.says.replaceChildren(UNLOADED);
	long.failure?.again.removeAttribute('aria-disabled');
	// The button that had the keyboard's place is gone, unless the person moved on before.
	// A new card shows what it holds in the next frame.
	if (pressed)
		requestAnimationFrame(() => {
			const { activeElement, body } = region.ownerDocument;
			if (activeElement === body) region.querySelector<HTMLElement>('.details')?.focus();
		});
}

function failureOf(region: HTMLElement, long: LongInputs): NonNullable<LongInputs['failure']> {
	const doc = region.ownerDocument;
	const element = doc.createElement('div');
	element.className = 'card unit-failure';
	const says = doc.createElement('p');
	says.setAttribute('role', 'status');
	const again = doc.createElement('violet-button');
	again.setAttribute('appearance', 'secondary');
	again.textContent = 'Try again';
	again.addEventListener('click', () => {
		if (long.loads === 'failed') void loadReaders(region, long);
	});
	element.append(says, again);
	return { element, says, again };
}

/** Have `cards` in `region`, and move none that stays, so it keeps the keyboard's place. */
function place(region: HTMLElement, cards: readonly HTMLElement[]): void {
	const wanted = new Set<Element>(cards);
	for (const child of [...region.children]) if (!wanted.has(child)) child.remove();
	for (const [at, card] of cards.entries())
		if (region.children[at] !== card) region.insertBefore(card, region.children[at] ?? null);
}

/** Builds the cards into `region`, by the DOM API, from the kernel's records. */
export function renderCards(
	region: HTMLElement,
	records: SessionRecordsV1 | null,
	kernel: CopilotPanelKernelV1,
	answered: () => void,
	appTitle: (instance: string) => string = (instance) => instance
): void {
	const redraw = () => renderCards(region, records, kernel, answered, appTitle);
	const long: LongInputs = Object.assign(longInputs.get(region) ?? {}, { redraw });
	longInputs.set(region, long);
	const put = long.readers?.draw();
	const titleOf = (instance: string) => named(appTitle(instance));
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
			long.readers?.again(id);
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
				const why = text('p', failureWords(err), 'card-error');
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
							const msg = failureWords(failed.error);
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
	/** The pending confirmations whose input or preview can't all be reached yet, so nothing may confirm them. */
	const unread = new Set<string>();
	/** Whether a card waits for the readers to load. */
	let unloaded = false;
	/** Whether a card waits for the next drawing to have its long input, so many of them hold nothing up. */
	let unmade = false;
	/**
	 * What a card asks a person to read, as text, or in parts when it is long. `gate` lets a button answer only once all
	 * of it can be reached.
	 */
	const details = (
		id: string,
		asked: Details,
		title: string,
		answer?: string
	): { parts: HTMLElement[]; gate?: (button: HTMLElement) => void } => {
		if (!isLong(asked))
			return {
				parts: listLines({ input: asked.input, preview: asked.preview }).map(([name, line]) =>
					text('p', line, `card-${name}`)
				),
			};
		if (long.readers?.ready(id)) {
			const reader = long.readers.of(id, asked, title, answer);
			if (answer && reader.waits()) unread.add(id);
			const part = text('div', '', 'card-reader in-page');
			part.append(reader.element);
			const gate = (button: HTMLElement) => {
				if (!reader.waits()) return;
				turnOff(button);
				long.readers?.gate(reader, button, () => {
					delete button.dataset.groupBlocked;
					// The group may be confirmed too, once this was the last of it.
					long.redraw();
				});
			};
			return { parts: [part], gate };
		}
		if (answer) unread.add(id);
		const says = long.failure ? 'The input did not load.' : 'Getting the input ready…';
		if (long.readers) unmade = true;
		else unloaded = true;
		if (unloaded && !long.loads) void loadReaders(region, long);
		return { parts: [text('p', says, 'card-why')], gate: turnOff };
	};
	/** Off for a reason of the card's own, which no answer that ends turns on again. */
	const turnOff = (made: HTMLElement) => {
		made.dataset.groupBlocked = 'true';
		made.setAttribute('disabled', '');
		made.setAttribute('aria-disabled', 'true');
	};
	/** What the cards drawn before it must settle: whether a whole group may be confirmed. */
	const later: Array<() => void> = [];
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
				if (blocker !== null) turnOff(confirmAll);
				else
					later.push(() => {
						const waiting = groupCards.filter(({ id }) => unread.has(id)).length;
						if (waiting === 0) return;
						turnOff(confirmAll);
						actions.before(
							text(
								'p',
								long.failure
									? 'Confirm all waits until every input below has loaded.'
									: `Confirm all waits until you show the full input of ${waiting === 1 ? '1 action' : `${waiting} actions`} below.`,
								'group-reason'
							)
						);
					});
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
		const title = visible(card.title);
		const pending = card.state === 'pending';
		const asked = askedWords(card, titleOf);
		const reason = reasons.get(card.id) ?? failures.get(card.id);
		// A card whose long input is read stays as it is for as long as it says the same.
		const key = JSON.stringify([
			card.state,
			title,
			card.header,
			card.prompt,
			asked,
			reason,
			busy.has(card.id),
		]);
		const kept = long.readers?.kept(card.id, key, card);
		if (kept) {
			if (pending && long.readers?.waits(card.id)) unread.add(card.id);
			cards.push(kept);
			continue;
		}
		const item = doc.createElement('violet-approval-card');
		item.className = 'card';
		item.dataset.notification = card.id;
		item.setAttribute(
			'state',
			pending ? 'pending' : card.state === 'confirmed' ? 'approved' : 'denied'
		);
		const summary = doc.createElement('div');
		summary.setAttribute('slot', 'summary');
		summary.append(text('p', visible(card.header), 'card-header'), text('p', title, 'card-title'));
		const detail = doc.createElement('div');
		detail.setAttribute('slot', 'detail');
		const { parts, gate } = details(card.id, card, title, pending ? 'Confirm' : undefined);
		detail.append(text('p', visible(card.prompt)), ...parts);
		for (const line of asked) detail.append(text('p', line, 'card-why'));
		if (!pending) {
			detail.append(text('p', endedWords(card.state), 'card-ended'));
			const failure = failures.get(card.id);
			if (failure) {
				const why = text('p', failure, 'card-error');
				why.setAttribute('role', 'status');
				detail.append(why);
			}
		}
		item.append(summary, detail);
		if (pending) {
			const confirm = button(
				card.id,
				`Confirm ${title}`,
				() => kernel.call('notification-act', { notification: card.id, answer: 'confirm' }),
				true
			);
			const decline = button(card.id, 'Decline', () =>
				kernel.call('notification-act', { notification: card.id, answer: 'decline' })
			);
			confirm.setAttribute('slot', 'actions');
			decline.setAttribute('slot', 'actions');
			gate?.(confirm);
			item.append(confirm, decline, ...reasonOf(card.id, 'detail', failures.get(card.id)));
		}
		long.readers?.keep(card.id, key, item);
		cards.push(item);
	}
	for (const settle of later) settle();
	for (const card of records?.suggestions ?? []) {
		const key = JSON.stringify([
			card.ran,
			card.sources.map(titleOf),
			reasons.get(card.id),
			busy.has(card.id),
		]);
		const kept = long.readers?.kept(card.id, key, card);
		if (kept) {
			cards.push(kept);
			continue;
		}
		const item = doc.createElement('div');
		item.className = 'card suggestion';
		item.dataset.suggestion = card.id;
		item.append(
			text('p', `Suggested: ${card.command}`, 'card-title'),
			text('p', 'Your setting lets the copilot only suggest this, so it ran nothing.'),
			...details(card.id, { input: card.input }, visible(card.command)).parts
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
		long.readers?.keep(card.id, key, item);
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
	if (unloaded && long.failure) cards.unshift(long.failure.element);
	if (put) put(region, cards);
	else if (long.failure) place(region, cards);
	else region.replaceChildren(...cards);
	if (unmade) setTimeout(() => long.redraw());
	region.hidden = cards.length === 0;
	// Named by what it holds: a taint mark or a failure alone waits on nobody (phase 8's Trial B read it as waiting).
	const asks =
		records?.confirmations.some((card) => card.state === 'pending') ||
		records?.suggestions.some((card) => !card.ran);
	region.setAttribute('aria-label', asks ? 'Waiting for you' : 'About this conversation');
	region.toggleAttribute('data-waits', asks === true);
}
